import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowAttentionProjector } from "../src/server/workflows/attention-projector.ts";
import { recoveryChoicesFor } from "../src/shared/workflow-recovery-moves.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import type { WorkflowRunWork } from "../src/shared/workflow-attention.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { LADDER_SUMMARY, ladderDetail } from "./helpers/workflow-ladder.ts";

function fixture(probe?: () => Promise<boolean | null>) {
  const detail = ladderDetail("spent-clean");
  const state = {
    enabled: true,
    now: 110,
    session: mkSession({ id: "session", agentSessionId: "note", lastActivity: 10, state: "idle" }),
    sessionRemoved: false,
    sessionReads: 0,
    reads: 0,
    run: { ...LADDER_SUMMARY, bindingState: "active" } as WorkflowRunSummary,
    events: [] as WorkflowRunSummary[],
    work: null as WorkflowRunWork | null,
    workReads: 0,
  };
  const projector = new WorkflowAttentionProjector({
    getSession: () => {
      state.sessionReads++;
      return state.sessionRemoved ? undefined : state.session;
    },
    workflowRunSummaries: () => [state.run],
    upsertWorkflowRun: run => { state.run = run; state.events.push(run); },
  }, {
    getBinding: () => probe ? { ...detail.binding, state: "active", noteKey: state.run.noteKey } : null,
    runSummary: () => state.run,
    getRunMetadata: () => detail.run,
  }, () => { state.reads++; return detail; }, () => state.enabled, () => state.now, probe,
  () => { state.workReads++; return state.work; });
  return { state, detail, projector };
}

function thresholdOverride(t: test.TestContext) {
  const prior = process.env.MISSION_WORKFLOW_STALL_MS;
  t.after(() => {
    if (prior === undefined) delete process.env.MISSION_WORKFLOW_STALL_MS;
    else process.env.MISSION_WORKFLOW_STALL_MS = prior;
  });
  return (ms: number) => { process.env.MISSION_WORKFLOW_STALL_MS = String(ms); };
}

test("the sweep crosses the strict threshold once, session work clears and restarts the clock", t => {
  const setThreshold = thresholdOverride(t);
  setThreshold(100);
  const { state, projector } = fixture();
  state.run = projector.stamp(state.run);
  assert.equal(state.run.attention, null);
  projector.tick();
  assert.equal(state.events.length, 0);
  state.now++;
  projector.tick();
  state.now += 1000;
  projector.tick();
  assert.deepEqual(state.events.map(run => run.attention?.need), ["stall"]);
  state.session = { ...state.session, state: "working" };
  projector.sessionChanged("session");
  state.now += 1000;
  state.session = { ...state.session, state: "idle" };
  projector.sessionChanged("session");
  assert.equal(state.events.length, 2);
  assert.equal(state.events[1]?.attention, null);
  state.now += 101;
  projector.tick();
  assert.equal(state.events[2]?.attention?.since, state.now - 101);
  state.session.lastActivity = state.now - 100;
  projector.sessionChanged("session");
  assert.equal(state.events[3]?.attention, null);
  state.now++;
  projector.tick();
  assert.equal(state.events[4]?.attention?.since, state.session.lastActivity);
  state.session.lastActivity++;
  state.now++;
  projector.tick();
  assert.equal(state.events[5]?.attention?.since, state.session.lastActivity);
  assert.equal(state.reads, 0);
});

test("the sweep holds a stall while the engine has live work and withdraws it when work returns", t => {
  thresholdOverride(t)(100);
  const { state, projector } = fixture();
  state.work = { live: true, progressAt: 10, overdueSince: null };
  state.run = projector.stamp({ ...state.run, status: "running" });
  projector.tick();
  assert.equal(state.workReads, 0, "attempts are read only once the run would otherwise stall");
  state.now = 5_000;
  projector.tick();
  assert.equal(state.events.length, 0);

  state.work = { live: false, progressAt: 5_000, overdueSince: null };
  state.now = 5_101;
  projector.tick();
  assert.deepEqual(state.events.map(run => run.attention?.since), [5_000]);
  state.work = { live: true, progressAt: 5_101, overdueSince: null };
  projector.tick();
  assert.equal(state.events[1]?.attention, null);
});

