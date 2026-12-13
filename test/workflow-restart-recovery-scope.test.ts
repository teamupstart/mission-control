import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake (#1873): a repair round leaves the round before it waiting, and the round
// scrubber reads that status as history, so a long-lived database holds thousands of waiting
// rows of superseded rounds and finished runs, each carrying megabytes of JSON. Startup
// recovery parsed every one of them on the main thread and froze the daemon for seconds.
// Recovery must read only the rows it can act on. The rows it must skip are seeded here with
// unparseable JSON, so reading any of them fails the test instead of only costing time.
const home = tempDir("mission-workflow-restart-recovery-scope-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { DB_PATH } = await import("../src/server/config.ts");
assert.equal(DB_PATH, join(home, "harness.db"), "refusing to seed outside the disposable home");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");

const db = openDb();
const graph = JSON.stringify({
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ],
  edges: [],
});
const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
db.prepare(
  `INSERT INTO workflow_definitions (
     id, name, normalized_name, description, draft_graph_json, completion_policy_json,
     binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
   ) VALUES ('w', 'Recovery', 'recovery', '', ?, '{"kind":"none"}', ?, 1, 'v', NULL, 1, 1)`,
).run(graph, defaults);
db.prepare(
  `INSERT INTO workflow_versions (
     id, workflow_id, version, source_draft_revision, graph_json,
     completion_policy_json, binding_defaults_json, published_at
   ) VALUES ('v', 'w', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
).run(graph, defaults);

const store = new WorkflowStore(db);

// A real compacted context, so restart can render feedback for a recoverable round.
const context = fallbackWorkflowContext({
  primaryGoal: { rawPrompt: "Keep startup responsive", refined: null, sourceNoteKey: "note" },
  humanDecisions: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "head",
    diffFingerprint: "diff",
    diff: "patch",
    diffTruncated: false,
    workingTreeDirty: false,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: null,
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
  },
}, null) as unknown as Parameters<typeof store.createInitialSubmission>[1]["context"];

/** One run whose round 1 is the stored root submission; later rounds are cloned from it, so
 * clone them before corrupting round 1. */
function seedRun(name: string): void {
  const binding = store.insertBinding({
    id: `binding-${name}`,
    workflowVersionId: "v",
    noteKey: `note-${name}`,
    sessionId: `session-${name}`,
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  store.createInitialSubmission(
    { id: `run-${name}`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: `manual:${name}`, now: 2 },
    { id: `${name}-1`, triggerSource: "manual", triggerKey: `manual:${name}`, context, evidence: {}, now: 2 },
  );
}

function addRound(name: string, round: number, status: string): void {
  db.prepare(
    `INSERT INTO workflow_submissions (
       id, run_id, round, segment, mode, trigger_source, trigger_key, evidence_group_key,
       staged_image_generation, evidence_fingerprint, context_json, evidence_json, pr_head_sha,
       status, created_at, updated_at, completed_at
     ) SELECT ?, run_id, ?, 0, mode, trigger_source, ?, evidence_group_key,
              staged_image_generation, evidence_fingerprint, context_json, evidence_json, pr_head_sha,
              ?, created_at + ?, updated_at, NULL
         FROM workflow_submissions WHERE id = ?`,
  ).run(`${name}-${round}`, round, `manual:${name}:${round}`, status, round, `${name}-1`);
}

function setSubmission(id: string, status: string, corrupt = false): void {
  db.prepare(
    `UPDATE workflow_submissions
        SET status = ?,
            context_json = CASE WHEN ? THEN '{not json' ELSE context_json END,
            evidence_json = CASE WHEN ? THEN '{not json' ELSE evidence_json END
      WHERE id = ?`,
  ).run(status, corrupt ? 1 : 0, corrupt ? 1 : 0, id);
}

function setRun(name: string, status: string, phase: string): void {
  db.prepare(`UPDATE workflow_runs SET status = ?, current_phase = ?, gate_state_json = NULL WHERE id = ?`)
    .run(status, phase, `run-${name}`);
}

// A live run blocked on its session: round 1 was superseded by round 2 and kept its status.
seedRun("live");
addRound("live", 2, "waiting_for_session");
setSubmission("live-1", "waiting_for_session", true);
setRun("live", "blocked", "session_disappeared");

// A finished run that left both waiting shapes behind.
seedRun("done");
addRound("done", 2, "waiting_for_evidence_readiness");
addRound("done", 3, "completed");
setSubmission("done-1", "waiting_for_session", true);
setSubmission("done-2", "waiting_for_evidence_readiness", true);
setRun("done", "completed", "complete");

// A run parked on evidence readiness, with a superseded readiness round before it.
seedRun("ready");
addRound("ready", 2, "waiting_for_evidence_readiness");
setSubmission("ready-1", "waiting_for_evidence_readiness", true);
setRun("ready", "waiting_for_evidence_readiness", "evidence_readiness");

// Terminal runs whose NEWEST submission is still waiting. Only the run's terminal status keeps
// these out of recovery, so a recovery that ignored it would read their unparseable rows.
seedRun("fin");
setSubmission("fin-1", "waiting_for_session", true);
setRun("fin", "completed", "complete");
seedRun("gone");
setSubmission("gone-1", "waiting_for_evidence_readiness", true);
setRun("gone", "cancelled", "cancelled");
// The recoverable readiness round carries gaps, so restart has a packet to prepare for it.
db.prepare(`UPDATE workflow_submissions SET readiness_json = ? WHERE id = 'ready-2'`).run(JSON.stringify({
  evaluatorVersion: "criterion_mapped_v1",
  status: "gaps",
  criteria: [{
    criterionId: "criterion-1",
    criterion: "Recovery stays responsive",
    material: true,
    matchedClientCriterionId: null,
    authorProofClass: null,
    suggestedProofClass: null,
    links: [],
    gaps: ["missing_deliverable_or_rendered_output"],
    warnings: [],
  }],
  gapCodes: ["missing_deliverable_or_rendered_output"],
  warningCodes: [],
  unavailableReason: null,
}));

function insertRunningAttempt(id: string, submissionId: string): void {
  db.prepare(
    `INSERT INTO workflow_node_attempts (
       id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at
     ) VALUES (?, ?, 'session', 1, 'running', 'fp', 3, 3)`,
  ).run(id, submissionId);
}

test("recovery selects only the newest waiting snapshot of a run that is not terminal", () => {
  assert.deepEqual(store.recoverableWaitingSubmissions("waiting_for_session"), [
    { id: "live-2", runId: "run-live" },
  ]);
  assert.deepEqual(store.recoverableWaitingSubmissions("waiting_for_evidence_readiness"), [
    { id: "ready-2", runId: "run-ready" },
  ]);
});

test("engine restart recovery selects only submissions holding a running attempt", () => {
  assert.deepEqual(store.restartRecoverySubmissionIds("run-live", "blocked"), []);
  // A running run still revisits its running submission even with no running attempt.
  setSubmission("ready-2", "running");
  try {
    assert.deepEqual(store.restartRecoverySubmissionIds("run-ready", "running"), ["ready-2"]);
    assert.deepEqual(store.restartRecoverySubmissionIds("run-ready", "blocked"), []);
  } finally {
    setSubmission("ready-2", "waiting_for_evidence_readiness");
  }
  // Left in place: the daemon start below must interrupt it.
  insertRunningAttempt("attempt-live-2", "live-2");
  assert.deepEqual(store.restartRecoverySubmissionIds("run-live", "blocked"), ["live-2"]);
});

test("daemon start recovers without reading superseded or finished runs' submissions", async () => {
  const registry = new Registry();
  registry.applyDiscovery([]);
  const manager = new WorkflowManager(registry, store);
  // Observe what recovery hands to delivery, keeping the real scheduling behind it.
  const scheduled: string[] = [];
  const hooks = manager as unknown as Record<"scheduleWaitingDelivery" | "scheduleEvidenceReadinessDelivery", (id: string) => void>;
  for (const name of ["scheduleWaitingDelivery", "scheduleEvidenceReadinessDelivery"] as const) {
    const original = hooks[name].bind(manager);
    hooks[name] = (id) => {
      scheduled.push(`${name}:${id}`);
      original(id);
    };
  }
  // Before the fix this threw on the first corrupt row: recovery parsed every waiting row.
  manager.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  try {
    // A delivery task swallows its own errors into the run, so an unreadable selected row
    // would surface only here.
    for (const run of ["run-live", "run-ready"]) {
      assert.deepEqual(
        store.listEvents(run).filter((event) => event.kind === "delivery_prepare_error"),
        [],
      );
    }
    // Each recoverable round reached delivery, and only those.
    assert.deepEqual(scheduled, [
      "scheduleWaitingDelivery:live-2",
      "scheduleEvidenceReadinessDelivery:ready-2",
    ]);
    // The readiness round's packet was actually prepared, from the row recovery selected.
    assert.deepEqual(
      store.listDeliveries("run-ready").map((delivery) => [delivery.submissionId, delivery.kind]),
      [["ready-2", "evidence_readiness"]],
    );
    // The engine's restart loop interrupted the running attempt and queued its retry. The
    // run is blocked, so its submission keeps its state.
    const attempts = store.listAttempts("live-2").map((attempt) => [attempt.attempt, attempt.state, attempt.error]);
    assert.deepEqual(attempts, [
      [1, "error", "Interrupted by daemon restart"],
      [2, "retry_wait", "Retrying interrupted tool-less call"],
    ]);
    assert.equal(store.getSubmission("live-2")?.status, "waiting_for_session");
    // Nothing was prepared for a superseded round or a finished run.
    for (const run of ["run-live", "run-done", "run-ready", "run-fin", "run-gone"]) {
      for (const delivery of store.listDeliveries(run)) {
        assert.ok(
          !["live-1", "done-1", "done-2", "ready-1", "fin-1", "gone-1"].includes(delivery.submissionId),
          `recovery prepared a packet for stale submission ${delivery.submissionId}`,
        );
      }
    }
    // The superseded rows keep the status the round scrubber reads as their history. The
    // readiness run is left out: its session was never discovered, so binding reconciliation
    // orphans it after recovery, which is a different path from the one under test.
    const statuses = db.prepare(
      `SELECT id, status FROM workflow_submissions WHERE id IN ('live-1', 'done-1', 'done-2', 'fin-1', 'gone-1') ORDER BY id`,
    ).all();
    assert.deepEqual(statuses.map((row) => ({ ...row })), [
      { id: "done-1", status: "waiting_for_session" },
      { id: "done-2", status: "waiting_for_evidence_readiness" },
      { id: "fin-1", status: "waiting_for_session" },
      { id: "gone-1", status: "waiting_for_evidence_readiness" },
      { id: "live-1", status: "waiting_for_session" },
    ]);
    assert.equal(store.getRun("run-live")?.status, "blocked");
  } finally {
    await manager.stop();
  }
});
