import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";

/**
 * What is at stake: the N-to-one boundary where a finalized winner is handed to the shipped
 * one-Session Workflow engine. The failures it must rule out are all ways a handoff creates
 * duplicate or wrong Workflow state: a second binding on a restart, a submission of a winner whose
 * checkout drifted, a hidden Preview downgrade of a Live selection, a note conflict silently
 * adopted, a run that both hands off AND types a shipping continuation. Each test drives the engine
 * against a fake Workflow boundary so the whole handoff state machine is exercised without a real
 * WorkflowManager, and asserts the exactly-once, exact-clean, block-visibly contract.
 */

const home = tempDir("mission-ensemble-handoff-");
process.env.HARNESS_HOME = join(home, "state");

import { mkTask } from "./helpers/session-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
const { closeDb, openDb } = await import("../src/server/db.ts");
const { EnsembleStore, clearEnsembleTables } = await import("../src/server/ensembles/store.ts");
const { EnsembleEngine } = await import("../src/server/ensembles/engine.ts");
const { EnsembleManager } = await import("../src/server/ensembles/manager.ts");
const { Registry } = await import("../src/server/registry.ts");
const { FakeGateway, FakeFinalize, FakeWorkflow, stubAdapters, decidePlan, runInsert } = await import("./ensemble-fixture.ts");
import type { EnsembleWorkflowHandoff } from "../src/shared/ensemble.ts";
import { tempDir } from "./temp-root.mjs";

function discovered(over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return {
    syntheticId: "ens",
    agent: "claude",
    name: "Ensemble member",
    nameSource: "process",
    cwd: "/ens-wt",
    gitBranch: null,
    gitRoot: null,
    repoRoot: null,
    pid: 1,
    tty: "ttys77",
    terminals: [],
    startedAt: 0,
    ...over,
  };
}

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => clearEnsembleTables(db));

const PINNED: EnsembleWorkflowHandoff = {
  workflowId: "wf-1",
  workflowVersionId: "wfv-1",
  workflowVersion: 1,
  workflowName: "Ship it",
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 3,
  completionPolicy: "none",
  state: "pending",
  sourceKey: null,
  expectedHeadSha: null,
  bindingId: null,
  runId: null,
  submissionId: null,
  error: null,
};

function harness(finalize: InstanceType<typeof FakeFinalize>) {
  const store = new EnsembleStore(db);
  const gateway = new FakeGateway();
  const engine = new EnsembleEngine({ store, tasks: gateway, publish: () => {}, adapters: stubAdapters(), finalize, now: () => 1000, armTimer: () => () => {} });
  return { store, gateway, engine };
}

async function driveToDecision(store: InstanceType<typeof EnsembleStore>, gateway: InstanceType<typeof FakeGateway>, engine: InstanceType<typeof EnsembleEngine>, handoff: EnsembleWorkflowHandoff | null) {
  const { run } = store.createRun(runInsert(decidePlan(3, 2), { workflowHandoff: handoff }));
  await engine.launch(run.id);
  for (const dispatch of Array.from(gateway.dispatched)) {
    gateway.running(dispatch.taskId, `/wt/${dispatch.taskId}`);
    await engine.wake(run.id);
    const memberId = store.listAttempts(run.id).find((a) => a.taskId === dispatch.taskId)!.memberId;
    await engine.submit({ runId: run.id, memberId, claims: { summary: "did it", checks: [], testEvidence: null }, source: "mcp", requireWorktree: null });
  }
  return run.id;
}

function winnerArtifact(store: InstanceType<typeof EnsembleStore>, runId: string) {
  const member = store.listMembers(runId).find((m) => m.ordinal === 1)!;
  const attemptIds = new Set(store.listAttempts(runId).filter((a) => a.memberId === member.id).map((a) => a.id));
  return store.listArtifacts(runId).find((a) => a.status === "ready" && a.kind === "commit" && a.attemptId !== null && attemptIds.has(a.attemptId))!;
}

function decide(engine: InstanceType<typeof EnsembleEngine>, runId: string, artifactId: string, requestId = "req-1") {
  return engine.decide({ runId, requestId, expectedStatus: "awaiting_decision", selection: { kind: "selected", artifactId }, rationale: "ship this one", actorId: null });
}