test("a manual repair stop withdraws and returns via session-only upserts", () => {
  const { state, projector } = fixture();
  const run: WorkflowRunSummary = { ...state.run, status: "waiting_for_session", resumptionPolicy: "manual" };
  state.run = projector.stamp(run);
  assert.equal(state.run.attention?.need, "owed");
  const stop = state.run.attention;

  state.session.state = "working";
  projector.sessionChanged(state.session.id);
  assert.equal(projector.present(run).attention, null);
  projector.tick();
  state.session.state = "idle";
  projector.sessionChanged(state.session.id);

  assert.deepEqual(state.events.map(summary => summary.attention), [null, stop]);
  assert.ok(state.events.every(summary => summary.updatedAt === run.updatedAt));
});

test("starting defers workflow attention and the idle transition begins a new stall interval", t => {
  thresholdOverride(t)(100);
  const { state, projector } = fixture();
  const running: WorkflowRunSummary = { ...state.run, status: "running" };
  const manual: WorkflowRunSummary = {
    ...running, id: "manual-repair", status: "waiting_for_session", resumptionPolicy: "manual",
  };
  state.now = 200;
  state.session.state = "starting";
  assert.equal(projector.stamp(running).attention, null);
  assert.equal(projector.stamp(manual).attention, null);

  state.now += 1000;
  projector.tick();
  assert.equal(state.events.length, 0);
  const idleAt = state.now;
  state.session.state = "idle";
  projector.sessionChanged(state.session.id);
  assert.equal(projector.present(manual).attention?.need, "owed");
  assert.equal(projector.present(running).attention, null);

  state.now = idleAt + 100;
  projector.tick();
  assert.deepEqual(state.events.map(run => run.attention?.need), ["owed"]);
  state.now++;
  projector.tick();
  assert.deepEqual(state.events.map(run => run.attention?.need), ["owed", "stall"]);
  assert.equal(projector.present(running).attention?.since, idleAt);
});

test("a hard stop carries the exact recovery offer and avoids repeat detail reads", () => {
  const { state, detail, projector } = fixture();
  const choices = recoveryChoicesFor(detail);
  assert.ok(choices);
  state.run = projector.stamp({ ...detail.summary, bindingState: "active" });
  assert.equal(state.run.attention?.stopKey, choices.key);
  projector.tick();
  projector.sessionChanged("session");
  assert.equal(state.reads, 1);
  assert.equal(state.events.length, 0);
  state.session.state = "exited";
  projector.sessionChanged("session");
  assert.equal(state.events[0]?.attention, null);
  assert.equal(state.reads, 1);
});

test("present reuses the current stop only for the same binding, conversation and run state", () => {
  const { state, detail, projector } = fixture();
  const run: WorkflowRunSummary = { ...detail.summary, bindingState: "active" };
  const stamped = projector.stamp(run);
  assert.equal(stamped.attention?.need, "hard");
  assert.deepEqual(projector.present({ ...run }), stamped);

  const stale: Partial<WorkflowRunSummary>[] = [
    { bindingId: "old-binding" },
    { bindingState: "paused" },
    { sessionId: "previous-session" },
    { noteKey: "previous-note" },
    { status: "running" },
    { phase: "persona_review" },
    { round: run.round - 1 },
    { updatedAt: run.updatedAt - 1 },
  ];
  for (const change of stale) {
    assert.equal(projector.present({ ...run, ...change }).attention, null, JSON.stringify(change));
  }
  const completed = { ...run, status: "completed" as const };
  assert.equal(projector.present(completed), completed);
  state.enabled = false;
  assert.equal(projector.present(run), run);
});

