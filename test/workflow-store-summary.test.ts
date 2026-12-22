import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

/**
 * The durable session title on a run summary.
 *
 * What is at stake is one sentence: A RUN OUTLIVES THE SESSION IT REVIEWED. When a session
 * goes, `orphanBinding` nulls the binding's `session_id` and blocks the run, so any surface
 * that names a run from the live session list has nothing left and falls through to
 * `noteKey` - a conversation GUID. `workflow_bindings.session_name` was already durable and
 * already joined; the summary now selects it, which is what lets the Line's Review drawer
 * name a stopped run.
 *
 * Both halves of the contract are pinned here, because the second is what makes the first
 * affordable: the key is CARRIED when a title was captured and OMITTED ENTIRELY when it was
 * not. Summaries travel over SSE for every run in the fleet on every change, so an empty
 * string on each of them is bytes bought for nothing - the same trade `externalSource` makes.
 */

const home = tempDir("mission-workflow-store-summary-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ],
  edges: [],
};
const DEFAULTS = JSON.stringify({
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 5,
});

function seedVersion(): void {
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('w', 'Review', 'review', '', ?, '{"kind":"none"}', ?, 1, 'v', NULL, 1, 1)`,
  ).run(JSON.stringify(GRAPH), DEFAULTS);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('v', 'w', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(GRAPH), DEFAULTS);
}

function seedRun(store: InstanceType<typeof WorkflowStore>, sessionName: string, workflowVersionId = "v", suffix = "") {
  const binding = store.insertBinding({
    id: "b" + suffix,
    workflowVersionId,
    noteKey: "claude:9f1c-4d2a-8e77" + suffix,
    sessionId: "session" + suffix,
    sessionAgent: "claude",
    sessionName,
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  const triggerKey = `manual:${binding.id}:req`;
  store.createInitialSubmission(
    { id: "run" + suffix, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey, now: 2 },
    { id: "sub" + suffix, triggerSource: "manual", triggerKey, context: {}, evidence: {}, now: 2 },
  );
  return binding;
}

test("a run summary carries the binding's captured session title, and it survives the session", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Fix Busy State for Diff Link");

  assert.equal(store.runSummary("run")?.sessionName, "Fix Busy State for Diff Link");

  // The case the field exists for. Orphaning is what a removed session does to a binding:
  // the run blocks and `sessionId` goes to null, so the live session list can no longer name
  // it. The captured title is untouched, and it is now the only human name the row has.
  store.orphanBinding("b", "session_disappeared", 5);
  const orphaned = store.runSummary("run");
  assert.equal(orphaned?.sessionId, null);
  assert.equal(orphaned?.status, "blocked");
  assert.equal(orphaned?.phase, "session_disappeared");
  assert.equal(orphaned?.sessionName, "Fix Busy State for Diff Link");
});

test("a summary batch reads Inspector backoffs once across shared, distinct and missing PRs", t => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  const insert = db.prepare(`INSERT INTO inspector_prs
    (key, url, owner, repo, number, source, state, adopted_at, updated_at, next_attempt_at)
    VALUES (?, ?, 'owner', 'repo', ?, 'hook', 'open', 1, 2, ?)`);
  for (const number of [1, 2, 3]) {
    insert.run(`owner/repo#${number}`, `https://github.com/owner/repo/pull/${number}`, number, number === 3 ? null : number * 1000);
  }
  for (const [i, number] of [1, 1, 2, 3, 4, null].entries()) {
    seedRun(store, "Backoff", "v", String(i));
    store.setRunState(`run${i}`, "waiting_for_inspector", "inspector_review_backoff", {
      prKey: number ? `owner/repo#${number}` : null,
      prUrl: number ? `https://github.com/owner/repo/pull/${number}` : null,
      targetHeadSha: "head", failedHeadSha: null, enteredAt: 2, lastObservedAt: 3,
      observedHeadSha: "head", reviewPosture: "live", waitReason: "review_backoff", findingFingerprints: [],
    }, 4);
  }
  store.insertAttempt({ id: "local", nodeId: "local", submissionId: "sub1", attempt: 1, state: "retry_wait",
    persona: null, inputFingerprint: "fixture", retryAt: 3000, now: 5 });
  const reads = t.mock.method(db, "prepare");
  const page = store.listRunSummaryPage({ limit: 10, cursor: null });
  assert.deepEqual(Object.fromEntries(page.items.map(run => [run.id, run.wakeAt])),
    { run0: 1000, run1: 3000, run2: 2000, run3: null, run4: null, run5: null });
  assert.equal(reads.mock.calls.filter(call => /\binspector_prs\b/.test(call.arguments[0])).length, 1);
});