// ---- the handoff ----

test("a pinned handoff binds and submits the exact clean snapshot once, and sends NO continuation", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  await decide(engine, runId, artifact.id);

  const run = store.getRun(runId)!;
  assert.equal(run.status, "completed");
  assert.equal(workflow.bindings.length, 1, "exactly one external binding");
  assert.equal(workflow.submits.length, 1, "exactly one external submission");
  // The submission was pinned to the winner's exact snapshot.
  const snapshotSha = (artifact.locator as { snapshotSha: string }).snapshotSha;
  assert.equal(workflow.submits[0]!.expectedHeadSha, snapshotSha);
  const handoff = run.workflowHandoff!;
  assert.equal(handoff.state, "submitted");
  assert.equal(handoff.bindingId, "binding-1");
  assert.equal(handoff.runId, "wfrun-1");
  assert.equal(handoff.expectedHeadSha, snapshotSha);
  assert.equal(finalize.continuations.length, 0, "a Workflow handoff never also types the shipping continuation");
});

test("a note conflict blocks visibly; the operator can skip and finish with the continuation", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.bindResult = { ok: false, reason: "conflict", detail: "another active binding owns this note" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  await decide(engine, runId, artifact.id);

  // Blocked, not adopted: the run stays finalizing with the typed conflict, nothing submitted.
  let run = store.getRun(runId)!;
  assert.equal(run.status, "finalizing");
  assert.equal(run.workflowHandoff!.state, "conflict");
  assert.equal(workflow.submits.length, 0, "a conflict never submits into the conflicting binding");
  assert.equal(finalize.continuations.length, 0);

  // Skip the handoff: the run finishes with the normal continuation instead, exactly once.
  const resolved = await engine.resolveFinalization(runId, true);
  assert.equal(resolved.ok, true);
  run = store.getRun(runId)!;
  assert.equal(run.status, "completed");
  assert.equal(run.workflowHandoff!.state, "skipped");
  assert.equal(finalize.continuations.length, 1, "the skipped handoff finishes with one continuation");
});