test("bindingChanged reads the matching binding afresh and publishes only verdict changes", () => {
  const { state, detail, projector } = fixture();
  const active: WorkflowRunSummary = { ...detail.summary, bindingState: "active" };
  const stamped = projector.stamp(active);
  assert.equal(stamped.attention?.need, "hard");
  state.run = active;
  projector.bindingChanged(active.bindingId);
  assert.equal(state.events.length, 0);

  state.run = { ...active, bindingState: "paused" };
  projector.bindingChanged("unrelated");
  assert.equal(state.events.length, 0);
  projector.bindingChanged(active.bindingId);
  assert.deepEqual(state.events, [{ ...active, bindingState: "paused", attention: null }]);
  assert.equal(projector.present(state.run).attention, null);
  projector.bindingChanged(active.bindingId);
  assert.equal(state.events.length, 1);

  state.run = active;
  projector.bindingChanged(active.bindingId);
  assert.equal(state.events.length, 2);
  assert.deepEqual(state.events[1], stamped);
});

test("session removal clears a live stop before the next sweep", () => {
  const { state, detail, projector } = fixture();
  state.run = projector.stamp({ ...detail.summary, bindingState: "active" });
  assert.equal(state.run.attention?.need, "hard");
  state.sessionRemoved = true;
  projector.sessionChanged(state.session.id);
  assert.deepEqual(state.events.map(run => run.attention), [null]);
  projector.tick();
  assert.equal(state.events.length, 1);
});

test("forget drops the cached stop and excludes the removed run from later evaluations", () => {
  const { state, detail, projector } = fixture();
  const run: WorkflowRunSummary = { ...detail.summary, bindingState: "active" };
  assert.equal(projector.stamp(run).attention?.need, "hard");
  projector.forget(run.id);
  assert.equal(projector.present(run).attention, null);
  const reads = state.sessionReads;
  state.sessionRemoved = true;
  projector.tick();
  projector.sessionChanged(state.session.id);
  assert.equal(state.sessionReads, reads);
  assert.equal(state.events.length, 0);
});

test("only active preparation suppresses blocks, historical draft waits need attention", () => {
  for (const [phase, kind] of [["image_evidence_capture", "capture"], ["evidence_reconciliation_error", "mapping"],
    ["pull_request_draft_capture", "pr_draft"]] as const) {
    const { state, detail, projector } = fixture();
    const recovery = { kind, submissionId: "sub", attempts: 1, limit: 3, state: "pending", retryAt: 60 };
    detail.run.currentPhase = phase;
    detail.run.gateState = { preparationRecovery: recovery };
    const run = { ...detail.summary, phase, bindingState: "active" as const };
    if (kind === "pr_draft") {
      assert.equal(projector.stamp(run).attention?.need, "hard");
      continue;
    }
    assert.equal(projector.stamp(run).attention, null);
    assert.equal(state.reads, 0);
    for (const end of ["stalled", "exhausted"]) {
      recovery.state = end;
      assert.equal(projector.stamp(run).attention?.need, "hard");
    }
  }
});

test("off skips evaluation, live enable stamps and disable removes even explicit null", () => {
  const { state, projector } = fixture();
  state.enabled = false;
  assert.equal(projector.stamp(state.run), state.run);
  projector.tick();
  assert.equal(state.events.length, 0);
  state.enabled = true;
  projector.flagsChanged();
  assert.equal(state.run.attention, null);
  state.enabled = false;
  projector.flagsChanged();
  projector.tick();
  assert.equal("attention" in state.run, false);
  assert.equal(state.events.length, 2);
});

test("raising the threshold clears an automatic cleanup block but keeps an explicit request", t => {
  const setThreshold = thresholdOverride(t);
  for (const attention of [null, "remove checkout"]) {
    setThreshold(100);
    const { state, detail, projector } = fixture();
    detail.run.currentPhase = "check_cleanup_unresolved";
    detail.run.gateState = { nodeId: "check", attempts: 1, error: "busy", attention };
    const run = { ...detail.summary, phase: detail.run.currentPhase, bindingState: "active" as const };
    state.now = run.updatedAt + 101;
    assert.equal(projector.stamp(run).attention?.need, "hard");
    setThreshold(200);
    projector.tick();
    assert.deepEqual(state.events.map(event => event.attention), attention ? [] : [null]);
    assert.equal(state.reads, 1);
    state.now = run.updatedAt + 201;
    projector.tick();
    assert.equal(projector.present(run).attention?.need, "hard");
  }
});

