import test from "node:test";
import assert from "node:assert/strict";
import { LADDER_SUMMARY } from "./helpers/workflow-ladder.ts";
import { liveWorkflowAttention, workflowRunAttention, type WorkflowRunWork } from "../src/shared/workflow-attention.ts";
import { WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS, WORKFLOW_RUN_PHASE_STATUSES, blockedPhaseClause } from "../src/shared/workflow-lifecycle.ts";
import { WORKFLOW_STALL_DEFAULT_MINUTES, workflowRunAttentionSplit, workflowRunWaitsOnOperator, type WorkflowRunSummary } from "../src/shared/workflow.ts";
import { UiConfigPatchSchema, UiConfigSchema } from "../src/shared/protocol.ts";

const base = { ...LADDER_SUMMARY, bindingState: "active" as const };
const session = { id: "session", state: "idle" as const, lastActivity: 15, noteKey: "note" };
const ctx = { session, now: 120, thresholdMs: 100 };
const blocked = { ...base, status: "blocked" as const, phase: "round_limit" };

test("every blocked and failed phase has a stable stop unless the conversation is gone or recovery is pending", () => {
  for (const [phase, statuses] of Object.entries(WORKFLOW_RUN_PHASE_STATUSES)) {
    if (statuses.includes("blocked")) {
      const run = { ...blocked, phase };
      const gone = ["session_disappeared", "conversation_changed"].includes(phase);
      assert.deepEqual(workflowRunAttention(run, ctx), gone ? null : {
        need: "hard", stopKey: `run:${phase}:2`, since: 10, cause: blockedPhaseClause(phase),
        ...(["capture_interrupted", "preflight_refinement_exhausted"].includes(phase) && { deferWhileWorking: true }),
      }, phase);
    }
    if (statuses.includes("failed")) {
      const failed = workflowRunAttention({ ...base, status: "failed", phase }, ctx);
      assert.equal(failed?.stopKey, `run:failed:${phase}:2`);
    }
  }
  const mapping = { ...blocked, phase: "evidence_reconciliation_error" };
  const gateState = { preparationRecovery: {
    kind: "mapping", state: "pending", attempts: 1, limit: 3, submissionId: "sub", retryAt: 140,
  } };
  assert.equal(workflowRunAttention(mapping, { ...ctx, gateState }), null);
  assert.equal(workflowRunAttention(blocked, { ...ctx, session: { ...session, state: "working" } })?.need, "hard");
  for (const status of ["blocked", "failed", "running"] as const) {
    const run = { ...blocked, status };
    for (const owner of [null, { ...session, state: "exited" as const }, { ...session, noteKey: "other" }, { ...session, id: "other" }]) {
      assert.equal(workflowRunAttention(run, { ...ctx, session: owner }), null);
    }
    for (const bindingState of ["archived", "paused", "orphaned"] as const) {
      assert.equal(workflowRunAttention({ ...run, bindingState }, ctx), null);
    }
  }
});

test("operator waits are immediate, other open statuses stall, and completed or cancelled runs stay quiet", () => {
  const owed: Partial<WorkflowRunSummary>[] = [
    { status: "waiting_for_session", resumptionPolicy: "manual", deliveryMode: "live" },
    { status: "waiting_for_session", resumptionPolicy: "auto", deliveryMode: "preview" },
    ...(["needs_operator", "pull_request_wrong_repository", "pull_request_wrong_branch"] as const)
      .map(actionWait => ({ status: "waiting_for_action" as const, actionWait })),
  ];
  for (const fields of owed) {
    const verdict = workflowRunAttention({ ...base, ...fields }, { ...ctx, now: 10 });
    assert.equal(verdict?.stopKey, "run:owed:persona_review:2");
  }
  for (const status of ["completed", "cancelled"] as const) {
    assert.equal(workflowRunAttention({ ...base, status }, ctx), null);
  }
  for (const status of ["waiting_for_session", "waiting_for_action", "waiting_for_new_head", "waiting_for_pr",
    "waiting_for_inspector", "waiting_for_evidence_readiness", "capturing", "running"] as const) {
    const run = { ...base, status, resumptionPolicy: "auto" as const, deliveryMode: "live" as const };
    const verdict = workflowRunAttention(run, ctx);
    assert.equal(verdict?.stopKey, `run:stall:${status}:persona_review:2`);
    assert.equal(verdict?.since, 15);
    assert.deepEqual(verdict, workflowRunAttention(run, { ...ctx, now: 9999 }));
    assert.equal(workflowRunAttention(run, { ...ctx, session: { ...session, state: "working" } }), null);
    assert.equal(workflowRunAttention(run, { ...ctx, session: { ...session, lastActivity: 20 } }), null);
    assert.equal(workflowRunAttention({ ...run, wakeAt: 20 }, ctx), null);
    assert.equal(workflowRunAttention({ ...run, wakeAt: 19 }, ctx)?.since, 19);
    assert.equal(workflowRunAttention({ ...run, updatedAt: 19 }, ctx)?.since, 19);
  }
});

