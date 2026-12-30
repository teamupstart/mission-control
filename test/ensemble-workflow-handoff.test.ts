import { after, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { deferred } from "./helpers/deferred.ts";
import { PNG_IMAGE } from "./helpers/llm-image-fixtures.ts";

/**
 * What is at stake: the N-to-one boundary where a finalized winner is handed to the shipped
 * one-Session Workflow engine. The failures it must rule out are all ways a handoff creates
 * duplicate or wrong Workflow state: a second binding on a restart, a submission of a winner whose
 * checkout drifted, a hidden Preview downgrade of a Live selection, a note conflict silently
 * adopted, a run that both hands off AND types a shipping continuation. Most tests fake the
 * Workflow boundary. The stale capture case exercises the production adapter and WorkflowManager.
 */

const home = tempDir("mission-ensemble-handoff-");
process.env.HARNESS_HOME = join(home, "state");

import { mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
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

function harness(finalize: InstanceType<typeof FakeFinalize>, checkoutSha?: string, gateway = new FakeGateway()) {
  const store = new EnsembleStore(db);
  const engine = new EnsembleEngine({ store, tasks: gateway, publish: () => {}, adapters: stubAdapters(checkoutSha), finalize, now: () => 1000, armTimer: () => () => {} });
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

for (const safeIdle of [true, false]) {
  test(`Live handoff retries on the ${safeIdle ? "retained" : "replacement"} winner after trust is restored`, async () => {
    const finalize = new FakeFinalize();
    finalize.safeIdle = safeIdle;
    const workflow = new FakeWorkflow();
    workflow.bindResult = { ok: false, reason: "unavailable", detail: "Grant Workflows act in Settings → Trust" };
    finalize.workflow = workflow;
    const { store, gateway, engine } = harness(finalize);
    const runId = await driveToDecision(store, gateway, engine, {
      ...PINNED, triggerMode: "foreman_complete", deliveryMode: "live",
    });
    assert.equal(workflow.bindings.length, 0);
    const artifact = winnerArtifact(store, runId);
    await decide(engine, runId, artifact.id);
    const blocked = store.getRun(runId)!;
    assert.equal(blocked.status, "finalizing");
    assert.match(blocked.workflowHandoff!.error!, /Settings → Trust/);
    assert.equal(workflow.submits.length, 0);
    workflow.bindResult = { ok: true, bindingId: "winner-binding", created: true };
    await engine.resolveFinalization(runId, false);
    const winner = store.getRun(runId)!;
    assert.equal(winner.status, "completed");
    assert.equal(winner.workflowHandoff!.state, "submitted");
    assert.equal(winner.workflowHandoff!.deliveryMode, "live");
    assert.deepEqual(workflow.bindings[1], workflow.bindings[0]);
    assert.equal(workflow.bindings[1]!.workflowVersionId, PINNED.workflowVersionId);
    const expectedSession = safeIdle ? finalize.restored[0]!.sessionId : `repl-${finalize.materialized[0]!.taskId}`;
    assert.equal(workflow.bindings[1]!.sessionId, expectedSession);
    assert.deepEqual(workflow.submits, [{
      bindingId: "winner-binding", expectedHeadSha: (artifact.locator as { snapshotSha: string }).snapshotSha,
    }]);
    assert.equal(finalize.continuations.length, 0);
  });
}

test("explicit skip after a Live submission refusal releases the claim before one continuation", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  const trace: string[] = [];
  const skip = workflow.skipPending.bind(workflow);
  workflow.skipPending = bindingId => {
    const result = skip(bindingId);
    trace.push("skip");
    return result;
  };
  const deliver = finalize.deliverContinuation.bind(finalize);
  finalize.deliverContinuation = input => {
    trace.push("deliverContinuation");
    return deliver(input);
  };
  workflow.submitResult = { ok: false, reason: "unavailable", detail: "Live delivery disabled" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, {
    ...PINNED, triggerMode: "foreman_complete", deliveryMode: "live",
  });
  await decide(engine, runId, winnerArtifact(store, runId).id);
  assert.equal(store.getRun(runId)?.workflowHandoff?.state, "failed");
  assert.equal(store.getRun(runId)?.workflowHandoff?.restoreRetryRequired, true);
  await engine.wake(runId);
  assert.equal(workflow.submits.length, 1);
  assert.equal(finalize.continuations.length, 0);
  await engine.resolveFinalization(runId, true);
  assert.deepEqual(trace, ["skip", "deliverContinuation"]);
  assert.deepEqual(workflow.skipped, ["binding-1"]);
  assert.equal(finalize.continuations.length, 1);
  assert.equal(store.getRun(runId)?.workflowHandoff?.state, "skipped");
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
  await engine.wake(runId);
  run = store.getRun(runId)!;
  assert.equal(run.status, "completed");
  assert.equal(workflow.bindings.length, 1, "the resume did not create a second binding");
  assert.equal(workflow.submits.length, 2, "the same external submission was resumed");
  assert.equal(run.workflowHandoff!.state, "submitted");
});

test("stale Live capture survives a crash before the Ensemble hold and preserves unsaved work until explicit retry of the same reservation",
  t => checkInterruptedCapture(t, "stale"));
test("a lost Live mismatch response preserves the original checkpoint, reservation and newer draft across restart",
  t => checkInterruptedCapture(t, "mismatch-edited"));
test("a lost Live mismatch response restores an unchanged checkout once from the original checkpoint",
  t => checkInterruptedCapture(t, "mismatch-unchanged"));

async function lostResponseFixture(t: TestContext, scenario: string, deliveryMode: "live" | "preview" = "live") {
  const { createFinalizeDeps } = await import("../src/server/ensembles/finalize-deps.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { PersonaManager } = await import("../src/server/workflows/personas.ts");
  const { captureRepositoryBoundaryChanged, fallbackWorkflowContext, readWorkflowContextRaw } = await import("../src/server/workflows/context.ts");
  const { getWorkflowPolicy, setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { ENSEMBLE_LIVE_REVIEW_FLAG_ID: id } = await import("../src/shared/feature-flag-registry.ts");
  const cwd = tempDir("interrupted-winner-");
  const snapshotSha = seedGitRepo(cwd, { branch: "feature" });
  const policy = getWorkflowPolicy();
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [cwd] });
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  t.after(() => {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    setWorkflowPolicy(policy);
  });

  const finalize = new FakeFinalize();
  const { store, gateway, engine } = harness(finalize, snapshotSha);
  const workflowId = `wf-${scenario}`;
  const workflowVersionId = `wfv-${scenario}`;
  const triggerMode = scenario === "cancel-before-skip" ? "foreman_complete" : "manual";
  if (triggerMode === "foreman_complete") {
    const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
    const { enabled } = getForemanConfig();
    setForemanConfig({ enabled: true });
    t.after(() => { setForemanConfig({ enabled }); });
  }
  const runId = await driveToDecision(store, gateway, engine, { ...PINNED, workflowId, workflowVersionId, triggerMode, deliveryMode });
  const artifact = winnerArtifact(store, runId);
  const winnerTask = store.listAttempts(runId).find(a => a.id === artifact.attemptId)!.taskId!;
  const sessionId = gateway.sessionId(winnerTask)!;
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: sessionId, cwd, gitRoot: cwd, repoRoot: cwd, agentSessionId: `winner-${scenario}` })]);
  registry.upsertGoal(sessionId, { prompt: "Keep the winner", text: "Keep the winner", source: "heuristic" });
  if (scenario === "reserved-reconnect") {
    registry.upsertTask(mkTask({ id: winnerTask, status: "running", sessionId, worktreePath: cwd }));
  }
  const reviews = new PersonaManager(registry).store;
  const draft = join(cwd, "in-progress.txt");
  const drift = join(cwd, "original.txt");
  let writeDuringCapture = scenario === "stale";
  const revokeDuringCapture = scenario === "grant-revoked";
  const revokeBeforeReservation = scenario === "grant-before-reservation";
  const revokeDirty = scenario === "grant-dirty";
  const workflows = new WorkflowManager(registry, reviews, {
    compactContext: async raw => {
      if (revokeDuringCapture) setWorkflowPolicy({ repoAllowlist: [] });
      return fallbackWorkflowContext(raw, null);
    },
    boundaryChanged: async (...args) => {
      if (revokeDirty) setWorkflowPolicy({ repoAllowlist: [] });
      // Change the checkout after the clean read, while the capture boundary is being verified.
      if (writeDuringCapture) {
        writeDuringCapture = false;
        writeFileSync(draft, "winner's unsaved work");
      }
      return captureRepositoryBoundaryChanged(...args);
    },
  });
  assert.ok(reviews.insertWorkflow({
    id: workflowId, name: workflowId, normalizedName: workflowId, description: "",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
      ],
      edges: [{ id: "done", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
    },
    completionPolicy: { kind: "none" }, resumptionPolicy: "manual", evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode, deliveryMode, maxRepairRounds: PINNED.maxRepairRounds },
    createdAt: 1, updatedAt: 1,
  }).ok);
  assert.ok(reviews.publishWorkflow(workflowId, 1, workflowVersionId, 2).ok);
  const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
  const initial = createFinalizeDeps({ registry, tasks: new TaskManager(registry), workflows: testRouterForManager(workflows, registry) }).workflow!;
  const interruptFirst = scenario === "initial-interrupted" || scenario === "initial-skip" || scenario === "reserved-reconnect";
  const reserve = reviews.reserveInitialSubmission.bind(reviews);
  const crash = interruptFirst && t.mock.method(reviews, "reserveInitialSubmission", (...args: Parameters<typeof reserve>) => {
    const created = reserve(...args);
    assert.ok(!("expired" in created) && !created.idempotent);
    throw new Error("crash after reserving round one");
  });
  finalize.workflow = interruptFirst ? initial : {
    ...initial,
    async submit(input) {
      if (scenario === "transfer-before-reservation") {
        const { reserveSessionTransfer, updateSessionTransfer } = await import("../src/server/session-transfers/store.ts");
        const noteKey = reviews.getBinding(input.bindingId)!.noteKey;
        const transfer = reserveSessionTransfer({ sourceSessionId: sessionId, noteKey, taskId: null, facts: {
          agent: "claude", nativeId: noteKey, sourceName: "Transfer", sourceRuntime: "sdk", sourceEpisodeId: null,
          cwd, repoRoot: cwd, taskIdentity: null, taskEpisodeId: null, pinnedBindings: [], leaseRoot: cwd,
          leaseId: "lease", backend: null, home: null, sourceStopped: false, stopStarted: false, sourceProcess: null,
          launchAt: null, launchOutcome: "not_started", canEnd: false,
        } });
        const refused = await initial.submit(input);
        assert.ok(!refused.ok && refused.reason === "conflict");
        assert.match(refused.detail, /transfer in Sitrep/);
        updateSessionTransfer(transfer, { state: "aborted" });
        throw new Error("crash before Ensemble records the transfer refusal");
      }
      if (scenario === "session-before-reservation") {
        registry.getSession(sessionId)!.state = "exited";
        const refused = await initial.submit(input);
        assert.ok(!refused.ok && refused.reason === "unavailable");
        assert.match(refused.detail, /reconnect the winning session/i);
        throw new Error("crash before Ensemble records the session refusal");
      }
      if (scenario === "pending-replay" || scenario === "archived-accepted") {
        throw new Error("crash before Ensemble sends the submission");
      }
      if (scenario === "image-changed") {
        const { stageAgentWorkflowEvidence } = await import("../src/server/workflows/images.ts");
        const image = join(cwd, "winner.png");
        writeFileSync(join(cwd, ".git", "info", "exclude"), "/winner.png\n");
        writeFileSync(image, PNG_IMAGE);
        await stageAgentWorkflowEvidence({
          store: reviews, noteKey: reviews.getBinding(input.bindingId)!.noteKey,
          task: { repoRoot: cwd, worktreePath: cwd, baseSha: null, extraRepos: [] }, fallbackRoot: cwd,
          images: [{ kind: "agent", clientItemId: "winner", path: "winner.png", caption: "Winner", repositoryScope: "repo-01" }],
        });
        writeFileSync(image, Buffer.concat([PNG_IMAGE, Buffer.from([0])]));
        assert.equal(gitIn(cwd, "status", "--porcelain"), "");
      } else if (revokeBeforeReservation) setWorkflowPolicy({ repoAllowlist: [] });
      else if (revokeDirty || scenario === "grant-on-replay") {
        writeFileSync(join(cwd, "keep.txt"), "tracked edits");
        writeFileSync(draft, "untracked edits");
      } else if (scenario !== "stale" && !revokeDuringCapture) writeFileSync(drift, "original mismatch");
      const result = await initial.submit(input);
      assert.ok(!result.ok);
      if (scenario === "image-changed") assert.match(result.detail, /image changed after it was staged/i);
      else if (revokeDuringCapture || revokeBeforeReservation || revokeDirty) assert.match(result.detail, /Settings → Trust/);
      else assert.equal(result.reason, scenario === "stale" ? "stale_capture" : "mismatch");
      throw new Error("crash before Ensemble records the refusal");
    },
  };
  try {
    await assert.rejects(decide(engine, runId, artifact.id), interruptFirst ? /crash after reserving round one/ : /crash before Ensemble/);
  } finally {
    if (crash) crash.mock.restore();
    await workflows.stop();
  }
  const interrupted = store.getRun(runId)!;
  assert.equal(interrupted.status, "finalizing");
  assert.equal(interrupted.workflowHandoff?.state, "binding");
  assert.equal(interrupted.workflowHandoff.restoreRetryRequired, undefined);
  const bindingId = interrupted.workflowHandoff.bindingId!;
  if (scenario === "session-before-reservation") writeFileSync(draft, "new work while disconnected");
  if (revokeBeforeReservation || revokeDuringCapture) writeFileSync(draft, "draft after revocation");
  if (revokeBeforeReservation || revokeDuringCapture || revokeDirty) setWorkflowPolicy({ repoAllowlist: [cwd] });

  // An idle winner with a pane would be eligible for a reset after a fresh mismatch.
  const winner = registry.getSession(sessionId)!;
  winner.state = "idle";
  winner.terminals = [mkMuxHandle()];
  const restart = () => {
    const readContextRaw = t.mock.fn(readWorkflowContextRaw);
    const manager = new WorkflowManager(registry, reviews, {
      readContextRaw,
      compactContext: async raw => fallbackWorkflowContext(raw, null),
    });
    const production = createFinalizeDeps({ registry, tasks: new TaskManager(registry), workflows: testRouterForManager(manager, registry) });
    finalize.workflow = production.workflow!;
    const submit = t.mock.method(finalize.workflow, "submit");
    const restore = t.mock.method(production, "restoreWinner");
    finalize.restoreWinner = production.restoreWinner;
    return { manager, readContextRaw, submit, restore, engine: harness(finalize, snapshotSha, gateway).engine };
  };
  const first = restart();
  let active = first.manager;
  t.after(() => active.stop());
  const restartDaemon = async () => {
    await active.stop();
    const next = restart();
    active = next.manager;
    active.start();
    return next;
  };
  return { ...first, restartDaemon, cwd, draft, drift, snapshotSha, store, gateway, finalize,
    runId, reviews, bindingId, registry, sessionId, winnerTask, interruptFirst, revokeDuringCapture };
}

