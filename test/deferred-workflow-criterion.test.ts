import assert from "node:assert/strict";
import test from "node:test";
import { evaluateWorkflowEvidenceReadiness } from "../src/shared/workflow.ts";
import { Registry } from "../src/server/registry.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { approveDeferredProof, createDeferredCriterion, deferredCriterionForRun } from "../src/server/workflows/deferred-criterion.ts";

const alert = { id: "alert", text: "Show the alert receipt after deployment", material: true, suggestedProofClass: null, fulfilledByAction: null };
const tests = { id: "tests", text: "Run implementation tests", material: true, suggestedProofClass: null };

test("a named follow-up leaves the alert criterion visible without gating implementation", () => {
  const base = { criterionMappings: [], coverage: [], evidence: [], enforceCoverage: true };
  const active = evaluateWorkflowEvidenceReadiness({ ...base, canonicalCriteria: [alert] });
  assert.equal(active.status, "gaps");
  const deferred = evaluateWorkflowEvidenceReadiness({ ...base, canonicalCriteria: [alert], deferredCriterionId: alert.id });
  assert.equal(deferred.status, "ready");
  assert.equal(deferred.criteria[0]?.criterion, alert.text);
  const otherGate = evaluateWorkflowEvidenceReadiness({ ...base, canonicalCriteria: [alert, tests], deferredCriterionId: alert.id });
  assert.equal(otherGate.status, "gaps");
  assert.deepEqual(otherGate.criteria.filter((row) => row.gaps.length).map((row) => row.criterionId), [tests.id]);
  assert.equal(evaluateWorkflowEvidenceReadiness({ ...base, canonicalCriteria: [{ ...alert, fulfilledByAction: "pull_request" }], deferredCriterionId: alert.id }).status, "gaps");
});

test("only a matching, retained delivery receipt clears the selected task's proof blocker", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const followUp = mkTask({ id: "deploy", title: "Deploy monitor and verify alert delivery", status: "backlog" });
  const downstream = mkTask({ id: "sign-off", title: "Post-deployment rollout sign-off", status: "backlog", planInputError: "Unresolved plan input" });
  const neighbor = mkTask({ id: "neighbor", status: "backlog" });
  registry.upsertTasks([followUp, downstream, neighbor]);
  const requirement = { monitor: "m-53", alert: "replica down", environment: "production", deployment: "deploy-91", destination: "operations", source: "monitoring" };
  const actor = "Release operator";
  const runId = "review-alert";
  const move = { criterionId: alert.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
    owner: "Monitoring owner", requirement, actor, amendment: { reason: "Use the notification archive", source: "archive" } };
  assert.throws(() => createDeferredCriterion({ runId, move: { ...move, owner: " " }, criterion: alert, followUp, downstream }));
  assert.throws(() => createDeferredCriterion({ runId, move, criterion: { ...alert, fulfilledByAction: undefined }, followUp, downstream }), /classified/);
  createDeferredCriterion({ runId, move, criterion: alert, followUp, downstream });
  assert.throws(() => createDeferredCriterion({ runId: "cycle", move: { ...move, followUpTaskId: downstream.id, downstreamTaskId: followUp.id },
    criterion: alert, followUp: downstream, downstream: followUp }), /producer/);
  registry.refreshDeploymentProofs();
  const record = deferredCriterionForRun(runId)!;
  assert.equal(record.criterion.text, alert.text);
  assert.equal(record.owner, move.owner);
  assert.equal(record.amendment?.approvedBy, actor);
  assert.deepEqual(tasks.dependencyBlockers(followUp), []);
  assert.deepEqual(tasks.dependencyBlockers(neighbor), []);
  assert.ok(tasks.dependencyBlockers(downstream).some((blocker) => blocker.title.includes(alert.text)));
  await assert.rejects(async () => tasks.complete(downstream.id, "Signed off"), /pending deployment proof/);

  const now = Date.now();
  const receipt = { ...requirement, kind: "notification_receipt", source: "archive", receiptId: "delivery-11",
    outcome: "delivered", deployedAt: now - 2000, deliveredAt: now - 1000 };
  for (const artifact of ["a PR URL", JSON.stringify({ ...receipt, destination: "another inbox" }),
    JSON.stringify({ ...receipt, deliveredAt: now - 3000 }), JSON.stringify({ ...receipt, outcome: "queued" })]) {
    assert.throws(() => approveDeferredProof(runId, { actor, artifact, verifiedSource: true }));
    assert.ok(tasks.dependencyBlockers(downstream).some((blocker) => blocker.title.includes(alert.text)));
  }
  approveDeferredProof(runId, { actor, artifact: JSON.stringify(receipt), verifiedSource: true });
  registry.refreshDeploymentProofs();
  assert.equal(deferredCriterionForRun(runId)?.proof?.receipt.receiptId, receipt.receiptId);
  assert.ok(tasks.dependencyBlockers(downstream).every((blocker) => !blocker.title.includes(alert.text)));
  assert.ok(tasks.dependencyBlockers(downstream).some((blocker) => blocker.title === "Unresolved plan input"));
});