test("a declared wait holds off stalls until expectedBy passes and clears an active stall on sessionChanged", t => {
  thresholdOverride(t)(100);
  const { state, projector } = fixture();
  const awaiting = {
    id: "wait-1",
    what: "Background build",
    wakeSource: "command" as const,
    startedAt: 10,
    updatedAt: 10,
    expectedBy: 500,
    referenceUrl: null,
    details: null,
  };
  state.session = { ...state.session, awaiting };
  state.now = 499;
  state.run = projector.stamp(state.run);
  assert.equal(state.run.attention, null);
  projector.tick();
  assert.equal(state.events.length, 0);

  // Crossing expectedBy lifts the hold; the stall clock applies immediately because 500 - 10 > 100.
  state.now = 500;
  projector.tick();
  assert.deepEqual(state.events.map(run => run.attention?.need), ["stall"]);
  assert.equal(state.events[0]?.attention?.since, 10);

  // Re-declaring a future wait clears the stall immediately on sessionChanged.
  state.session = { ...state.session, awaiting: { ...awaiting, id: "wait-2", expectedBy: 800, updatedAt: 500 } };
  projector.sessionChanged(state.session.id);
  assert.equal(state.events[1]?.attention, null);

  // Clearing the wait early re-applies the stall clock immediately.
  state.session = { ...state.session, awaiting: null };
  projector.sessionChanged(state.session.id);
  assert.equal(state.events[2]?.attention?.need, "stall");
});

test("readiness and check cleanup get a bounded hold unless cleanup explicitly requires help", () => {
  for (const phase of ["capture_interrupted", "preflight_refinement_exhausted", "check_cleanup_unresolved"]) {
    const { state, detail, projector } = fixture();
    detail.run.currentPhase = phase;
    detail.run.gateState = phase === "check_cleanup_unresolved" ? { nodeId: "check", attempts: 1, error: "busy" } : null;
    const run = { ...detail.summary, phase, bindingState: "active" as const };
    assert.equal(projector.stamp(run).attention, null, phase);
    state.now += 15 * 60_000;
    projector.tick();
    assert.equal(state.events.length, 0, `${phase} must not stall at the prior 15-minute threshold`);
    state.now += 15 * 60_000;
    projector.tick();
    assert.equal(state.events[0]?.attention?.need, "hard", phase);
    if (phase === "check_cleanup_unresolved") {
      state.now = 20;
      detail.run.gateState = { nodeId: "check", attempts: 1, error: "busy", attention: "remove checkout" };
      assert.equal(projector.stamp(run).attention?.need, "hard");
    }
  }
});

test("publication changes republish the same stop only after the per-run TTL", async () => {
  let dirty = false;
  let reads = 0;
  const { state, detail, projector } = fixture(async () => { reads++; return dirty; });
  state.run = projector.stamp({ ...detail.summary, bindingState: "active" });
  const verdict = state.run.attention;
  await projector.refreshPublication();
  dirty = true;
  state.now += 59_999;
  await projector.refreshPublication();
  assert.equal(reads, 1);
  state.now++;
  await projector.refreshPublication();
  state.now += 60_000;
  await projector.refreshPublication();
  assert.deepEqual(state.events.map(run => run.publishable), [false, true]);
  assert.deepEqual(state.events.map(run => run.attention), [verdict, verdict]);
  assert.equal(projector.present(state.run).publishable, true);
  state.enabled = false;
  projector.flagsChanged();
  assert.equal("publishable" in state.run, false);
});

