import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { EnsembleWorkflowHandoff } from "../src/shared/ensemble.ts";
import { gitIn } from "./helpers/git-fixture.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// An ensemble compares several results, puts the winner's checkout back to the chosen commit and
// hands its session over to a V2 workflow. The ensemble, the router and both engines are real.

const home = tempDir("mission-workflow-v2-ensemble-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { EnsembleStore, clearEnsembleTables } = await import("../src/server/ensembles/store.ts");
const { EnsembleEngine } = await import("../src/server/ensembles/engine.ts");
const { createFinalizeDeps, resolveEnsembleWorkflowVersion } = await import("../src/server/ensembles/finalize-deps.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { FakeFinalize, FakeGateway, decidePlan, runInsert, stubAdapters } = await import("./ensemble-fixture.ts");

beforeEach(() => clearEnsembleTables(openDb()));
after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** An ensemble of three whose first member is the fixture's session, waiting for its decision. */
async function ensemble(f: V2Fixture, over: Partial<EnsembleWorkflowHandoff> = {}) {
  const { router, v1 } = await routed(f);
  const store = new EnsembleStore(openDb());
  const gateway = new FakeGateway();
  const finalize = new FakeFinalize();
  const real = createFinalizeDeps({ registry: f.registry, tasks: new TaskManager(f.registry), workflows: router }).workflow!;
  finalize.workflow = real;
  const start = () => new EnsembleEngine({
    store, tasks: gateway, publish: () => {}, adapters: stubAdapters(gitIn(f.repo, "rev-parse", "HEAD").trim()), finalize, now: Date.now, armTimer: () => () => {},
  });
  let engine = start();
  const resolved = resolveEnsembleWorkflowVersion(router, f.workflow.workflowId, 1, f.repo, ["claude"])!;
  const { supported, unsupportedReason, ...pinned } = resolved;
  const { run } = store.createRun(runInsert(decidePlan(3, 2), {
    workflowHandoff: {
      ...pinned, state: "pending", sourceKey: null, expectedHeadSha: null, bindingId: null, runId: null, submissionId: null, error: null, ...over,
    } as EnsembleWorkflowHandoff,
  }));
  await engine.launch(run.id);
  for (const { taskId } of Array.from(gateway.dispatched)) {
    const memberId = () => store.listAttempts(run.id).find((attempt) => attempt.taskId === taskId)!.memberId;
    const winner = store.listMembers(run.id).find((member) => member.id === memberId())!.ordinal === 1;
    gateway.running(taskId, winner ? f.repo : `/wt/${taskId}`, winner ? f.session().id : undefined);
    await engine.wake(run.id);
    await engine.submit({ runId: run.id, memberId: memberId(), claims: { summary: "It works now.", checks: [], testEvidence: null }, source: "mcp", requireWorktree: null });
  }
  const member = store.listMembers(run.id).find((item) => item.ordinal === 1)!;
  const attempts = new Set(store.listAttempts(run.id).filter((item) => item.memberId === member.id).map((item) => item.id));
  const artifact = store.listArtifacts(run.id).find((item) => item.status === "ready" && item.kind === "commit" && attempts.has(item.attemptId!))!;
  return {
    v1, router, finalize, real, supported, unsupportedReason,
    get engine() { return engine; },
    run: () => store.getRun(run.id)!,
    decide: () => engine.decide({
      runId: run.id, requestId: "req-1", expectedStatus: "awaiting_decision",
      selection: { kind: "selected", artifactId: artifact.id }, rationale: "This one.", actorId: null,
    }),
    restart: () => { engine = start(); },
  };
}

const work = (f: V2Fixture, text: string) => writeFileSync(join(f.repo, "app.txt"), text);
const rounds = (f: V2Fixture) => f.store.roundsOf(f.run().id);

test("the winner is handed over once, and its first round starts at once and names the ensemble", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const e = await ensemble(f);
  assert.deepEqual([e.supported, e.unsupportedReason], [true, null]);
  await e.decide();

  const run = e.run();
  assert.deepEqual([run.status, run.workflowHandoff!.state], ["completed", "submitted"]);
  assert.equal(run.workflowHandoff!.runId, f.run().id);
  assert.equal(run.workflowHandoff!.submissionId, rounds(f)[0]!.id);
  assert.equal(e.finalize.restored.length, 1, "the ensemble still puts the winner back to its commit");
  assert.equal(e.finalize.continuations.length, 0, "the workflow tells the session what to do, so the ensemble doesn't");
  assert.equal(f.store.allRuns().length, 1);
  assert.equal(rounds(f)[0]!.startedBy, run.workflowHandoff!.sourceKey);
  assert.match(rounds(f)[0]!.summary, new RegExp(`The ensemble "${run.title}"`));
  assert.match(rounds(f)[0]!.summary, /It works now\./);
  assert.ok(rounds(f)[0]!.summary.includes(run.intent));
  assert.equal(f.v2.run.details(f.run().id)!.rounds[0]!.startedBy, "mission_control");

  // From here on it is a run like any other: the session hears what is wrong and submits by itself.
  await f.settled();
  f.judges.fail("Ann");
  await f.settled();
  await f.pass();
  assert.match(f.typed.at(-1)!, /submit_work/);
  f.hook("UserPromptSubmit", f.typed.at(-1)!);
  f.hook("Stop");
  await f.submit();
  f.judges.pass("Ann");
  await f.settled();
  assert.deepEqual([f.run().result, rounds(f).map((round) => round.startedBy)[1]], ["passed", "session"]);
  await e.v1.stop();
});

test("a manual workflow that only shows its findings is handed the winner in the same way", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]], defaults: { triggerMode: "manual", deliveryMode: "preview" } });
  const e = await ensemble(f);
  applyFeatureFlagIntent({ kind: "flag", id: "workflows-v2", enabled: false });
  await e.decide();
  assert.deepEqual([e.run().status, f.run().state], ["completed", "judging"], "the preview being off doesn't stop what was started with it");
  await e.v1.stop();
});

