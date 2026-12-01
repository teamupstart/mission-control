import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/server/routes.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { QueueManager } from "../src/server/queue.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { workflowInspectorGate } from "../src/shared/workflow-lifecycle.ts";
import { setInspectorConfig } from "../src/server/inspector/config.ts";
import { BUILTIN_WORKFLOWS } from "../src/server/workflows/builtin-workflows.ts";
import { openDb } from "../src/server/db.ts";
import { Registry } from "../src/server/registry.ts";
import { WorkflowManager } from "../src/server/workflows/manager.ts";
import { WorkflowStore } from "../src/server/workflows/store.ts";

test("one settings invalidation selects active gates once across retained PR and workflow history", async t => {
  const db = openDb();
  const store = new WorkflowStore(db);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store);
  manager.start();
  t.after(() => manager.stop());

  const gate = {
    prKey: "example/repo#591", prUrl: null, targetHeadSha: null, failedHeadSha: null,
    enteredAt: 1, lastObservedAt: null, observedHeadSha: null, reviewPosture: null,
    waitReason: "review_pending", findingFingerprints: [],
  };
  const seed = db.prepare(`INSERT INTO workflow_runs
    (id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
     trigger_source, trigger_key, started_at, updated_at, gate_state_json)
    VALUES (?, 'binding', 'version', ?, ?, 2, 'manual', ?, 1, 1, ?)`);
  const version = BUILTIN_WORKFLOWS.flatMap(workflow => workflow.versions)
    .find(candidate => candidate.completionPolicy.kind === "inspector");
  assert.ok(version);
  setInspectorConfig({ enabled: true });
  const binding = store.insertBinding({
    id: "pinned-binding", workflowVersionId: version.id, noteKey: "pinned-session",
    sessionId: "pinned-session", sessionAgent: "claude", sessionName: "pinned",
    sessionCwd: "/repo", sessionRepoRoot: "/repo", triggerMode: "manual",
    deliveryMode: "preview", maxRepairRounds: 2, now: 1,
  });
  store.createInitialSubmission(
    { id: "pinned", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "pinned", now: 1 },
    { id: "pinned-submission", triggerSource: "manual", triggerKey: "pinned", context: {}, evidence: {}, now: 1 },
  );
  store.setRunState("pinned", "waiting_for_inspector", "inspector_review", gate);
  store.transact(() => {
    db.exec(`WITH RECURSIVE numbers(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM numbers WHERE i < 591)
      INSERT INTO inspector_prs (key, url, owner, repo, number, source, state, adopted_at, updated_at)
      SELECT 'example/repo#' || i, 'https://github.com/example/repo/pull/' || i, 'example', 'repo',
        i, 'hook', CASE WHEN i <= 581 THEN 'closed' ELSE 'open' END, 1, 1 FROM numbers`);
    for (let i = 1; i <= 955; i++) {
      const terminal = i <= 870;
      seed.run(String(i), terminal ? "completed" : "running", terminal ? "complete" : "activating",
        String(i), terminal ? JSON.stringify(gate) : null);
    }
    seed.run("closed", "blocked", "inspector_pr_closed", "closed", JSON.stringify({ ...gate, prKey: "example/repo#1" }));
    seed.run("wrapped", "blocked", "delivery_blocked", "wrapped", JSON.stringify({ gate }));
    seed.run("unpinned", "waiting_for_pr", "inspector_missing_pr", "unpinned", JSON.stringify({ ...gate, prKey: null }));
  });

  const candidates = t.mock.method(store, "inspectorGateCandidates");
  const history = t.mock.method(store, "listRuns");
  const app = buildApp({ registry, workflows: manager, tasks: new TaskManager(registry),
    reviews: new ReviewManager(registry), queues: new QueueManager(registry) });
  const response = await app.request("/api/inspector/config", {
    method: "PUT", headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).enabled, false);
  await manager.settleBackgroundWork();
  const pinned = store.getRun("pinned");
  assert.ok(pinned);
  assert.equal(pinned.currentPhase, "inspector_disabled");
  const updatedGate = workflowInspectorGate({ status: pinned.status, phase: pinned.currentPhase, gateState: pinned.gateState });
  assert.ok(updatedGate);
  assert.equal(updatedGate.prKey, gate.prKey);
  assert.equal(updatedGate.lastObservedAt, null);
  assert.equal(updatedGate.observedHeadSha, null);
  assert.equal(history.mock.callCount(), 0);
  assert.equal(candidates.mock.callCount(), 1);
  const ids = (rows: ReturnType<typeof store.inspectorGateCandidates>) => rows.map(row => row.id).sort();
  assert.deepEqual(ids(candidates.mock.calls[0]!.result!), ["closed", "pinned", "unpinned", "wrapped"]);

  registry.inspectionUpdated(gate.prKey, "observed-head", "OPEN");
  assert.equal(history.mock.callCount(), 0);
  assert.equal(candidates.mock.callCount(), 2);
  const observation = candidates.mock.calls[1]!;
  assert.deepEqual(observation.arguments, [gate.prKey]);
  assert.deepEqual(ids(observation.result!), ["pinned", "unpinned", "wrapped"]);
});