test("a binding that captured no title emits no key at all, rather than an empty string", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  // `session_name` is `NOT NULL DEFAULT ''`, so "no title" reaches the row mapper as `''` and
  // never as null. Omitted, not emitted: `"sessionName" in summary` is the assertion, because
  // `summary.sessionName === undefined` would pass for a key present and explicitly undefined.
  seedRun(store, "");
  const summary = store.runSummary("run");
  assert.ok(summary);
  assert.equal("sessionName" in summary, false);
});

test("detail and every summary path carry the same current recovery operations", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Recovery contract");
  store.setRunState("run", "waiting_for_session", "reattached_resubmit_required", null, 4);
  const recovery = store.runSummary("run")!.recovery;
  assert.ok(recovery);
  assert.deepEqual(recovery.operations, ["cancel", "resubmit"]);
  assert.equal(recovery.primary, "resubmit");
  assert.equal(recovery.triage, "resubmit");
  assert.deepEqual(store.runDetail("run")!.run.recovery, recovery);
  assert.deepEqual(store.listRunSummaries()[0]!.recovery, recovery);
  assert.deepEqual(store.listRunSummaryPage({ limit: 10, cursor: null }).items[0]!.recovery, recovery);
  store.setRunStateCarryingPhase("run", "blocked", "phase_from_a_new_daemon", null, 5);
  const unknown = store.runSummary("run")!.recovery!;
  assert.equal(unknown.phaseKnown, false);
  assert.deepEqual(unknown.operations, ["cancel"]);
  assert.equal(unknown.primary, null);
});

test("a malformed pinned policy keeps the run inspectable without offering recovery", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Unreadable policy");
  store.setRunState("run", "waiting_for_session", "reattached_resubmit_required", null, 4);
  assert.equal(store.runSummary("run")?.recovery?.primary, "resubmit");
  db.prepare("UPDATE workflow_versions SET completion_policy_json = '{broken' WHERE id = 'v'").run();
  const summary = store.runSummary("run");
  assert.ok(summary);
  assert.deepEqual(summary.recovery?.operations, ["cancel"]);
  assert.equal(summary.recovery?.primary, null);
});

test("a malformed pinned policy cannot fall back to a matching built-in policy", () => {
  clearWorkflowTables(db);
  seedVersion();
  const versionId = BUILTIN_WORKFLOWS[0]!.versions[0]!.id;
  // A damaged durable row can shadow a catalog version while its definition is missing.
  db.prepare("UPDATE workflow_versions SET id = ?, workflow_id = 'missing' WHERE id = 'v'").run(versionId);
  const store = new WorkflowStore(db);
  seedRun(store, "Unreadable built-in policy", versionId);
  store.setRunState("run", "waiting_for_session", "reattached_resubmit_required", null, 4);
  assert.equal(store.runSummary("run")?.recovery?.primary, "resubmit");
  db.prepare("UPDATE workflow_versions SET completion_policy_json = '{broken' WHERE id = ?").run(versionId);
  const summary = store.runSummary("run");
  assert.ok(summary);
  assert.deepEqual(summary.recovery?.operations, ["cancel"]);
  assert.equal(summary.recovery?.primary, null);
});

test("retry follows the current blocked node when another node still has an authentication error", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Credential recovery");
  store.setSubmissionState("sub", "failed", 3);
  for (const [node, errorCode] of [
    ["review", "provider_authentication_required"],
    ["inspect", "inspector_review_unavailable"],
  ] as const) {
    store.insertAttempt({ id: node, nodeId: node, submissionId: "sub", attempt: 1, state: "error",
      persona: null, inputFingerprint: "fixture", now: 4 });
    store.insertLlmCall({ id: node, runId: "run", submissionId: "sub", nodeAttemptId: node,
      purpose: node === "inspect" ? "inspector_review" : "persona_review", runner: "codex", model: "fixture",
      attempt: 1, state: "failed", startedAt: 4, finishedAt: 5, durationMs: 1, inputBytes: 1,
      outputBytes: 0, costUsd: null, errorCode });
  }
  store.setRunState("run", "blocked", "infrastructure_error", { nodeId: "review", attempts: 1, error: "Sign in" }, 5);
  assert.equal(store.runSummary("run")!.recovery?.primary, null);
  store.setRunState("run", "blocked", "command_action_required", { nodeId: "inspect", attempts: 1, error: "Transient" }, 6);
  assert.equal(store.runSummary("run")!.recovery?.primary, "retry");
});