test("active session work defers manual resubmission and recoverable blocks, but preserves human decisions", () => {
  // Keep the last activity outside the stall interval so only active work can defer the stop.
  const working = { ...ctx, session: { ...session, state: "working" as const } };
  const manual = { ...base, status: "waiting_for_session", resumptionPolicy: "manual" } satisfies WorkflowRunSummary;
  assert.equal(workflowRunAttention(manual, working), null);
  assert.equal(workflowRunAttention(manual, ctx)?.need, "owed");
  assert.equal(workflowRunAttention({ ...manual, actionWait: "needs_operator" }, working)?.need, "owed");
  assert.equal(workflowRunAttention(blocked, working)?.need, "hard");
  assert.equal(workflowRunAttention({ ...blocked, status: "failed" }, working)?.need, "failed");

  const readiness = { ...blocked, phase: "capture_interrupted" };
  const cleanup = { ...blocked, phase: "check_cleanup_unresolved" };
  const gateState = { nodeId: "check", attempts: 1, error: "busy" };
  const wakeAt = 200;
  for (const [run, gate] of [[readiness, null], [cleanup, gateState]] as const) {
    assert.equal(workflowRunAttention(run, { ...working, gateState: gate }), null);
    assert.equal(workflowRunAttention(run, { ...ctx, session: { ...session, lastActivity: 20 }, gateState: gate }), null);
    assert.equal(workflowRunAttention(run, { ...ctx, gateState: gate })?.need, "hard");

    const scheduled = { ...run, wakeAt };
    const atDeadline = { ...ctx, gateState: gate, now: wakeAt + ctx.thresholdMs };
    assert.equal(workflowRunAttention(scheduled, atDeadline), null, run.phase);
    assert.equal(workflowRunAttention(scheduled, { ...atDeadline, now: atDeadline.now + 1 })?.need, "hard", run.phase);
  }
  assert.equal(workflowRunAttention(cleanup, { ...working, gateState: { ...gateState, attention: "remove checkout" } })?.need, "hard");
});

test("explicit null wins over legacy waits and mixed versions split without overlap", () => {
  const gone = { ...blocked, attention: null };
  const live = { ...blocked, attention: workflowRunAttention(blocked, ctx) };
  const stall = { ...base, attention: workflowRunAttention(base, ctx) };
  assert.equal(workflowRunWaitsOnOperator(gone), false);
  assert.equal(workflowRunWaitsOnOperator(blocked), true);
  assert.equal(workflowRunWaitsOnOperator(stall), true);
  assert.deepEqual(workflowRunAttentionSplit([gone, live, blocked, stall]), { needsYou: 2, stalled: 2 });
});

test("workflow desktop alerts default to off and reject unknown values and empty patches", () => {
  assert.equal(UiConfigSchema.parse({ inbox: { workflowRuns: { stallMinutes: 30 } } }).inbox.workflowRuns.alerts, "off");
  for (const workflowRuns of [{}, { alerts: "loud" }, { alerts: false }]) {
    assert.equal(UiConfigPatchSchema.safeParse({ inbox: { workflowRuns } }).success, false);
  }
});

test("the workflow stall setting defaults to 30 minutes and shares the default with capture repair", () => {
  assert.equal(WORKFLOW_STALL_DEFAULT_MINUTES, 30);
  assert.equal(UiConfigSchema.parse({}).inbox.workflowRuns.stallMinutes, WORKFLOW_STALL_DEFAULT_MINUTES);
  assert.equal(WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS, WORKFLOW_STALL_DEFAULT_MINUTES * 60_000);
  for (const stallMinutes of [4, 5, 5.5, 240, 241]) {
    assert.equal(UiConfigPatchSchema.safeParse({ inbox: { workflowRuns: { stallMinutes } } }).success,
      stallMinutes === 5 || stallMinutes === 240);
  }
});