async function interruptedCaptureFixture(t: TestContext, scenario: string, deliveryMode: "live" | "preview" = "live") {
  const first = await lostResponseFixture(t, scenario, deliveryMode);
  const { cwd, draft, store, finalize, runId, reviews, bindingId, interruptFirst, revokeDuringCapture } = first;
  const blocked = reviews.activeRunForBinding(bindingId)!;
  const reserved = reviews.latestSubmission(blocked.id)!;
  if (interruptFirst) {
    assert.equal(blocked.currentPhase, "capturing");
    assert.equal(reserved.status, "capturing");
    assert.equal(reserved.round, 1);
    assert.equal(gitIn(cwd, "status", "--porcelain"), "");
    writeFileSync(draft, "new work during downtime");
  } else {
    assert.equal(blocked.currentPhase, revokeDuringCapture ? "capture_error" : scenario === "stale" ? "stale_capture" : "external_artifact_mismatch");
    assert.equal(reserved.status, "failed");
    if (scenario === "mismatch-edited") writeFileSync(draft, "winner's unsaved work");
  }
  if (interruptFirst || revokeDuringCapture) {
    first.manager.start();
    assert.equal(reviews.getRun(blocked.id)?.currentPhase, interruptFirst ? "capture_interrupted" : "capture_error");
  }
  const recovery = first.engine;
  await recovery.recover(runId);
  const parked = store.getRun(runId)!;
  const assertCompleted = () => {
    const completed = store.getRun(runId)!;
    assert.equal(completed.status, "completed");
    assert.equal(completed.workflowHandoff?.state, "submitted");
    assert.equal(completed.workflowHandoff.restoreRetryRequired, false);
    assert.equal(completed.workflowHandoff.bindingId, bindingId);
    assert.equal(completed.workflowHandoff.runId, blocked.id);
    assert.equal(completed.workflowHandoff.submissionId, reserved.id);
    assert.equal(reviews.listSubmissions(blocked.id).length, 1);
    assert.equal(finalize.restored.length, 1);
    assert.equal(finalize.continuations.length, 0);
  };
  return { ...first, assertCompleted, parked, blocked, reserved };
}