test("a replacement waiting on handoff receives continuation when handoff is skipped", async () => {
  const finalize = new FakeFinalize();
  finalize.safeIdle = false;
  const workflow = new FakeWorkflow();
  workflow.bindResult = { ok: false, reason: "conflict", detail: "another active binding owns this note" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  await decide(engine, runId, artifact.id);
  assert.equal(store.getRun(runId)!.status, "finalizing");
  assert.equal(finalize.materialized.length, 1);
  assert.equal(finalize.continuations.length, 0);

  await engine.resolveFinalization(runId, true);
  assert.equal(store.getRun(runId)!.status, "completed");
  assert.equal(finalize.continuations.length, 1);
});

test("a capture mismatch restores the winner and resumes the SAME submission - never a second binding", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.submitResult = { ok: false, reason: "mismatch", detail: "HEAD drifted" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  const restoresBefore = finalize.restored.length;
  await decide(engine, runId, artifact.id);

  // The mismatch is healed by restoring the winner exactly; the run stays finalizing to resume.
  let run = store.getRun(runId)!;
  assert.equal(run.status, "finalizing");
  assert.equal(workflow.bindings.length, 1, "one binding");
  assert.ok(finalize.restored.length > restoresBefore, "the winner was restored to heal the mismatch");
  assert.equal(run.workflowHandoff!.bindingId, "binding-1", "the binding is kept for the resume");

  // Now the capture succeeds: resume submits into the SAME binding, without creating a second.
  workflow.submitResult = { ok: true, runId: "wfrun-1", submissionId: "wfsub-1" };
  const resolved = await engine.resolveFinalization(runId, false);
  assert.equal(resolved.ok, true);
  run = store.getRun(runId)!;
  assert.equal(run.status, "completed");
  assert.equal(workflow.bindings.length, 1, "the resume did not create a second binding");
  assert.equal(workflow.submits.length, 2, "the same external submission was resumed");
  assert.equal(run.workflowHandoff!.state, "submitted");
});

test("a crash after binding but before submit reuses the same binding on recovery", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  // Bind succeeds, but submit throws once (a crash mid-submit) - the binding is durable, the run is not done.
  workflow.submitResult = { ok: false, reason: "other", detail: "the daemon exited mid-submit" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  await decide(engine, runId, artifact.id);
  assert.equal(store.getRun(runId)!.status, "finalizing");
  assert.equal(store.getRun(runId)!.workflowHandoff!.bindingId, "binding-1");
  assert.equal(workflow.bindings.length, 1);

  // Recovery re-drives: the persisted binding id means ensureBinding is NOT called again.
  workflow.submitResult = { ok: true, runId: "wfrun-1", submissionId: "wfsub-1" };
  await engine.recover(runId);
  assert.equal(store.getRun(runId)!.status, "completed");
  assert.equal(workflow.bindings.length, 1, "recovery reused the same binding");
});

test("a dead restored session with a durable binding is never replaced", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.submitResult = { ok: false, reason: "other", detail: "submission unavailable" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  const winnerTask = store.listAttempts(runId).find((attempt) => attempt.id === artifact.attemptId)!.taskId!;
  await decide(engine, runId, artifact.id);
  assert.equal(store.getRun(runId)!.workflowHandoff!.bindingId, "binding-1");

  gateway.vanish(winnerTask);
  await engine.recover(runId);
  assert.equal(store.getRun(runId)!.status, "finalizing");
  assert.equal(store.getRun(runId)!.workflowHandoff!.bindingId, "binding-1");
  assert.equal(workflow.bindings.length, 1);
  assert.equal(finalize.materialized.length, 0);
});

test("skipping a durable handoff replaces a dead restored session", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.submitResult = { ok: false, reason: "other", detail: "submission unavailable" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, PINNED);
  const artifact = winnerArtifact(store, runId);
  const winnerTask = store.listAttempts(runId).find((attempt) => attempt.id === artifact.attemptId)!.taskId!;
  await decide(engine, runId, artifact.id);

  gateway.vanish(winnerTask);
  const resolved = await engine.resolveFinalization(runId, true);
  const run = store.getRun(runId)!;
  assert.equal(resolved.ok, true);
  assert.equal(run.status, "completed");
  assert.equal(run.workflowHandoff!.state, "skipped");
  assert.equal(run.workflowHandoff!.bindingId, "binding-1");
  assert.equal(finalize.materialized.length, 1);
  assert.equal(finalize.continuations.length, 0);
});

// ---- the manual-binding guard ----

test("an active ensemble member's session cannot be bound to a workflow; a settled one can", () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered()]);
  const store = new EnsembleStore(db);
  const manager = new EnsembleManager(registry, store);
  registry.upsertTask(mkTask({ id: "task-ens", status: "running", sessionId: "ens", worktreePath: "/ens-wt" }));
  const created = manager.create({
    sourceKey: "guard:1",
    sourceKind: "manual",
    sourceId: null,
    title: "guard",
    intent: "implement",
    repoRoot: "/repo",
    strategyId: "best_of_n",
    strategyConfig: { members: [{}, {}] },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const member = store.listMembers(created.run.id)[0]!;
  store.reserveAttempt(
    { runId: created.run.id, memberId: member.id, attempt: 1, taskId: "task-ens", sessionId: null, agent: null, requestedModel: null, requestedEffort: null, baseSha: null, worktreePath: null, branch: null, status: "pending" },
    ["pending"],
  );
  // A launching (active) member owns the session - refused, with a human sentence.
  assert.match(manager.canBindSessionToWorkflow("ens") ?? "", /active ensemble member/);
  db.prepare(`UPDATE ensemble_members SET status = 'future_active' WHERE id = ?`).run(member.id);
  assert.match(manager.canBindSessionToWorkflow("ens") ?? "", /cannot classify/);
  // The winner is bound only AFTER it is marked retained, and by then the session is eligible.
  db.prepare(`UPDATE ensemble_members SET status = 'retained' WHERE id = ?`).run(member.id);
  assert.equal(manager.canBindSessionToWorkflow("ens"), null);
  // A session running no ensemble member is always eligible.
  assert.equal(manager.canBindSessionToWorkflow("nobody"), null);
});

