import assert from "node:assert/strict";
import test from "node:test";
import { evaluateWorkflowEvidenceReadiness } from "../src/shared/workflow.ts";
import { Registry } from "../src/server/registry.ts";
import { TaskManager } from "./helpers/task-manager-fixture.ts";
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

test("approving one run's proof leaves another follow-up's gate on the same task in place", () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const monitor = mkTask({ id: "deploy-monitor", title: "Deploy monitor", status: "backlog" });
  const pager = mkTask({ id: "deploy-pager", title: "Deploy pager route", status: "backlog" });
  const downstream = mkTask({ id: "shared-sign-off", title: "Shared sign-off", status: "backlog" });
  registry.upsertTasks([monitor, pager, downstream]);
  const requirement = { monitor: "m-7", alert: "disk full", environment: "production", deployment: "deploy-7", destination: "operations", source: "monitoring" };
  const pagerAlert = { ...alert, id: "pager-alert", text: "Show the pager receipt after deployment" };
  const actor = "Release operator";
  const moveFor = (followUp: typeof monitor, criterion: typeof alert) => ({ criterionId: criterion.id, followUpTaskId: followUp.id,
    downstreamTaskId: downstream.id, owner: "Monitoring owner", requirement, actor });
  createDeferredCriterion({ runId: "run-monitor", move: moveFor(monitor, alert), criterion: alert, followUp: monitor, downstream });
  createDeferredCriterion({ runId: "run-pager", move: moveFor(pager, pagerAlert), criterion: pagerAlert, followUp: pager, downstream });
  registry.refreshDeploymentProofs();
  const gates = () => tasks.dependencyBlockers(downstream).map((blocker) => blocker.title);
  assert.equal(gates().length, 2);

  const now = Date.now();
  const receipt = { ...requirement, kind: "monitoring_run", receiptId: "run-77", outcome: "delivered",
    deployedAt: now - 2000, deliveredAt: now - 1000 };
  approveDeferredProof("run-monitor", { actor, artifact: JSON.stringify(receipt), verifiedSource: true });
  registry.refreshDeploymentProofs();
  assert.deepEqual(gates(), [`Deployment proof: ${pagerAlert.text} (Monitoring owner, ${pager.title})`]);
  assert.throws(() => approveDeferredProof("run-monitor", { actor, artifact: JSON.stringify(receipt), verifiedSource: true }), /immutable/);
  assert.deepEqual(gates(), [`Deployment proof: ${pagerAlert.text} (Monitoring owner, ${pager.title})`]);
});

test("a gated task the registry is not holding is re-admitted with its pending proof", () => {
  const followUp = mkTask({ id: "evicted-producer", title: "Deploy probe", status: "backlog" });
  const downstream = mkTask({ id: "evicted-consumer", title: "Evicted sign-off", status: "backlog" });
  const requirement = { monitor: "m-9", alert: "latency", environment: "production", deployment: "deploy-9", destination: "operations", source: "monitoring" };
  createDeferredCriterion({ runId: "run-evicted", criterion: alert, followUp, downstream, move: {
    criterionId: alert.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
    owner: "Monitoring owner", requirement, actor: "Release operator",
  } });
  // A fresh registry stands in for one that evicted the task: neither holds it in memory.
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask({ ...downstream, pendingDeploymentProofs: undefined });
  assert.deepEqual(registry.getTask(downstream.id)?.pendingDeploymentProofs,
    [`Deployment proof: ${alert.text} (Monitoring owner, ${followUp.title})`]);
  assert.ok(tasks.dependencyBlockers(downstream).some((blocker) => blocker.title.includes(alert.text)));
  registry.upsertTask(followUp);
  assert.equal(registry.getTask(followUp.id)?.pendingDeploymentProofs, undefined);
});

test("a pending proof keeps an evicted producer's dependency in cycle checks", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const prerequisite = mkTask({ id: "evicted-cycle-prerequisite" });
  const followUp = mkTask({ id: "evicted-cycle-producer" });
  const downstream = mkTask({ id: "evicted-cycle-consumer" });
  registry.upsertTasks([prerequisite, followUp, downstream]);
  assert.ok((await tasks.update(followUp.id, {
    dependencies: [{ type: "task", taskId: prerequisite.id }],
  })).ok);
  createDeferredCriterion({ runId: "evicted-cycle-run", criterion: alert, followUp, downstream, move: {
    criterionId: alert.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
    owner: "Monitoring owner", actor: "Release operator",
    requirement: { monitor: "probe", alert: "latency", environment: "production", deployment: "deploy-9",
      destination: "operations", source: "monitoring" },
  } });
  registry.refreshDeploymentProofs();
  assert.ok((await tasks.cancel(followUp.id)).ok);
  const updatedAt = Date.now() + 1;
  registry.upsertTasks(Array.from({ length: 50 }, (_, index) =>
    mkTask({ id: `evicted-cycle-history-${index}`, status: "done", updatedAt })));
  assert.equal(registry.getTask(followUp.id), undefined);
  assert.equal(tasks.getDurable(followUp.id)?.dependencies[0]?.satisfiedAt, null);
  assert.equal(tasks.deferredProofWouldCreateCycle(prerequisite, followUp.id), true);

  const edit = await tasks.update(prerequisite.id, { dependencies: [{ type: "task", taskId: downstream.id }] });
  assert.equal(edit.ok, false);
  assert.match(edit.error ?? "", /dependencies cannot form a cycle/);
  assert.deepEqual(registry.getTask(prerequisite.id)?.dependencies, []);
});

test("a throwing observer cannot interrupt a committed proof refresh or hide later tasks", () => {
  const registry = new Registry();
  const pairs = ["first", "second"].map(id => ({
    followUp: mkTask({ id: "publish-" + id, status: "backlog" }),
    downstream: mkTask({ id: "consume-" + id, status: "backlog" }),
  }));
  const requirement = { monitor: "m", alert: "disk", environment: "prod", deployment: "d", destination: "ops", source: "monitoring" };
  for (const { followUp, downstream } of pairs) {
    registry.upsertTasks([followUp, downstream]);
    createDeferredCriterion({ runId: downstream.id, criterion: alert, followUp, downstream, move: {
      criterionId: alert.id, followUpTaskId: followUp.id, downstreamTaskId: downstream.id,
      owner: "Ops", requirement, actor: "Release operator",
    } });
  }
  registry.refreshDeploymentProofs(false);
  const now = Date.now();
  for (const { downstream } of pairs) {
    approveDeferredProof(downstream.id, { actor: "Release operator", verifiedSource: true,
      artifact: JSON.stringify({ ...requirement, kind: "monitoring_run", receiptId: downstream.id,
        outcome: "delivered", deployedAt: now - 2000, deliveredAt: now - 1000 }) });
  }
  const observed: string[] = [];
  registry.subscribe(() => { throw new Error("broken observer"); });
  registry.subscribe(event => {
    if (event.type !== "task_upsert") return;
    const stale = pairs.some(({downstream}) => registry.getTask(downstream.id)?.pendingDeploymentProofs);
    observed.push(stale ? "stale" : event.task.id);
  });
  registry.refreshDeploymentProofs();
  assert.deepEqual(observed, pairs.map(({ downstream }) => downstream.id));
});