async function loseDeniedMismatchReplay(h: Awaited<ReturnType<typeof lostResponseFixture>>) {
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const mismatch = h.reviews.activeRunForBinding(h.bindingId)!;
  assert.equal(mismatch.currentPhase, "external_artifact_mismatch");
  const original = h.reviews.latestSubmission(mismatch.id)!;
  setWorkflowPolicy({ repoAllowlist: [] });
  // Workflow saved the mismatch but Ensemble never received it. Lose the denial too.
  h.finalize.workflow!.submit = async input => {
    const denied = await h.submit(input);
    assert.ok(!denied.ok && denied.reason === "unavailable");
    assert.match(denied.detail, /Settings → Trust/);
    throw new Error("crash before Ensemble receives replay denial");
  };
  await assert.rejects(h.engine.recover(h.runId), /crash before Ensemble receives replay denial/);
  assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.restoreRetryRequired, undefined);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.deepEqual(h.reviews.latestSubmission(mismatch.id), original);
  assert.equal(h.reviews.getRun(mismatch.id)?.currentPhase, "capture_error");
  setWorkflowPolicy({ repoAllowlist: [h.cwd] });
  return h.restartDaemon();
}

for (const [scenario, when] of [
  ["grant-before-reservation", "before reservation"],
  ["grant-dirty", "during dirty capture"],
  ["grant-on-replay", "on replay of a saved mismatch"],
] as const) {
  test(`a lost Live refusal ${when} protects local files across restored trust, restart and wake`, async t => {
    const h = await lostResponseFixture(t, scenario);
    const dirty = scenario !== "grant-before-reservation";
    h.manager.start();
    const recovery = scenario === "grant-on-replay" ? await loseDeniedMismatchReplay(h) : h;
    const blocked = h.reviews.activeRunForBinding(h.bindingId);
    const reserved = blocked && h.reviews.latestSubmission(blocked.id);
    if (dirty) {
      assert.equal(blocked?.currentPhase, "capture_error");
      assert.equal(reserved?.status, "failed");
    } else assert.equal(h.reviews.bindingHasRun(h.bindingId), false);
    const assertProtected = () => {
      assert.equal(recovery.restore.mock.callCount(), 0);
      assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), h.snapshotSha);
      assert.equal(readFileSync(h.draft, "utf8"), dirty ? "untracked edits" : "draft after revocation");
      if (dirty) assert.equal(readFileSync(join(h.cwd, "keep.txt"), "utf8"), "tracked edits");
      assert.deepEqual(h.reviews.activeRunForBinding(h.bindingId), blocked);
      if (blocked) assert.deepEqual(h.reviews.latestSubmission(blocked.id), reserved);
      else assert.equal(h.reviews.bindingHasRun(h.bindingId), false);
      const run = h.store.getRun(h.runId)!;
      assert.equal(run.status, "finalizing");
      assert.equal(run.workflowHandoff?.restoreRetryRequired, true);
      assert.match(run.workflowHandoff.error!, /retry finalization.*skip workflow handoff.*Settings → Trust/i);
    };
    await recovery.engine.recover(h.runId);
    assertProtected();
    await recovery.engine.wake(h.runId);
    assertProtected();
    assert.equal(recovery.submit.mock.callCount(), 1);
    if (dirty) {
      await recovery.engine.resolveFinalization(h.runId, true);
      assert.equal(h.reviews.getRun(blocked!.id)?.status, "cancelled");
      assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.state, "skipped");
      assert.equal(recovery.restore.mock.callCount(), 0);
      assert.equal(readFileSync(h.draft, "utf8"), "untracked edits");
      assert.equal(readFileSync(join(h.cwd, "keep.txt"), "utf8"), "tracked edits");
    } else {
      renameSync(h.draft, join(home, "saved-before-reservation.txt"));
      await recovery.engine.resolveFinalization(h.runId, false);
      const handoff = h.store.getRun(h.runId)!.workflowHandoff!;
      assert.equal(handoff.state, "submitted");
      assert.equal(handoff.bindingId, h.bindingId);
      assert.equal(h.reviews.externalClaimRefusal(h.bindingId), null);
      assert.deepEqual(h.reviews.listSubmissions(handoff.runId!).map(s => s.id), [handoff.submissionId]);
    }
    assert.equal(h.store.getRun(h.runId)?.status, "completed");
  });
}