test("an active declared wait holds off stalls and deferred stops until expectedBy passes", () => {
  const mkAwaiting = (expectedBy: number) => ({
    id: "wait-1",
    what: "CI checks on PR #42",
    wakeSource: "monitor" as const,
    startedAt: 15,
    updatedAt: 15,
    expectedBy,
    referenceUrl: null,
    details: null,
  });

  // Active wait (now < expectedBy) holds off every stallable open status, automatic blocks, and manual resubmission.
  const activeSession = { ...session, awaiting: mkAwaiting(500) };
  for (const status of ["waiting_for_session", "waiting_for_action", "waiting_for_new_head", "waiting_for_pr",
    "waiting_for_inspector", "waiting_for_evidence_readiness", "capturing", "running"] as const) {
    const run = { ...base, status, resumptionPolicy: "auto" as const, deliveryMode: "live" as const };
    assert.equal(workflowRunAttention(run, { ...ctx, now: 499, session: activeSession }), null, status);
    // Past expectedBy (now >= expectedBy), the wait stops counting and the stall clock applies immediately.
    const expired = workflowRunAttention(run, { ...ctx, now: 500, session: activeSession });
    assert.equal(expired?.need, "stall", status);
    assert.equal(expired?.since, 15, status);
  }

  // If the wait expired before the stall threshold elapsed, the normal stall clock still governs.
  const shortWait = { ...session, awaiting: mkAwaiting(50) };
  const autoRun = { ...base, status: "waiting_for_session" as const, resumptionPolicy: "auto" as const, deliveryMode: "live" as const };
  assert.equal(workflowRunAttention(autoRun, { ...ctx, now: 50, session: shortWait }), null);
  assert.equal(workflowRunAttention(autoRun, { ...ctx, now: 115, session: shortWait }), null);
  assert.equal(workflowRunAttention(autoRun, { ...ctx, now: 116, session: shortWait })?.need, "stall");

  // Manual resubmission and automatic recoverable blocks defer while awaiting, then return at expectedBy.
  const manual = { ...base, status: "waiting_for_session" as const, resumptionPolicy: "manual" as const };
  assert.equal(workflowRunAttention(manual, { ...ctx, now: 499, session: activeSession }), null);
  assert.equal(workflowRunAttention(manual, { ...ctx, now: 500, session: activeSession })?.need, "owed");

  const readiness = { ...blocked, phase: "capture_interrupted" };
  assert.equal(workflowRunAttention(readiness, { ...ctx, now: 499, session: activeSession }), null);
  assert.equal(workflowRunAttention(readiness, { ...ctx, now: 500, session: activeSession })?.need, "hard");

  // Hard stops, failed runs, and explicit operator decisions never hide behind a declared wait.
  assert.equal(workflowRunAttention(blocked, { ...ctx, now: 499, session: activeSession })?.need, "hard");
  assert.equal(workflowRunAttention({ ...blocked, status: "failed" }, { ...ctx, now: 499, session: activeSession })?.need, "failed");
  assert.equal(workflowRunAttention({ ...manual, actionWait: "needs_operator" }, { ...ctx, now: 499, session: activeSession })?.need, "owed");

  // liveWorkflowAttention suppresses in-flight stall/deferred verdicts while awaiting and restores them at expectedBy.
  const stalledRun = { ...autoRun, attention: workflowRunAttention(autoRun, ctx) };
  assert.equal(liveWorkflowAttention(stalledRun, activeSession, 499), null);
  assert.equal(liveWorkflowAttention(stalledRun, activeSession, 500)?.need, "stall");
  const manualRun = { ...manual, attention: workflowRunAttention(manual, ctx) };
  assert.equal(liveWorkflowAttention(manualRun, activeSession, 499), null);
  assert.equal(liveWorkflowAttention(manualRun, activeSession, 500)?.need, "owed");
  const hardRun = { ...blocked, attention: workflowRunAttention(blocked, ctx) };
  assert.equal(liveWorkflowAttention(hardRun, activeSession, 499)?.need, "hard");
});

test("a running run stalls only without live work or when a step outlives its own limit", () => {
  const run = { ...base, status: "running" as const };
  const at = (now: number, work: WorkflowRunWork | null) => workflowRunAttention(run, { ...ctx, now, work: () => work });
  const live = { live: true, progressAt: 20, overdueSince: null };
  // Hours into one step, still healthy.
  assert.equal(at(999_999, live), null);

  // Nothing live: the clock counts from the last step to start or finish, not from the round.
  const quiet = { ...live, live: false };
  assert.equal(at(120, quiet), null);
  assert.deepEqual(at(121, quiet), {
    need: "stall", stopKey: "run:stall:running:persona_review:2", since: 20, cause: "waiting for review",
  });

  // Past its own limit: the usual interval first, then a stop that a progressing sibling cannot hide.
  const overdue = { live: true, progressAt: 5_050, overdueSince: 5_000 };
  assert.equal(at(5_100, overdue), null);
  assert.deepEqual(at(5_101, overdue), {
    need: "stall", stopKey: "run:stall:running:persona_review:2", since: 5_000,
    cause: "a step has been past its time limit",
  });

  assert.equal(at(120, null)?.need, "stall");
  assert.equal(workflowRunAttention({ ...run, status: "waiting_for_pr" }, { ...ctx, work: () => live })?.need, "stall",
    "live work only answers for a running run");
});