test("no Workflow module imports the Ensemble store - the guard is a one-way answer", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const dir = fileURLToPath(new URL("../src/server/workflows/", import.meta.url));
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".ts")) continue;
    const src = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(src, /ensembles\/(store|manager|engine)/, `${file} must not import the ensemble store/manager/engine`);
  }
});

test("Phase 5: member, stage and handoff outcomes survive repeated publication once per identity", async () => {
  const { enableExperience } = await import("./helpers/experience-assertions.ts");
  enableExperience();
  const store = new EnsembleStore(db);
  const gateway = new FakeGateway();
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.bindResult = { ok: false, reason: "conflict", detail: "PRIVATE_SENTINEL handoff conflict" };
  finalize.workflow = workflow;
  const manager = new EnsembleManager(new Registry(), store);
  const engine = new EnsembleEngine({ store, tasks: gateway, adapters: stubAdapters(), finalize,
    publish: (runId) => { manager.publish(runId); }, now: () => 1000, armTimer: () => () => {} });
  const runId = await driveToDecision(store, gateway, engine, { ...PINNED, workflowName: "PRIVATE_SENTINEL" });
  const observations = () => (db.prepare(`SELECT facts_json, refs_json, actor_json FROM telemetry_journal
    WHERE name = 'mission.automation.transition' AND json_extract(facts_json, '$.feature') = 'ensembles'
      AND EXISTS (SELECT 1 FROM json_each(profiles_json) WHERE value = 'local') ORDER BY seq`)
    .all() as { facts_json: string; refs_json: string; actor_json: string }[])
    .map((row) => ({ facts: JSON.parse(row.facts_json), refs: JSON.parse(row.refs_json), actor: JSON.parse(row.actor_json) }));
  const outcomes = (action: string, outcome: string) => observations()
    .filter((e) => e.facts.action === action && e.facts.outcome === outcome);
  const republish = () => {
    const before = observations();
    manager.publish(runId); manager.publish(runId);
    assert.deepEqual(observations(), before, "republishing owner state cannot recount any child outcome");
  };

  assert.equal(store.getRun(runId)?.status, "awaiting_decision");
  assert.equal(outcomes("member", "running").length, 3);
  assert.equal(outcomes("member", "applied").length, 3);
  assert.equal(new Set(outcomes("member", "applied").map((e) => e.refs.subject_id)).size, 3,
    "all three member identities are distinct, even though they have the same outcome");
  assert.equal(outcomes("stage", "applied").length, 1, "the member wave has completed");
  assert.equal(outcomes("stage", "waiting").length, 1, "the human decision stage is waiting");
  assert.equal(outcomes("handoff", "pending").length, 1);
  assert.equal(outcomes("handoff", "applied").length, 0);
  republish();

  await decide(engine, runId, winnerArtifact(store, runId).id);
  assert.equal(store.getRun(runId)?.workflowHandoff?.state, "conflict");
  assert.equal(outcomes("handoff", "refused").length, 1);
  assert.equal(outcomes("handoff", "applied").length, 0, "a conflict does not complete the handoff");
  republish();

  workflow.bindResult = { ok: true, bindingId: "binding-1", created: true };
  assert.equal((await engine.resolveFinalization(runId, false)).ok, true);
  assert.equal(store.getRun(runId)?.status, "completed");
  assert.equal(store.getRun(runId)?.workflowHandoff?.state, "submitted");
  assert.equal(outcomes("member", "applied").length, 3, "retaining the winner does not recount its submitted outcome");
  assert.equal(outcomes("stage", "applied").length, 3, "wave, decision and finalization each complete once");
  assert.equal(new Set(outcomes("stage", "applied").map((e) => e.refs.subject_id)).size, 3);
  assert.equal(outcomes("handoff", "refused").length, 1, "recovery preserves the earlier refusal");
  assert.equal(outcomes("handoff", "applied").length, 1);
  republish();

  const facts = observations();
  assert.equal(new Set(facts.map((e) => `${e.facts.action}:${e.refs.subject_id}:${e.facts.outcome}`)).size, facts.length);
  assert.ok(facts.every((e) => e.facts.coverage === "owner_transition"));
  assert.ok(facts.every((e) => e.actor.kind === "system" && e.actor.basis === "owner"));
  assert.ok(!JSON.stringify(facts).includes("PRIVATE_SENTINEL"));
});