async function checkInterruptedCapture(t: TestContext, scenario: "stale" | "mismatch-edited" | "mismatch-unchanged") {
  const { engine: recovery, submit, restore, assertCompleted, cwd, draft, drift, snapshotSha, store, gateway, finalize,
    runId, parked, reviews, bindingId, blocked, reserved } = await interruptedCaptureFixture(t, scenario);
  const assertParked = () => {
    if (scenario !== "mismatch-unchanged") assert.equal(readFileSync(draft, "utf8"), "winner's unsaved work");
    if (scenario === "mismatch-edited") assert.equal(readFileSync(drift, "utf8"), "original mismatch");
    assert.equal(gitIn(cwd, "rev-parse", "HEAD"), snapshotSha);
    if (scenario === "mismatch-unchanged") assert.equal(gitIn(cwd, "status", "--porcelain"), "");
    assert.equal(restore.mock.callCount(), scenario === "stale" ? 0 : 1);
    assert.equal(submit.mock.callCount(), 1, "only the first recovery reads the durable refusal");
    assert.equal(store.getRun(runId)?.status, "finalizing");
    assert.deepEqual(store.getRun(runId)?.workflowHandoff, parked.workflowHandoff);
    assert.deepEqual(reviews.activeRunForBinding(bindingId), blocked, "the original capture checkpoint must survive replay");
    assert.deepEqual(reviews.latestSubmission(blocked.id), reserved);
  };
  assertParked();
  assert.equal(parked.workflowHandoff?.state, scenario === "mismatch-unchanged" ? "binding" : "failed");
  if (scenario === "stale") assert.match(parked.workflowHandoff.error!, /changed input/);
  if (scenario === "mismatch-edited") assert.match(parked.workflowHandoff.error!, /checkout changed.*retry.*skip/i);
  if (scenario === "mismatch-unchanged") assert.match(parked.workflowHandoff.error!, /snapshot was restored/);
  await recovery.wake(runId);
  assertParked();
  const restarted = harness(finalize, snapshotSha, gateway).engine;
  await restarted.recover(runId);
  assertParked();
  assert.equal(parked.workflowHandoff.restoreRetryRequired, true);
  assert.match(parked.workflowHandoff.error!, /retry finalization/i);
  if (scenario === "stale") assert.match(parked.workflowHandoff.error!, /save.*retry finalization.*skip workflow handoff/i);

  if (scenario !== "mismatch-unchanged") renameSync(draft, join(home, `saved-${scenario}.txt`));
  if (scenario === "mismatch-edited") renameSync(drift, join(home, "saved-original.txt"));
  await restarted.resolveFinalization(runId, false);
  assert.equal(submit.mock.callCount(), 2);
  assertCompleted();
}

test("a lost Live image capture failure protects a new draft across restart and wake until explicit retry of the same submission", async t => {
  const h = await lostResponseFixture(t, "image-changed");
  const blocked = h.reviews.activeRunForBinding(h.bindingId)!;
  const reserved = h.reviews.latestSubmission(blocked.id)!;
  assert.equal(blocked.currentPhase, "image_evidence_capture");
  assert.equal(reserved.status, "failed");
  assert.equal(reserved.round, 1);
  const resume = t.mock.method(h.reviews, "resumeCapture");
  writeFileSync(h.draft, "new work after image failure");
  const assertProtected = () => {
    assert.equal(resume.mock.callCount(), 0);
    assert.equal(h.readContextRaw.mock.callCount(), 0);
    assert.equal(h.restore.mock.callCount(), 0);
    assert.equal(readFileSync(h.draft, "utf8"), "new work after image failure");
    assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), h.snapshotSha);
    assert.deepEqual(h.reviews.latestSubmission(blocked.id), reserved);
    const run = h.store.getRun(h.runId)!;
    assert.equal(run.status, "finalizing");
    assert.equal(run.workflowHandoff?.restoreRetryRequired, true);
    assert.match(run.workflowHandoff.error!, /retry finalization.*skip workflow handoff.*image changed/i);
  };
  h.manager.start();
  await h.engine.recover(h.runId);
  assertProtected();
  await h.engine.wake(h.runId);
  assertProtected();
  renameSync(h.draft, join(home, "saved-after-image-failure.txt"));
  writeFileSync(join(h.cwd, "winner.png"), PNG_IMAGE);
  await h.engine.resolveFinalization(h.runId, false);
  assert.equal(resume.mock.callCount(), 1);
  assert.ok(h.readContextRaw.mock.callCount() > 0);
  assert.equal(h.restore.mock.callCount(), 0);
  const completed = h.store.getRun(h.runId)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.workflowHandoff?.restoreRetryRequired, false);
  assert.equal(completed.workflowHandoff?.bindingId, h.bindingId);
  assert.equal(completed.workflowHandoff.runId, blocked.id);
  assert.equal(completed.workflowHandoff.submissionId, reserved.id);
  assert.deepEqual(h.reviews.listSubmissions(blocked.id).map(s => s.id), [reserved.id]);
  assert.equal(h.reviews.listSubmissionImages(reserved.id).length, 1);
});