for (const lost of ["before the binding's id was kept", "before the run's id was kept"] as const) {
  test(`a daemon that died ${lost} finds the same run`, async () => {
    const f = await createV2Fixture({ stages: [["Ann"]] });
    const e = await ensemble(f);
    // The workflow does what it is asked, and the ensemble dies before it can write that down.
    const dies = () => { throw new Error("the daemon died"); };
    e.finalize.workflow = lost.includes("binding")
      ? { ...e.real, ensureBinding: (input) => { e.real.ensureBinding(input); return dies(); } }
      : { ...e.real, submit: async (input) => { await e.real.submit(input); return dies(); } };
    await e.decide().catch(() => {});
    assert.equal(e.run().status, "finalizing");
    assert.equal(f.store.bindings.all("1").length, 1);

    await f.restart();
    e.finalize.workflow = { ...createFinalizeDeps({ registry: f.registry, tasks: new TaskManager(f.registry), workflows: (await routed(f)).router }).workflow! };
    e.restart();
    await e.engine.resolveFinalization(e.run().id, false);
    assert.deepEqual([e.run().status, e.run().workflowHandoff!.state], ["completed", "submitted"]);
    assert.equal(f.store.bindings.all("1").length, 1);
    assert.equal(f.store.allRuns().length, 1);
    assert.equal(rounds(f).length, 1);
    assert.equal(e.run().workflowHandoff!.runId, f.run().id);
    await e.v1.stop();
  });
}

test("a winner whose checkout has moved on is reviewed as it is, and nothing is put back a second time", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const e = await ensemble(f);
  const bind = e.real.ensureBinding;
  e.finalize.workflow = {
    ...e.real,
    ensureBinding: (input) => {
      work(f, "the session went on\n");
      return bind(input);
    },
  };
  await e.decide();
  await f.settled();
  assert.equal(e.run().status, "completed");
  assert.equal(e.finalize.restored.length, 1);
  const copy = rounds(f)[0]!.copies[0]!.repos[0]!;
  assert.deepEqual(copy.files.map((file) => file.path), ["app.txt"]);
  // Even an explicit retry never resets the checkout for this workflow.
  assert.match(e.router.externalHandoff({ bindingId: f.run().bindingId })!.externalRestoreIssue(f.run().bindingId, f.session(), "0".repeat(40)) ?? "", /as it is/);
  await e.v1.stop();
});

test("a session that belongs to another workflow is a conflict, and skipping hands it back to the ensemble", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const e = await ensemble(f);
  const mine = f.bind();
  await e.decide();
  assert.deepEqual([e.run().status, e.run().workflowHandoff!.state], ["finalizing", "conflict"]);
  await e.engine.resolveFinalization(e.run().id, true);
  assert.deepEqual([e.run().status, e.run().workflowHandoff!.state], ["completed", "skipped"]);
  assert.equal(e.finalize.continuations.length, 1);
  assert.equal(f.store.bindings.get(mine.id)!.state, "active", "your own binding stays");
  await e.v1.stop();
});