test("currentRound reads the same round the run summary reports", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  assert.equal(store.currentRound("run"), 0, "a run with no submissions is at round 0");
  seedRun(store, "Queue fix");
  assert.equal(store.runSummary("run")?.round, 1);
  assert.equal(store.currentRound("run"), 1);

  // A second round, written as a copy of the first so only the round differs.
  db.exec(`CREATE TEMP TABLE next_round AS SELECT * FROM workflow_submissions WHERE id = 'sub';
    UPDATE next_round SET id = 'sub-2', round = 2, trigger_key = 'manual:b:req-2';
    INSERT INTO workflow_submissions SELECT * FROM next_round;
    DROP TABLE next_round;`);
  assert.equal(store.runSummary("run")?.round, 2);
  assert.equal(store.currentRound("run"), 2);
});

test("attempt retries and evidence mapping project scheduled wake times without a detail read", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Scheduled review");
  assert.equal(store.runSummary("run")?.bindingState, "active");
  assert.equal(store.runSummary("run")?.wakeAt, null);
  store.insertAttempt({ id: "local", nodeId: "local", submissionId: "sub", attempt: 1, state: "retry_wait",
    persona: null, inputFingerprint: "fixture", retryAt: 10000, now: 4 });
  assert.equal(store.runSummary("run")?.wakeAt, 10000);
  store.finishAttempt("local", { state: "error" }, 5);
  store.setRunState("run", "blocked", "evidence_reconciliation_error", {
    preparationRecovery: { kind: "mapping", state: "pending", attempts: 1, limit: 3, submissionId: "sub", retryAt: 30005 },
  }, 5);
  assert.equal(store.runSummary("run")?.wakeAt, 30005);
});

test("retention protects a reserved exception and preserves its receipt when compacting a finished run", () => {
  clearWorkflowTables(db);
  seedVersion();
  const store = new WorkflowStore(db);
  seedRun(store, "Scoped recovery");
  store.setSubmissionState("sub", "failed", 3);
  store.setRunState("run", "blocked", "infrastructure_error", null, 3);
  const receipt: import("../src/shared/workflow-stage-exceptions.ts").WorkflowStageException = {
    runId: "run", requestId: "scope", submissionId: "reserved", failedSubmissionId: "sub",
    versionId: "v", stopKey: "stop", revision: 3, nodeId: "check", name: "Build",
    failedAttemptId: "failed", reason: "command_timeout", repoRoot: "/repo", checkout: "/repo",
    round: 2, failedRound: 1, grant: 0, acceptedAt: 4, actor: "operator", surface: "headless",
    excludedNodeIds: [], exclusions: [],
  };
  store.reserveStageException(receipt, store.getRun("run")!, "manual:b:scoped");
  const sweep = { mode: "age-only", rawEvidenceBefore: 12, completedRunsBefore: 12, maxCompletedRuns: 0, now: 13 } as const;
  assert.deepEqual(store.runRetention(sweep).deletedRunIds, []);
  assert.deepEqual(store.pendingStageExceptions(), ["reserved"]);
  assert.equal(store.runSummary("run")?.round, 2);

  const lifted = store.setRunDisabledNodes("run", [], [], 5);
  assert.deepEqual(lifted?.disabledNodeIds ?? [], []);
  assert.deepEqual(store.stageExceptionForRequest("run", "scope"), { ...receipt, liftedAt: 5 });
  store.setSubmissionState("reserved", "cancelled", 6);
  store.setRunState("run", "cancelled", "binding_archived", null, 6);
  assert.deepEqual(store.pendingStageExceptions(), []);
  assert.deepEqual(store.runRetention({ ...sweep, completedRunsBefore: 0 }).compactedRunIds, ["run"]);
  assert.deepEqual(store.runDetail("run")?.stageExceptions, [{ ...receipt, liftedAt: 5 }]);
  assert.deepEqual(store.runRetention(sweep).deletedRunIds, ["run"]);
  assert.equal(store.stageExceptionForRequest("run", "scope"), null);
});