test("an interrupted first Live capture protects a draft across restart and wake until explicit retry of the same reservation", async t => {
  const h = await interruptedCaptureFixture(t, "initial-interrupted");
  const assertProtected = () => {
    assert.equal(readFileSync(h.draft, "utf8"), "new work during downtime");
    assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), h.snapshotSha);
    assert.equal(h.restore.mock.callCount(), 0);
    assert.equal(h.submit.mock.callCount(), 1, "only recovery reads the interruption");
    const run = h.store.getRun(h.runId)!;
    assert.equal(run.status, "finalizing");
    assert.equal(run.workflowHandoff?.state, "failed");
    assert.equal(run.workflowHandoff.restoreRetryRequired, true);
    assert.match(run.workflowHandoff.error!, /retry finalization.*skip workflow handoff.*interrupted/i);
    assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capture_interrupted");
    assert.equal(h.reviews.latestSubmission(h.blocked.id)?.id, h.reserved.id);
  };
  assertProtected();
  await h.engine.wake(h.runId);
  assertProtected();
  const next = await h.restartDaemon();
  await next.engine.recover(h.runId);
  assertProtected();
  assert.equal(next.submit.mock.callCount(), 0);
  assert.equal(next.restore.mock.callCount(), 0);
  renameSync(h.draft, join(home, "saved-after-first-interruption.txt"));
  await next.engine.resolveFinalization(h.runId, false);
  assert.equal(next.submit.mock.callCount(), 1);
  h.assertCompleted();
});

test("Live Skip preserves edits, waits for the pinned HEAD and continues once without a reset", async t => {
  const h = await interruptedCaptureFixture(t, "initial-skip");
  assert.equal(h.parked.workflowHandoff?.restoreRetryRequired, true);
  h.finalize.worktreeHead = async () => ({
    headSha: gitIn(h.cwd, "rev-parse", "HEAD"),
    clean: gitIn(h.cwd, "status", "--porcelain") === "",
  });
  gitIn(h.cwd, "commit", "--allow-empty", "-qm", "new head");
  writeFileSync(join(h.cwd, "keep.txt"), "tracked edits");
  const moved = gitIn(h.cwd, "rev-parse", "HEAD");
  await h.engine.resolveFinalization(h.runId, true);
  await h.engine.recover(h.runId);
  assert.equal(h.store.getRun(h.runId)?.status, "finalizing");
  assert.equal(h.finalize.continuations.length, 0);
  assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), moved);
  assert.equal(h.restore.mock.callCount(), 0);
  gitIn(h.cwd, "switch", "--detach", h.snapshotSha);
  await h.engine.resolveFinalization(h.runId, false);
  assert.equal(readFileSync(h.draft, "utf8"), "new work during downtime");
  assert.equal(readFileSync(join(h.cwd, "keep.txt"), "utf8"), "tracked edits");
  const completed = h.store.getRun(h.runId)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.workflowHandoff?.state, "skipped");
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "archived");
  assert.equal(h.reviews.getRun(h.blocked.id)?.status, "cancelled");
  assert.equal(h.submit.mock.callCount(), 1);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 1);
});

test("cancelling a failed first Live capture blocks manual Start and Foreman until Skip continues once", async t => {
  const { QueueManager } = await import("../src/server/queue.ts");
  const { drainCompletionClaim } = await import("../src/server/foreman/workflow-claim.ts");
  const h = await interruptedCaptureFixture(t, "cancel-before-skip");
  assert.equal(h.parked.workflowHandoff?.restoreRetryRequired, true);
  assert.equal(h.reserved.status, "failed");
  const cancelled = h.manager.cancel(h.blocked.id, "operator-cancel");
  assert.ok(cancelled.ok && cancelled.value.status === "cancelled");
  assert.equal(h.reviews.activeRunForBinding(h.bindingId), null);
  assert.equal(h.manager.skipExternalHandoff(h.bindingId, "unrelated").ok, false);
  const binding = h.reviews.getBinding(h.bindingId)!;
  assert.equal(binding.state, "active");
  assert.equal(binding.triggerMode, "foreman_complete");
  const manual = await h.manager.submit(h.bindingId, { requestId: "manual-after-cancel" });
  assert.ok(!manual.ok && manual.reason === "conflict");
  assert.match(manual.message, /pending workflow handoff/i);
  const next = await h.restartDaemon();
  await next.engine.recover(h.runId);
  h.registry.getSession(h.sessionId)!.hooksSeen = true;
  const queues = new QueueManager(h.registry);
  const item = queues.add(h.sessionId, "winner ready");
  assert.ok(item);
  assert.ok(queues.setState(item.id, { state: "verified" }).ok);
  const claim = drainCompletionClaim(queues.getByKey(binding.noteKey)!, h.snapshotSha, 100);
  await assert.rejects(next.manager.claimCompletion(h.sessionId, claim), /pending workflow handoff/i);
  assert.deepEqual(h.reviews.listRuns().filter(r => r.bindingId === h.bindingId).map(r => r.id), [h.blocked.id]);
  assert.equal(h.reviews.activeRunForBinding(h.bindingId), null);
  assert.equal(next.readContextRaw.mock.callCount(), 0);
  assert.equal(h.store.getRun(h.runId)?.status, "finalizing");
  assert.equal(h.finalize.continuations.length, 0);
  const skipped = await next.engine.resolveFinalization(h.runId, true);
  assert.ok(skipped.ok, skipped.detail);
  await next.engine.wake(h.runId);
  const completed = h.store.getRun(h.runId)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.workflowHandoff?.state, "skipped");
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "archived");
  assert.equal(h.reviews.getRun(h.blocked.id)?.status, "cancelled");
  assert.deepEqual(h.reviews.latestSubmission(h.blocked.id), h.reserved);
  assert.equal(next.submit.mock.callCount(), 0);
  assert.equal(next.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 1);
});