test("suppresses inbox attention for a PR-closed block superseded by a completed workflow run", () => {
  const detail = ladderDetail("spent-clean");
  detail.run.currentPhase = "inspector_pr_closed";
  detail.run.triggerSource = "foreman";
  detail.run.gateState = { prKey: "owner/repo#2739", prUrl: "https://github.com/owner/repo/pull/2739" };
  let superseded = true;
  let session = mkSession({ id: "session", agentSessionId: "note", lastActivity: 10, state: "idle" });
  const run: WorkflowRunSummary = {
    ...detail.summary,
    status: "blocked",
    phase: "inspector_pr_closed",
    bindingState: "active",
  };
  let published = run;
  const projector = new WorkflowAttentionProjector({
    getSession: () => session,
    workflowRunSummaries: () => [published],
    upsertWorkflowRun: next => { published = next; },
  }, {
    getBinding: () => null,
    runSummary: () => published,
    getRunMetadata: () => detail.run,
    completedPullRequestSupersededBy: () => superseded ? {
      run: { ...detail.run, id: "prior-completed", status: "completed", currentPhase: "complete" },
      prKey: "owner/repo#2739",
      prUrl: "https://github.com/owner/repo/pull/2739",
    } : null,
  }, () => detail, () => true, () => 110);

  // Superseded PR-closed block never produces a workflow inbox attention card, whether idle or working.
  assert.equal(projector.stamp(run).attention, null);
  session = mkSession({ id: "session", agentSessionId: "note", lastActivity: 10, state: "working" });
  assert.equal(projector.stamp(run).attention, null);
  session = mkSession({ id: "session", agentSessionId: "note", lastActivity: 10, state: "idle" });

  // An unsuperseded first-run PR-closed block still raises hard attention,
  // and later becomes suppressed if an earlier completed run supersedes it.
  superseded = false;
  const unsuperseded = projector.stamp(run);
  assert.equal(unsuperseded.attention?.need, "hard");
  superseded = true;
  projector.evaluate(run.id);
  assert.equal(published.attention, null);
});

test("sessionChanged for one of two stalled workflow runs withdraws only that session's run", t => {
  thresholdOverride(t)(100);
  const detail = ladderDetail("spent-clean");
  const sessions = new Map([
    ["s1", mkSession({ id: "s1", agentSessionId: "note-1", lastActivity: 10, state: "idle" })],
    ["s2", mkSession({ id: "s2", agentSessionId: "note-2", lastActivity: 10, state: "idle" })],
  ]);
  const runs = new Map<string, WorkflowRunSummary>([
    ["run-1", { ...LADDER_SUMMARY, id: "run-1", bindingId: "b-1", sessionId: "s1", noteKey: "note-1", status: "running", bindingState: "active", updatedAt: 10 }],
    ["run-2", { ...LADDER_SUMMARY, id: "run-2", bindingId: "b-2", sessionId: "s2", noteKey: "note-2", status: "running", bindingState: "active", updatedAt: 10 }],
  ]);
  const events: WorkflowRunSummary[] = [];
  let now = 500;
  const projector = new WorkflowAttentionProjector(
    {
      getSession: id => sessions.get(id),
      workflowRunSummaries: () => [...runs.values()],
      upsertWorkflowRun: next => { runs.set(next.id, next); events.push(next); },
    },
    { getBinding: () => null, runSummary: id => runs.get(id) ?? null, getRunMetadata: () => detail.run },
    () => detail,
    () => true,
    () => now,
  );
  for (const [id, run] of runs) runs.set(id, projector.stamp(run));
  assert.equal(runs.get("run-1")?.attention?.need, "stall");
  assert.equal(runs.get("run-2")?.attention?.need, "stall");

  // Prompting s1 clears only run-1; run-2 stays stalled across both sessionChanged and tick.
  sessions.set("s1", { ...sessions.get("s1")!, state: "working", lastActivity: now });
  projector.sessionChanged("s1");
  assert.equal(runs.get("run-1")?.attention, null);
  assert.equal(runs.get("run-2")?.attention?.need, "stall");
  assert.deepEqual(events.map(event => [event.id, event.attention]), [["run-1", null]]);

  now += 100;
  projector.tick();
  assert.equal(runs.get("run-1")?.attention, null);
  assert.equal(runs.get("run-2")?.attention?.need, "stall");
});
