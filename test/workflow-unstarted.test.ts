/**
 * The unstarted-workflow classifier (docs/plans/foreman-unstarted-workflow-safety-net, phase 2):
 * one answer to "is this bound session's Foreman Complete workflow waiting to start after finished
 * work, and why", for the daemon's stall, the inbox row and the bind chip.
 *
 * A table over every conjunct (each must hold, or nothing is stuck), every cause, and every input
 * that forces notice mode. `autoSubmitEnabled` is false unless a case turns it on, so even a Live,
 * trusted, invited, task-owned session classifies as `notice` by default; phase 3 adds arming and
 * Hold, which carry across the generations of one intent episode.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  episodeHeldAt,
  intentEpisodeKey,
  matchesUnstartedExpected,
  WorkflowUnstartedExpectedSchema,
  parseWorkflowAutoSubmitRecord,
  unstartedRequestId,
  workflowUnstarted,
  type WorkflowAutoSubmitRecord,
  type WorkflowUnstartedInput,
} from "../src/shared/workflow-unstarted.ts";
import type { PromptedCompletionDecision, PromptedRecoveryState, SessionGoal } from "../src/shared/types.ts";
import { mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";

const NOW = 10_000_000;
const QUIET = 20 * 60_000;
const COMPLETED = NOW - 30 * 60_000;

function goal(over: Partial<SessionGoal> = {}): SessionGoal {
  return {
    noteKey: "conv",
    text: "Fix the bug",
    source: "heuristic",
    objective: "Fix the bug",
    openingPrompt: "Fix the bug",
    prompt: "Fix the bug",
    focus: "Fix the bug",
    relationship: "initial",
    rationale: "Initial task objective",
    objectiveVersion: 1,
    promptRevision: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
    updatedAt: COMPLETED,
    ...over,
  } as SessionGoal;
}

function decision(over: Partial<PromptedCompletionDecision> = {}): PromptedCompletionDecision {
  return {
    logicalKey: "conv",
    generation: 1,
    episodeKey: "intent:1:1",
    outcome: "retired",
    summary: "the completed diff contains only review artifacts",
    gaps: [],
    bindingPending: true,
    decidedAt: COMPLETED,
    ...over,
  };
}

function input(over: Partial<WorkflowUnstartedInput> = {}): WorkflowUnstartedInput {
  return {
    session: mkSession({
      id: "s1",
      state: "idle",
      instrumented: true,
      stateConfirmed: true,
      hooksSeen: true,
      foremanInvite: "dispatch",
      pendingTurns: [],
      task: mkTaskSummary({ kind: "ship", status: "running" }),
      workCycle: { logicalKey: "conv", generation: 1, active: false, completedAt: COMPLETED, updatedAt: COMPLETED },
    }),
    binding: { id: "b1", workflowVersionId: "v1", triggerMode: "foreman_complete", state: "active" },
    runOpen: false,
    latestRunStartedAt: null,
    queue: { consumedGeneration: 1, decision: decision(), recovery: null },
    goal: goal(),
    operatorHold: false,
    hasTaskOwnedOpenPr: false,
    foremanLive: true,
    autoSubmitEnabled: false,
    quietMs: QUIET,
    record: null,
    now: NOW,
    ...over,
  };
}

const unconsumed = { consumedGeneration: null, decision: null, recovery: null };

test("an artifact-only bound retire is cause 1, in notice mode while auto-submit is off", () => {
  const result = workflowUnstarted(input());
  assert.deepEqual(result, {
    cause: "artifact_only",
    mode: "notice",
    dueAt: null,
    heldAt: null,
    bindingId: "b1",
    workflowVersionId: "v1",
    episodeKey: "intent:1:1",
    generation: 1,
  });
});

test("Live, trusted, invited, task-owned causes 1, 2, 3 and 6 are notices while autoSubmitEnabled is false", () => {
  const relayed: PromptedRecoveryState = {
    taskId: "t1", logicalKey: "conv", generation: 1, episodeKey: "intent:1:1", decisionGeneration: 1,
    decisionOutcome: "held", reason: "held_gaps", marker: "m", attempt: 1, claimedAt: COMPLETED,
    nextEligibleAt: null, lastDelivery: "delivered", payloadSummary: "gaps",
  };
  assert.equal(workflowUnstarted(input({
    autoSubmitEnabled: true,
    queue: {
      consumedGeneration: 1,
      decision: decision({ outcome: "held", bindingPending: undefined }),
      recovery: { ...relayed, postPr: { url: "https://github.com/o/r/pull/1", fingerprint: "a".repeat(40) } },
    },
  })), null, "a post-PR relay never starts a countdown even if the open observation disappears");
  const cases: [string, Partial<WorkflowUnstartedInput>][] = [
    ["artifact_only", {}],
    ["human_ended", { queue: { consumedGeneration: 1, decision: decision({ bindingPending: undefined, summary: "the linked chat task has no explicit Workflow" }), recovery: null } }],
    ["stale_signal", {
      queue: unconsumed,
      session: { ...input().session, instrumented: false, stateConfirmed: false },
    }],
    ["held", { queue: { consumedGeneration: 1, decision: decision({ outcome: "held", bindingPending: undefined, gaps: [{ id: "g", path: "", detail: "missing test" }] }), recovery: relayed } }],
  ];
  for (const [cause, over] of cases) {
    const result = workflowUnstarted(input(over));
    assert.equal(result?.cause, cause, cause);
    assert.equal(result?.mode, "notice", `${cause} is a notice while auto-submit is off`);
    assert.equal(result?.dueAt, null);
    // The same inputs with auto-submit on would be auto, which is what Phase 3 relies on.
    assert.equal(workflowUnstarted(input({ ...over, autoSubmitEnabled: true }))?.mode, "auto", `${cause} with auto-submit on`);
  }
});

test("an unconsumed generation maps to its cause in order: intent, hold, then the quiet window", () => {
  assert.equal(workflowUnstarted(input({
    queue: unconsumed,
    goal: goal({ promptRevision: 2, resolvedPromptRevision: 1 }),
  }))?.cause, "unresolved_intent");
  assert.equal(workflowUnstarted(input({ queue: unconsumed, goal: goal({ relationship: "unclear" }) }))?.cause, "unresolved_intent");
  assert.equal(workflowUnstarted(input({ queue: unconsumed, operatorHold: true }))?.cause, "operator_hold");
  // Neither, and inside the quiet window: Foreman may still judge it.
  assert.equal(workflowUnstarted(input({ queue: unconsumed, now: COMPLETED + QUIET - 1 })), null);
  assert.equal(workflowUnstarted(input({ queue: unconsumed }))?.cause, "unknown_skip");
});

test("a confirmed passive state without a fresh hook is unknown_skip, not stale_signal", () => {
  const session = { ...input().session, instrumented: false, stateConfirmed: true };
  assert.equal(workflowUnstarted(input({ queue: unconsumed, session }))?.cause, "unknown_skip");
  const silent = { ...input().session, instrumented: false, stateConfirmed: false };
  assert.equal(workflowUnstarted(input({ queue: unconsumed, session: silent }))?.cause, "stale_signal");
});

test("causes 4 and 5 are notice-only even with auto-submit on", () => {
  for (const over of [
    { queue: unconsumed, goal: goal({ relationship: "unclear" }) },
    { queue: unconsumed, operatorHold: true },
  ] as Partial<WorkflowUnstartedInput>[]) {
    assert.equal(workflowUnstarted(input({ ...over, autoSubmitEnabled: true }))?.mode, "notice");
  }
});

test("every mode-forcing input forces notice", () => {
  const forcing: [string, Partial<WorkflowUnstartedInput>][] = [
    ["task-less", { session: { ...input().session, task: null } }],
    ["resident", { session: { ...input().session, task: mkTaskSummary({ kind: "resident", status: "running" }) } }],
    ["Foreman not Live or untrusted", { foremanLive: false }],
    ["uninvited", { session: { ...input().session, foremanInvite: null } }],
    ["auto-submit off", { autoSubmitEnabled: false }],
    // A consumed `artifact_only` completion reaches its cause before these, and still never auto-submits.
    ["unresolved intent after a consumed completion", { goal: goal({ relationship: "unclear" }) }],
    ["operator hold after a consumed completion", { operatorHold: true }],
    ["accepted in Accept intent and start", { acceptedIntent: true }],
  ];
  for (const [label, over] of forcing) {
    const result = workflowUnstarted(input({ autoSubmitEnabled: true, ...over }));
    assert.equal(result?.mode, "notice", label);
    assert.equal(result?.dueAt, null, label);
  }
});

test("every conjunct must hold, or nothing is stuck", () => {
  const session = input().session;
  const misses: [string, Partial<WorkflowUnstartedInput>][] = [
    ["no binding", { binding: null }],
    ["a Manual binding", { binding: { id: "b1", workflowVersionId: "v1", triggerMode: "manual", state: "active" } }],
    ["a paused binding", { binding: { id: "b1", workflowVersionId: "v1", triggerMode: "foreman_complete", state: "paused" } }],
    ["an open run", { runOpen: true }],
    ["a run started after the cycle completed", { latestRunStartedAt: COMPLETED + 1 }],
    ["no work cycle", { session: { ...session, workCycle: undefined } }],
    ["an active cycle", { session: { ...session, workCycle: { ...session.workCycle!, active: true } } }],
    ["no completion", { session: { ...session, workCycle: { ...session.workCycle!, completedAt: null } } }],
    ["working", { session: { ...session, state: "working" } }],
    ["paused", { session: { ...session, pause: { at: NOW, by: "operator" } as never } }],
    ["a blocker", { session: { ...session, blocker: { reason: "waiting on infra", since: NOW } as never } }],
    ["an in-deadline wait", { session: { ...session, awaiting: { what: "CI", expectedBy: NOW + 60_000, since: NOW } as never } }],
    ["a pending turn", { session: { ...session, pendingTurns: [{ id: "p" } as never] } }],
    ["queue items", { session: { ...session, queue: { openCount: 1, totalCount: 1 } as never } }],
    ["an open task PR", { hasTaskOwnedOpenPr: true }],
    ["a local-storage plan", { session: { ...session, task: mkTaskSummary({ kind: "plan", status: "running", planPolicy: { storage: "local" } as never }) } }],
    ["no intent", { goal: null }],
    ["an empty decision", { queue: { consumedGeneration: 1, decision: decision({ outcome: "empty", bindingPending: undefined }), recovery: null } }],
    ["a claimed decision", { queue: { consumedGeneration: 1, decision: decision({ outcome: "workflow_claimed", bindingPending: undefined }), recovery: null } }],
    ["a plain retire without the binding mark", { queue: { consumedGeneration: 1, decision: decision({ bindingPending: undefined, summary: "scout report" }), recovery: null } }],
    ["a held verdict whose gaps were never relayed", { queue: { consumedGeneration: 1, decision: decision({ outcome: "held", bindingPending: undefined }), recovery: null } }],
    ["a decision from another episode", { queue: { consumedGeneration: 1, decision: decision({ episodeKey: "intent:1:0" }), recovery: null } }],
  ];
  assert.ok(workflowUnstarted(input()), "the base case is stuck");
  for (const [label, over] of misses) {
    assert.equal(workflowUnstarted(input(over)), null, label);
  }
});

test("a submit in flight or done hides the row; a refusal keeps it, even after its own consume", () => {
  const record = (state: WorkflowAutoSubmitRecord["state"]): WorkflowAutoSubmitRecord => ({
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "unknown_skip",
    armedAt: null, dueAt: null, heldAt: null, state, runId: null, refusal: state === "refused" ? "busy" : null, refusalCode: state === "refused" ? "run_active" : null,
  });
  assert.equal(workflowUnstarted(input({ record: record("submitting") })), null);
  assert.equal(workflowUnstarted(input({ record: record("submitted") })), null);
  // The unconsumed generation this record's submit consumed now carries `operator_submitted`.
  const submittedQueue = { consumedGeneration: 1, decision: decision({ outcome: "operator_submitted", bindingPending: undefined }), recovery: null };
  assert.equal(workflowUnstarted(input({ queue: submittedQueue }))?.cause ?? null, null);
  assert.equal(workflowUnstarted(input({ queue: submittedQueue, record: record("refused") }))?.cause, "unknown_skip");
  // A record a replaced binding left behind is no record for the binding that replaced it.
  const replaced = { id: "b2", workflowVersionId: "v2", triggerMode: "foreman_complete" as const, state: "active" as const };
  assert.equal(workflowUnstarted(input({ binding: replaced, record: record("submitted") }))?.bindingId, "b2",
    "the replaced binding's submitted record hid its replacement's row");
  const newVersion = { ...replaced, id: "b1" };
  assert.equal(workflowUnstarted(input({ binding: newVersion, record: record("submitting") }))?.workflowVersionId, "v2",
    "a record for another version hid the row");
});

test("an armed auto result carries its due time; notice mode never does", () => {
  const armed: WorkflowAutoSubmitRecord = {
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "artifact_only",
    armedAt: NOW - 60_000, dueAt: NOW - 60_000 + QUIET, heldAt: null, state: "armed", runId: null, refusal: null, refusalCode: null,
  };
  assert.equal(workflowUnstarted(input({ record: armed, autoSubmitEnabled: true }))?.dueAt, NOW - 60_000 + QUIET);
  assert.equal(workflowUnstarted(input({ record: armed }))?.dueAt, null);
});

test("an armed episode carries to a later generation, one quiet window after it completed", () => {
  const armed: WorkflowAutoSubmitRecord = {
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "artifact_only",
    armedAt: NOW - 25 * 60_000, dueAt: NOW - 5 * 60_000, heldAt: null, state: "armed", runId: null, refusal: null, refusalCode: null,
  };
  // Generation 2 completed 21 minutes ago, unjudged: due one window after it, never before the record.
  const completed = NOW - 21 * 60_000;
  const later = input({
    record: armed,
    autoSubmitEnabled: true,
    queue: unconsumed,
    session: { ...input().session, workCycle: { logicalKey: "conv", generation: 2, active: false, completedAt: completed, updatedAt: completed } },
  });
  assert.equal(workflowUnstarted(later)?.dueAt, Math.max(armed.dueAt!, completed + QUIET));
  // Another episode, binding or version is not carried.
  for (const other of [{ episodeKey: "intent:2:2" }, { bindingId: "b9" }, { workflowVersionId: "v9" }]) {
    assert.equal(workflowUnstarted({ ...later, record: { ...armed, ...other } })?.dueAt, null, JSON.stringify(other));
  }
  // A record for a LATER generation does not arm an earlier one.
  assert.equal(workflowUnstarted(input({ record: { ...armed, generation: 2 }, autoSubmitEnabled: true }))?.dueAt, null);
});

test("a Hold covers its episode at every generation, and never counts down", () => {
  const held: WorkflowAutoSubmitRecord = {
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "artifact_only",
    armedAt: NOW - 60_000, dueAt: NOW + 60_000, heldAt: NOW - 1_000, state: "held", runId: null, refusal: null, refusalCode: null,
  };
  const same = workflowUnstarted(input({ record: held, autoSubmitEnabled: true }));
  assert.equal(same?.heldAt, NOW - 1_000);
  assert.equal(same?.dueAt, null);
  const later = workflowUnstarted(input({
    record: held,
    autoSubmitEnabled: true,
    queue: unconsumed,
    session: { ...input().session, workCycle: { logicalKey: "conv", generation: 3, active: false, completedAt: COMPLETED, updatedAt: COMPLETED } },
  }));
  assert.equal(later?.generation, 3);
  assert.equal(later?.heldAt, NOW - 1_000, "the Hold did not reach a later generation of its episode");
  const otherEpisode = workflowUnstarted(input({ record: { ...held, episodeKey: "intent:0:0" }, autoSubmitEnabled: true }));
  assert.equal(otherEpisode?.heldAt, null, "a Hold reached another episode");
});

test("a Hold outlives a refused Submit now: heldAt, not the held state, is the Hold", () => {
  const refused: WorkflowAutoSubmitRecord = {
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "artifact_only",
    armedAt: NOW - 60_000, dueAt: NOW + 60_000, heldAt: NOW - 1_000, state: "refused", runId: null,
    refusal: "A run is already open.", refusalCode: "run_active",
  };
  const identity = { bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 2 };
  assert.equal(episodeHeldAt(refused, identity), NOW - 1_000);
  assert.equal(episodeHeldAt({ ...refused, state: "submitting" }, identity), NOW - 1_000);
  assert.equal(episodeHeldAt({ ...refused, heldAt: null }, identity), null, "a refusal with no Hold read as held");
  const same = workflowUnstarted(input({ record: refused, autoSubmitEnabled: true }));
  assert.equal(same?.heldAt, NOW - 1_000);
  assert.equal(same?.dueAt, null, "a held refusal counted down");
});

test("Accept intent and start keeps the unresolved cause once the intent is accepted", () => {
  // The acceptance resolves the episode in the same request; inside the quiet window an ordinary
  // read would answer nothing, and the submit that follows would refuse as stale.
  const fresh = { queue: unconsumed, now: COMPLETED + 1 };
  assert.equal(workflowUnstarted(input(fresh)), null);
  assert.equal(workflowUnstarted(input({ ...fresh, acceptedIntent: true }))?.cause, "unresolved_intent");
});

test("the episode key matches the resolved intent's, and the request id is deterministic", () => {
  assert.equal(intentEpisodeKey(goal()), "intent:1:1");
  assert.equal(intentEpisodeKey(goal({ promptRevision: 3, resolvedPromptRevision: 2 })), "intent:1:3");
  assert.equal(intentEpisodeKey(null), null);
  assert.equal(unstartedRequestId({ bindingId: "b1", episodeKey: "intent:1:1", generation: 2 }), "unstarted:b1:intent:1:1:2");
});

test("a stored record is read leniently: anything unreadable is no record", () => {
  assert.equal(parseWorkflowAutoSubmitRecord(null), null);
  assert.equal(parseWorkflowAutoSubmitRecord("{"), null);
  assert.equal(parseWorkflowAutoSubmitRecord(JSON.stringify({ state: "armed" })), null);
  assert.equal(parseWorkflowAutoSubmitRecord(JSON.stringify({
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "not-a-cause",
    armedAt: null, dueAt: null, heldAt: null, state: "refused", runId: null, refusal: null, refusalCode: null,
  })), null);
  const valid = {
    bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:1", generation: 1, cause: "held",
    armedAt: null, dueAt: null, heldAt: null, state: "refused", runId: null, refusal: "busy", refusalCode: "run_active",
  };
  assert.deepEqual(parseWorkflowAutoSubmitRecord(JSON.stringify(valid)), valid);
  // A record written before the code was stored apart still reads, with no code.
  const { refusalCode: _code, ...older } = valid;
  assert.deepEqual(parseWorkflowAutoSubmitRecord(JSON.stringify(older)), { ...older, refusalCode: null });
});

test("one rule matches a request's expectation: every field of the expectation schema, each on its own", () => {
  const expected = { bindingId: "b1", workflowVersionId: "v1", episodeKey: "intent:1:2", generation: 3 };
  // A classification or a stored record carries more than the expectation; only its fields count.
  assert.equal(matchesUnstartedExpected({ ...expected, cause: "artifact_only" } as typeof expected, expected), true);
  const changed: Record<keyof typeof expected, unknown> = {
    bindingId: "b2",
    workflowVersionId: "v2",
    episodeKey: "intent:1:3",
    generation: 4,
  };
  assert.deepEqual(Object.keys(changed).sort(), Object.keys(WorkflowUnstartedExpectedSchema.shape).sort(),
    "the table must cover every field the schema names");
  for (const [field, value] of Object.entries(changed)) {
    assert.equal(matchesUnstartedExpected({ ...expected, [field]: value } as typeof expected, expected), false,
      `a different ${field} still matched`);
  }
});