for (const deliveryMode of ["live", "preview"] as const) {
  test(`skipping a ${deliveryMode} hand-over that didn't start lets the session go`, async () => {
    const f = await createV2Fixture({ stages: [["Ann"]], defaults: { deliveryMode } });
    const e = await ensemble(f);
    e.finalize.workflow = { ...e.real, submit: async () => ({ ok: false, reason: "other", detail: "Not now." }) };
    await e.decide();
    assert.equal(e.run().status, "finalizing");
    assert.equal(f.v2.bindings().length, 1);
    await e.engine.resolveFinalization(e.run().id, true);
    assert.equal(e.run().workflowHandoff!.state, "skipped");
    assert.equal(f.v2.bindings().length, 0, "nothing reviews this session later on its own");
    await e.v1.stop();
  });
}

for (const deliveryMode of ["live", "preview"] as const) {
  test(`skipping a ${deliveryMode} hand-over lets the session go when its binding was made but never written down`, async () => {
    const f = await createV2Fixture({ stages: [["Ann"]], defaults: { deliveryMode } });
    const e = await ensemble(f);
    // The daemon went away between the two writes.
    e.finalize.workflow = { ...e.real, ensureBinding: (input) => { e.real.ensureBinding(input); return { ok: false, reason: "other", detail: "Interrupted." }; } };
    await e.decide();
    assert.equal(e.run().workflowHandoff!.bindingId, null);
    assert.equal(f.v2.bindings().length, 1);
    await e.engine.resolveFinalization(e.run().id, true);
    assert.equal(e.run().workflowHandoff!.state, "skipped");
    assert.equal(f.v2.bindings().length, 0, "nothing reviews this session later on its own");
    await e.v1.stop();
  });
}

test("a review that has started can't be skipped as if it hadn't, and one you unbound isn't bound again", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const e = await ensemble(f);
  e.finalize.workflow = { ...e.real, submit: async (input) => { await e.real.submit(input); return { ok: false, reason: "other", detail: "The answer was lost." }; } };
  await e.decide();
  const refused = await e.engine.resolveFinalization(e.run().id, true);
  assert.equal(refused.ok, false);
  assert.match(refused.detail!, /has started already/);
  assert.equal(f.run().state, "judging");

  f.v2.unbind(f.run().bindingId);
  const unbound = await e.engine.resolveFinalization(e.run().id, true);
  assert.equal(unbound.ok, false, "unbinding it doesn't undo that it started");
  assert.match(unbound.detail!, /has started already/);
  e.finalize.workflow = e.real;
  await e.engine.resolveFinalization(e.run().id, false);
  assert.equal(e.run().status, "completed", "its first round was the hand-over, whatever became of the run");
  assert.equal(f.store.bindings.all("1").length, 1);
  await e.v1.stop();
});

test("before launch, the ensemble hears what would stop the hand-over, and that a version is unknown", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const { router, v1 } = await routed(f);
  const ask = (version = 1) => resolveEnsembleWorkflowVersion(router, f.workflow.workflowId, version, f.repo, ["claude", "codex"]);
  assert.deepEqual([ask()!.supported, ask()!.workflowName, ask()!.deliveryMode], [true, `Reviews ${f.id}`, "live"]);
  assert.equal(ask(9), null);
  patchWorkflowPolicy({ repoAllowlist: [] });
  assert.equal(ask()!.supported, false);
  assert.match(ask()!.unsupportedReason!, /Settings → Trust/);
  await v1.stop();
});

test("a built-in V2 workflow has a hand-over key of its own", async () => {
  const { externalSourceKey } = await import("../src/server/workflows/external-binding.ts");
  const source = { kind: "ensemble" as const, sourceId: "run", resultId: "artifact" };
  assert.equal(externalSourceKey(source, "builtin-workflow-v2:general-review@2"), "ensemble:run:result:artifact:workflow:builtin-workflow-v2:general-review@2");
  assert.notEqual(externalSourceKey(source, "builtin-workflow-v2:general-review@2"), externalSourceKey(source, "builtin-workflow:general-review@2"));
  assert.throws(() => externalSourceKey(source, "builtin-workflow-v2:a:b@2"));
});