test("cancelling an interrupted Live capture after submission_captured but before activation keeps Skip available", async t => {
  const h = await interruptedCaptureFixture(t, "cancel-before-activation");
  const activate = t.mock.method(h.manager.engine, "activateSubmission", () => {});
  const submit = h.finalize.workflow!.submit;
  h.finalize.workflow!.submit = async input => {
    await submit(input);
    throw new Error("crash at activation");
  };
  await assert.rejects(h.engine.resolveFinalization(h.runId, false), /crash at activation/);
  assert.equal(activate.mock.callCount(), 1);
  assert.ok(h.reviews.listEvents(h.blocked.id).some(event => event.kind === "submission_captured"));
  assert.ok(!h.reviews.listEvents(h.blocked.id).some(event => event.kind === "external_submission_activated"));
  assert.equal(h.reviews.listAttempts(h.reserved.id).length, 0);
  const next = await h.restartDaemon();
  assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capture_interrupted");
  assert.ok(next.manager.cancel(h.blocked.id, "cancel-interrupted").ok);
  const sourceKey = h.parked.workflowHandoff!.sourceKey!;
  assert.equal(next.manager.acceptedExternalReceipt(h.bindingId, sourceKey, h.snapshotSha), null);
  await next.engine.recover(h.runId);
  await next.engine.wake(h.runId);
  const pending = h.store.getRun(h.runId)!;
  assert.equal(pending.status, "finalizing");
  assert.equal(pending.workflowHandoff?.submissionId, null);
  assert.equal(next.submit.mock.callCount(), 0);
  assert.equal(next.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 0);
  assert.ok((await next.engine.resolveFinalization(h.runId, true)).ok);
  await next.engine.wake(h.runId);
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "archived");
  assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.state, "skipped");
  assert.equal(h.store.getRun(h.runId)?.status, "completed");
  assert.equal(h.finalize.continuations.length, 1);
});

test("a cancelled Live reservation with a lost mismatch response stays unaccepted until skip", async t => {
  const h = await lostResponseFixture(t, "cancel-lost-mismatch");
  const run = h.reviews.activeRunForBinding(h.bindingId)!;
  assert.equal(run.currentPhase, "external_artifact_mismatch");
  assert.ok(h.manager.cancel(run.id, "cancel-lost-mismatch").ok);
  await h.engine.recover(h.runId);
  const pending = h.store.getRun(h.runId)!;
  assert.equal(pending.status, "finalizing");
  assert.equal(pending.workflowHandoff?.submissionId, null);
  assert.match(pending.workflowHandoff.error!, /cancelled.*skip workflow handoff/i);
  assert.equal(h.finalize.continuations.length, 0);
  assert.ok((await h.engine.resolveFinalization(h.runId, true)).ok);
  assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.state, "skipped");
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(readFileSync(h.drift, "utf8"), "original mismatch");
  assert.equal(h.finalize.continuations.length, 1);
});

test("restoring trust after first Live capture revocation preserves new work until explicit retry", async t => {
  const h = await interruptedCaptureFixture(t, "grant-revoked");
  const assertProtected = () => {
    assert.equal(readFileSync(h.draft, "utf8"), "draft after revocation");
    assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), h.snapshotSha);
    assert.equal(h.restore.mock.callCount(), 0);
    assert.equal(h.submit.mock.callCount(), 1);
    assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.restoreRetryRequired, true);
    assert.match(h.store.getRun(h.runId)!.workflowHandoff!.error!, /retry finalization.*skip workflow handoff.*Settings → Trust/i);
    assert.deepEqual(h.reviews.latestSubmission(h.blocked.id), h.reserved);
    assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capture_error");
  };
  assertProtected();
  await h.engine.wake(h.runId);
  assertProtected();
  const next = await h.restartDaemon();
  await next.engine.recover(h.runId);
  assertProtected();
  assert.equal(next.submit.mock.callCount(), 0);
  assert.equal(next.restore.mock.callCount(), 0);
  renameSync(h.draft, join(home, "saved-after-revocation.txt"));
  await next.engine.resolveFinalization(h.runId, false);
  h.assertCompleted();
});

test("a lost Live transfer refusal holds capture across restart and wake until explicit retry", async t => {
  const h = await lostResponseFixture(t, "transfer-before-reservation");
  writeFileSync(h.draft, "work during transfer");
  h.manager.start();
  await h.engine.recover(h.runId);
  await h.engine.wake(h.runId);
  assert.match(h.store.getRun(h.runId)!.workflowHandoff!.error!, /transfer in Sitrep/);
  assert.equal(h.reviews.bindingHasRun(h.bindingId), false);
  assert.equal(h.readContextRaw.mock.callCount(), 0);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(readFileSync(h.draft, "utf8"), "work during transfer");
  renameSync(h.draft, join(home, "saved-after-transfer.txt"));
  await h.engine.resolveFinalization(h.runId, false);
  const handoff = h.store.getRun(h.runId)!.workflowHandoff!;
  assert.equal(handoff.state, "submitted");
  assert.equal(handoff.bindingId, h.bindingId);
  assert.deepEqual(h.reviews.listSubmissions(handoff.runId!).map(s => s.id), [handoff.submissionId]);
});

test("a detached Live reservation resumes on the original conversation only by explicit retry", async t => {
  const h = await interruptedCaptureFixture(t, "reserved-reconnect");
  h.registry.emit("event", { type: "session_remove", id: h.sessionId });
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "orphaned");
  const winner = h.registry.getSession(h.sessionId)!;
  const original = winner.agentSessionId;
  winner.agentSessionId = "different-conversation";
  assert.equal(h.manager.reattach(h.bindingId, h.sessionId).ok, false);
  await h.engine.resolveFinalization(h.runId, false);
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "orphaned");
  const reconnected = "reconnected-winner";
  h.registry.applyDiscovery([discovered({
    syntheticId: reconnected, agentSessionId: original, cwd: h.cwd, gitRoot: h.cwd, repoRoot: h.cwd,
  })]);
  h.registry.upsertGoal(reconnected, { prompt: "Keep the winner", text: "Keep the winner", source: "heuristic" });
  // The same conversation exists again, but the winner task has not yet followed it.
  await h.engine.resolveFinalization(h.runId, false);
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "orphaned");
  h.gateway.running(h.winnerTask, h.gateway.worktreePath(h.winnerTask)!, reconnected);
  const binding = h.reviews.getBinding(h.bindingId)!;
  assert.equal(h.reviews.reattachBinding(h.bindingId, { ...binding, sessionId: reconnected },
    Date.now(), "resume_handoff"), null, "the original note alone is insufficient");
  h.registry.upsertTask(mkTask({ id: h.winnerTask, status: "running", sessionId: reconnected, worktreePath: h.cwd }));
  await h.engine.wake(h.runId);
  assert.equal(h.readContextRaw.mock.callCount(), 0);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(readFileSync(h.draft, "utf8"), "new work during downtime");
  renameSync(h.draft, join(home, "saved-before-retry.txt"));
  await h.engine.resolveFinalization(h.runId, false);
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "active");
  assert.equal(h.reviews.getBinding(h.bindingId)?.sessionId, reconnected);
  h.assertCompleted();
});

test("a lost Live session refusal before reservation protects a draft across reconnect, restart and wake", async t => {
  const h = await lostResponseFixture(t, "session-before-reservation");
  h.manager.start();
  await h.engine.recover(h.runId);
  await h.engine.wake(h.runId);
  assert.equal(h.readContextRaw.mock.callCount(), 0);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(h.reviews.bindingHasRun(h.bindingId), false);
  assert.equal(readFileSync(h.draft, "utf8"), "new work while disconnected");
  const parked = h.store.getRun(h.runId)!;
  assert.equal(parked.status, "finalizing");
  assert.equal(parked.workflowHandoff?.restoreRetryRequired, true);
  assert.match(parked.workflowHandoff.error!, /retry finalization.*skip workflow handoff.*reconnect the winning session/i);
  h.registry.emit("event", { type: "session_remove", id: h.sessionId });
  assert.equal(h.reviews.getBinding(h.bindingId)?.state, "orphaned");
  renameSync(h.draft, join(home, "saved-after-reconnect.txt"));
  await h.engine.resolveFinalization(h.runId, false);
  const handoff = h.store.getRun(h.runId)!.workflowHandoff!;
  assert.equal(handoff.state, "submitted");
  assert.equal(handoff.bindingId, h.bindingId);
  assert.deepEqual(h.reviews.listSubmissions(handoff.runId!).map(s => s.id), [handoff.submissionId]);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 0);
});

test("Live replay during first capture stays pending when the original capture fails", async t => {
  const h = await lostResponseFixture(t, "pending-replay");
  const entered = deferred();
  const release = deferred();
  h.readContextRaw.mock.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    throw new Error("first capture failed");
  });
  const first = h.finalize.workflow!.submit({
    bindingId: h.bindingId, winnerSessionId: h.sessionId, sourceId: h.runId, resultId: winnerArtifact(h.store, h.runId).id, expectedHeadSha: h.snapshotSha,
  });
  await Promise.race([entered.promise, first]);
  assert.equal(h.readContextRaw.mock.callCount(), 1);
  const run = h.reviews.activeRunForBinding(h.bindingId)!;
  const reserved = h.reviews.latestSubmission(run.id)!;
  try {
    assert.equal(reserved.status, "capturing");
    await h.engine.recover(h.runId);
    assert.equal(h.submit.mock.callCount(), 2);
    const pending = h.store.getRun(h.runId)!;
    assert.equal(pending.status, "finalizing");
    assert.equal(pending.workflowHandoff?.submissionId, null);
    assert.match(pending.workflowHandoff!.error!, /capture.*in progress/i);
  } finally {
    release.resolve();
  }
  const failed = await first;
  assert.ok(!failed.ok && failed.reason === "stale_capture");
  await h.engine.wake(h.runId);
  const blocked = h.store.getRun(h.runId)!;
  assert.equal(blocked.status, "finalizing");
  assert.equal(blocked.workflowHandoff?.state, "failed");
  assert.equal(blocked.workflowHandoff?.submissionId, null);
  assert.equal(blocked.workflowHandoff?.restoreRetryRequired, true);
  assert.equal(h.reviews.getRun(run.id)?.currentPhase, "capture_error");
  assert.deepEqual(h.reviews.listSubmissions(run.id).map(s => s.id), [reserved.id]);
  assert.equal(h.readContextRaw.mock.callCount(), 1);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 0);
});

test("an archived accepted Live handoff refuses Skip and reconciles the lost receipt without a continuation", async t => {
  const h = await lostResponseFixture(t, "archived-accepted");
  const accepted = await h.finalize.workflow!.submit({
    bindingId: h.bindingId, winnerSessionId: h.sessionId, sourceId: h.runId, resultId: winnerArtifact(h.store, h.runId).id, expectedHeadSha: h.snapshotSha,
  });
  assert.ok(accepted.ok);
  assert.ok(h.manager.archiveBinding(h.bindingId).ok);
  const skipped = await h.engine.resolveFinalization(h.runId, true);
  assert.equal(skipped.ok, false);
  assert.match(skipped.detail!, /retry finalization/i);
  assert.equal(h.store.getRun(h.runId)?.status, "finalizing");
  assert.equal(h.finalize.continuations.length, 0);
  await h.engine.resolveFinalization(h.runId, false);
  const completed = h.store.getRun(h.runId)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.workflowHandoff?.state, "submitted");
  assert.equal(completed.workflowHandoff?.runId, accepted.runId);
  assert.equal(completed.workflowHandoff?.submissionId, accepted.submissionId);
  assert.equal(h.submit.mock.callCount(), 1);
  assert.equal(h.restore.mock.callCount(), 0);
  assert.equal(h.finalize.continuations.length, 0);
});

test("a lost accepted Live retry receipt links the original run on restart without recapture or reset", async t => {
  const h = await interruptedCaptureFixture(t, "accepted-retry");
  const submit = h.finalize.workflow!.submit;
  h.finalize.workflow!.submit = async input => {
    const result = await submit(input);
    assert.deepEqual(result, { ok: true, runId: h.blocked.id, submissionId: h.reserved.id });
    throw new Error("crash after Workflow accepted the retry");
  };
  await assert.rejects(h.engine.resolveFinalization(h.runId, false), /crash after Workflow accepted/);
  const held = h.store.getRun(h.runId)!.workflowHandoff!;
  assert.equal(held.restoreRetryRequired, true);
  assert.equal(held.runId, null);
  assert.equal(held.submissionId, null);
  const accepted = h.reviews.latestSubmission(h.blocked.id)!;
  assert.equal(accepted.id, h.reserved.id);
  assert.equal(h.reviews.listEvents(h.blocked.id).filter(event => event.kind === "external_submission_activated").length, 1);
  writeFileSync(h.draft, "work after acceptance");
  const next = await h.restartDaemon();
  await next.engine.recover(h.runId);
  h.assertCompleted();
  await next.engine.wake(h.runId);
  assert.equal(next.submit.mock.callCount(), 0);
  assert.equal(next.restore.mock.callCount(), 0);
  assert.deepEqual(h.reviews.latestSubmission(h.blocked.id), accepted);
  assert.equal(readFileSync(h.draft, "utf8"), "work after acceptance");
});

test("an interrupted Live retry protects a newer draft across restart and wake until a fresh explicit retry", async t => {
  const h = await interruptedCaptureFixture(t, "retry-interrupted");
  assert.equal(h.parked.workflowHandoff?.restoreRetryRequired, true);
  const resume = h.reviews.resumeCapture.bind(h.reviews);
  const crash = t.mock.method(h.reviews, "resumeCapture", (...args: Parameters<typeof resume>) => {
    const resumed = resume(...args);
    assert.equal(resumed?.submission.id, h.reserved.id);
    throw new Error("crash after resuming capture");
  });
  await assert.rejects(h.engine.resolveFinalization(h.runId, false), /crash after resuming capture/);
  crash.mock.restore();
  assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capturing");
  writeFileSync(h.draft, "new work after retry");
  const next = await h.restartDaemon();
  assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capture_interrupted");
  const assertProtected = () => {
    assert.equal(readFileSync(h.draft, "utf8"), "new work after retry");
    assert.equal(gitIn(h.cwd, "rev-parse", "HEAD"), h.snapshotSha);
    assert.equal(next.restore.mock.callCount(), 0);
    assert.equal(next.submit.mock.callCount(), 0);
    assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.restoreRetryRequired, true);
    assert.equal(h.reviews.latestSubmission(h.blocked.id)?.id, h.reserved.id);
    assert.equal(h.reviews.getRun(h.blocked.id)?.currentPhase, "capture_interrupted");
  };
  await next.engine.recover(h.runId);
  assertProtected();
  await next.engine.wake(h.runId);
  assertProtected();
  renameSync(h.draft, join(home, "saved-after-retry.txt"));
  await next.engine.resolveFinalization(h.runId, false);
  assert.equal(next.submit.mock.callCount(), 1);
  h.assertCompleted();
});

test("Preview Manual background recovery checks the original mismatch before restoring a winner", async t => {
  const h = await lostResponseFixture(t, "preview-mismatch-replay", "preview");
  const mismatch = h.reviews.activeRunForBinding(h.bindingId)!;
  assert.equal(mismatch.currentPhase, "external_artifact_mismatch");
  writeFileSync(h.draft, "work since the mismatch");
  await h.engine.recover(h.runId);
  await h.engine.wake(h.runId);
  assert.equal(h.readContextRaw.mock.callCount(), 0);
  assert.deepEqual(h.reviews.activeRunForBinding(h.bindingId), mismatch);
  assert.equal(readFileSync(h.draft, "utf8"), "work since the mismatch");
  assert.equal(readFileSync(h.drift, "utf8"), "original mismatch");
  assert.match(h.store.getRun(h.runId)!.workflowHandoff!.error!, /checkout changed.*retry.*skip/i);
});

test("a verified Preview Manual restore resumes the same reservation automatically on wake", async t => {
  const h = await interruptedCaptureFixture(t, "preview-restored", "preview");
  assert.equal(h.restore.mock.callCount(), 1);
  assert.equal(gitIn(h.cwd, "status", "--porcelain"), "");
  await h.engine.wake(h.runId);
  h.assertCompleted();
  assert.equal(h.restore.mock.callCount(), 1);
  assert.equal(h.submit.mock.callCount(), 2);
});

test("Preview automatic resubmission preserves edits made after restoration", async t => {
  const h = await interruptedCaptureFixture(t, "preview-edited", "preview");
  assert.equal(h.restore.mock.callCount(), 1);
  writeFileSync(h.draft, "new work after restore");
  const next = await h.restartDaemon();
  await next.engine.recover(h.runId);
  await next.engine.wake(h.runId);
  assert.equal(readFileSync(h.draft, "utf8"), "new work after restore");
  assert.equal(next.restore.mock.callCount(), 0);
  assert.equal(h.store.getRun(h.runId)?.workflowHandoff?.restoreRetryRequired, true);
  assert.equal(h.reviews.latestSubmission(h.blocked.id)?.id, h.reserved.id);
  renameSync(h.draft, join(home, "saved-after-restore.txt"));
  await next.engine.resolveFinalization(h.runId, false);
  h.assertCompleted();
});

test("explicit skip releases a stale Live capture without recapturing the winner", async () => {
  const finalize = new FakeFinalize();
  const workflow = new FakeWorkflow();
  workflow.submitResult = { ok: false, reason: "stale_capture", detail: "changed input ".repeat(400) };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, { ...PINNED, deliveryMode: "live" });
  await decide(engine, runId, winnerArtifact(store, runId).id);
  const held = store.getRun(runId)!.workflowHandoff!;
  assert.equal(held.restoreRetryRequired, true);
  assert.match(held.error!, /Retry finalization.*Skip workflow handoff/);

  await engine.resolveFinalization(runId, true);
  const completed = store.getRun(runId)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.workflowHandoff?.state, "skipped");
  assert.equal(completed.workflowHandoff.restoreRetryRequired, false);
  assert.deepEqual(workflow.skipped, [held.bindingId]);
  assert.equal(workflow.submits.length, 1);
  assert.equal(finalize.continuations.length, 1);
});

test("a refused Live winner restore keeps the handoff blocked with an actionable retry", async () => {
  const finalize = new FakeFinalize();
  finalize.safeIdle = false; // The replacement only needs a restore if capture fails.
  finalize.restoreOk = false;
  const workflow = new FakeWorkflow();
  workflow.submitResult = { ok: false, reason: "mismatch", detail: "HEAD drifted" };
  finalize.workflow = workflow;
  const { store, gateway, engine } = harness(finalize);
  const runId = await driveToDecision(store, gateway, engine, {
    ...PINNED, triggerMode: "foreman_complete", deliveryMode: "live",
  });
  await decide(engine, runId, winnerArtifact(store, runId).id);
  const run = store.getRun(runId)!;
  assert.equal(run.status, "finalizing");
  assert.equal(run.workflowHandoff?.state, "failed");
  assert.match(run.workflowHandoff.error!, /Could not restore.*restore failed.*Retry finalization/);
  assert.equal(finalize.restored.length, 1);
  assert.equal(finalize.restored[0]!.retryBindingId, run.workflowHandoff.bindingId);
  assert.equal(finalize.restored[0]!.snapshotSha, run.workflowHandoff.expectedHeadSha);
  assert.equal(finalize.continuations.length, 0);
  assert.equal(workflow.submits.length, 1);
  assert.equal(run.workflowHandoff.bindingId, workflow.submits[0]!.bindingId);
  workflow.submitResult = { ok: true, runId: "wfrun-1", submissionId: "wfsub-1" };
  await engine.wake(runId);
  await engine.recover(runId);
  assert.equal(store.getRun(runId)?.status, "finalizing");
  assert.equal(workflow.submits.length, 1, "a background wake cannot replace the failed capture");
  await engine.resolveFinalization(runId, false);
  assert.equal(store.getRun(runId)?.status, "completed");
  assert.deepEqual(workflow.submits[1], workflow.submits[0]);
  assert.equal(finalize.restored.length, 1);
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
