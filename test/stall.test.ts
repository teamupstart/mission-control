import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STALL_THRESHOLDS,
  detectStall,
  detectStalls,
  NO_UNPUSHED,
  stallStillAppliesToSession,
  type StallThresholds,
  type UnpushedByRun,
} from "../src/shared/stall.ts";
import type { UnpushedCommits } from "../src/shared/unpushed.ts";
import type {
  Session,
  SessionNoteSummary,
  SessionQueueSummary,
  SessionState,
  TaskSummary,
} from "../src/shared/types.ts";
import type { WorkflowRunRecovery, WorkflowRunSummary } from "../src/shared/workflow.ts";
import { WORKFLOW_RUN_STATUSES, workflowRunIsOpen, workflowRunParkedOnSession } from "../src/shared/workflow.ts";

function mkSession(over: Partial<Session> = {}): Session {
  return {
    blocker: null,
    awaiting: null,
    id: "s",
    agent: "claude",
    name: "sess",
    runtime: "terminal",
    // Stall detection covers every session on the machine, invited or not.
    foremanInvite: null,
    nameSource: "process",
    state: "working" as SessionState,
    cwd: null,
    gitBranch: null,
    gitRoot: null,
    repoRoot: null,
    pid: 1,
    tty: null,
    permissionMode: null,
    terminals: [],
    agentSessionId: null,
    transcriptPath: null,
    instrumented: true,
    stateConfirmed: true,
    hooksSeen: true,
    activity: null,
    startedAt: null,
    firstSeen: 0,
    lastSeen: 0,
    lastActivity: null,
    pendingReviews: 0, openQuestions: 0,
    task: null,
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecks: null,
    meta: null,
    effortBaselineReady: false,
    pendingEffort: null,
    note: null,
    cost: null,
    goal: null,
    queue: null,
    pendingTurns: [],
    orphanedQueue: null,
    inspector: null,
    pipeline: null,
    paneDialog: null,
    ...over,
  };
}

function mkNote(over: Partial<SessionNoteSummary> = {}): SessionNoteSummary {
  return {
    purpose: null,
    brief: null,
    recommendation: null,
    disposition: "escalated",
    lastAction: null,
    handledMarker: null,
    updatedAt: 0,
    ...over,
  };
}

function mkQueue(over: Partial<SessionQueueSummary> = {}): SessionQueueSummary {
  return {
    openCount: 0,
    totalCount: 0,
    inFlightState: null,
    inFlightIntent: null,
    round: 0,
    blockingGaps: 0,
    verifiedCount: 0,
    escalatedCount: 0,
    drained: false,
    wrapupAskedAt: null,
    wrapupAnswered: false,
    updatedAt: 0,
    ...over,
  };
}

function mkTask(over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "t",
    title: "T",
    fullTitle: "T",
    kind: "ship",
    workflowId: null,
    status: "running",
    outcome: null,
    outcomeUrl: null,
    pipelineRun: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    ensemble: null,
    repoPrs: [],
    ...over,
  };
}

function mkRun(over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: "run",
    bindingId: "binding",
    workflowId: "workflow",
    workflowName: "No-Mistakes Review",
    workflowVersion: 8,
    sessionId: "s",
    noteKey: "note",
    status: "waiting_for_session",
    phase: "persona_feedback",
    round: 2,
    maxRepairRounds: 5,
    activePersonaNames: [],
    failedPersonaCount: 1,
    bypassedPersonaReview: false,
    gate: "none",
    gatePrNumber: null,
    gateHeadShort: null,
    reviewPosture: null,
    uncertainDeliveryCount: 0,
    refusedDeliveryCount: 0,
    updatedAt: 0,
    ...over,
  };
}

const TH = DEFAULT_STALL_THRESHOLDS;
const MIN = 60_000;
const one = (
  s: Session,
  now: number,
  th: StallThresholds = TH,
  runs: WorkflowRunSummary[] = [],
  unpushed: UnpushedByRun = NO_UNPUSHED,
) => detectStall(s, [s], runs, unpushed, now, th);

/** One observation, keyed to the run `mkRun` builds by default. */
const observed = (obs: UnpushedCommits, runId = "run"): UnpushedByRun =>
  new Map([[runId, obs]]);

const AHEAD: UnpushedCommits = {
  state: "ahead",
  commits: 2,
  branch: "fix/thing",
  upstream: "origin/fix/thing",
};

// ---- not stuck ----

test("a session that just reported is not stuck", () => {
  const s = mkSession({ state: "working", lastActivity: 100 * MIN });
  assert.equal(one(s, 100 * MIN + 30_000), null);
});

test("an exited session is never stuck, however long it has been quiet", () => {
  const s = mkSession({ state: "exited", lastActivity: 0, note: mkNote({ updatedAt: 0 }) });
  assert.equal(one(s, 999 * MIN), null);
});

test("a FINISHED session is not stuck - idle forever with no open work is done, not stalled", () => {
  // The regression a plain idle-timeout would cause: every session that ever
  // completed anything eventually reads as stuck.
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ status: "done" }) });
  assert.equal(one(s, 999 * MIN), null);
});

test("an idle session with no task and no queue is not stuck", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  assert.equal(one(s, 999 * MIN), null);
});

test("an UNINSTRUMENTED session is never silence-stuck - lastActivity is not a usable clock", () => {
  // No hooks means no lastActivity to measure, so every one of them would trip.
  const s = mkSession({ instrumented: false, state: "working", lastActivity: null, firstSeen: 0 });
  assert.equal(one(s, 999 * MIN), null);
});


test("working but silent past the threshold is stuck", () => {
  const s = mkSession({ state: "working", lastActivity: 0, activity: "running Bash" });
  const stall = one(s, TH.workingMs);
  assert.equal(stall?.kind, "silent-working");
  assert.equal(stall?.sessionId, "s");
  assert.match(stall!.reason, /working but silent for 10m/);
  assert.match(stall!.reason, /running Bash/);
});

test("silent-working is exclusive of the threshold boundary minus a tick", () => {
  const s = mkSession({ state: "working", lastActivity: 0 });
  assert.equal(one(s, TH.workingMs - 1), null);
  assert.equal(one(s, TH.workingMs)?.kind, "silent-working");
});

test("with no lastActivity, silence is measured from firstSeen", () => {
  const s = mkSession({ state: "working", lastActivity: null, firstSeen: 5 * MIN });
  assert.equal(one(s, 5 * MIN + TH.workingMs - 1), null);
  assert.equal(one(s, 5 * MIN + TH.workingMs)?.kind, "silent-working");
});

// ---- unfinished-work ----

test("idle past the threshold with a RUNNING task is stuck", () => {
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ status: "running" }) });
  const stall = one(s, TH.unfinishedMs);
  assert.equal(stall?.kind, "unfinished-work");
  assert.match(stall!.reason, /idle 20m with work unfinished/);
});

test("a resident's standing task is not unfinished work between turns", () => {
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ kind: "resident" }) });
  assert.equal(one(s, TH.unfinishedMs), null);
  assert.equal(one(s, 999 * MIN), null);
});

test("resident tasks do not hide explicit outstanding work or active-turn stalls", () => {
  const resident = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ kind: "resident" }) });
  const queued = one({ ...resident, queue: mkQueue({ openCount: 1 }) }, TH.unfinishedMs);
  assert.equal(queued?.kind, "unfinished-work");
  assert.deepEqual(queued?.facts, { kind: "unfinished-work", task: null, queueOpen: 1 });
  assert.equal(one(resident, TH.unfinishedMs, TH, [mkRun()])?.kind, "workflow-parked");
  assert.equal(one({ ...resident, state: "working" }, TH.workingMs)?.kind, "silent-working");
  assert.equal(one({ ...resident, note: mkNote() }, TH.escalationMs)?.kind, "escalated");
});

test("idle past the threshold with an un-drained queue is stuck", () => {
  const s = mkSession({
    state: "idle",
    lastActivity: 0,
    queue: mkQueue({ openCount: 2, drained: false }),
  });
  assert.equal(one(s, TH.unfinishedMs)?.kind, "unfinished-work");
});

test("a DRAINED queue is finished work, not unfinished", () => {
  const s = mkSession({
    state: "idle",
    lastActivity: 0,
    queue: mkQueue({ openCount: 0, drained: true }),
  });
  assert.equal(one(s, 999 * MIN), null);
});

test("unfinished-work waits longer than silent-working - it is the more inferential rule", () => {
  assert.ok(TH.unfinishedMs > TH.workingMs);
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ status: "running" }) });
  assert.equal(one(s, TH.workingMs), null);
});

// ---- workflow-parked ----
//
// The stranded-session bug: a run parks in `waiting_for_session`, the daemon types the repair
// packet, the agent makes the fix and goes idle - and round N+1 never opens. Every one of
// these sessions reported NO outstanding work before this rule, because a review session's
// task has usually already reached `done` and its queue is empty.

test("idle past the threshold with a run parked in waiting_for_session is stuck", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(s, TH.unfinishedMs, TH, [mkRun()]);
  assert.equal(stall?.kind, "workflow-parked");
  assert.equal(stall?.sessionId, "s");
  // The run, so the alert can deep-link to the control that clears it.
  assert.equal(stall?.workflowRunId, "run");
  assert.match(stall!.reason, /idle 20m - No-Mistakes Review repair round 2 never reopened/);
});

test("a run parked in waiting_for_new_head names the PUSH as the missing step", () => {
  // The shipped No-Mistakes Review parks `inspector_only` findings here, and it clears only
  // when the Inspector poller observes a head on the REMOTE. Fixed-and-committed looks
  // exactly like nothing-done from the daemon's side, so the sentence has to say which.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(s, TH.unfinishedMs, TH, [mkRun({ status: "waiting_for_new_head" })]);
  assert.equal(stall?.kind, "workflow-parked");
  assert.match(stall!.reason, /No-Mistakes Review is waiting for a pushed head/);
  assert.doesNotMatch(stall!.reason, /never reopened/);
});

// ---- workflow-parked: naming the unpushed head ----
//
// "Waiting for a pushed head" describes the wait; it does not say which of the two sessions
// this is. The local count of commits no remote holds is the only thing that separates the
// session that fixed the findings and forgot to push from the one that did nothing, and every
// test below exists to pin ONE direction of that: it may be said when a count supports it,
// and it may never be said otherwise.

test("an unpushed count names the missing step beside the wait", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(
    s,
    TH.unfinishedMs,
    TH,
    [mkRun({ status: "waiting_for_new_head" })],
    observed(AHEAD),
  );
  assert.equal(stall?.kind, "workflow-parked");
  assert.equal(
    stall?.reason,
    "idle 20m - No-Mistakes Review is waiting for a pushed head"
      + " and you have 2 commits that are not pushed",
  );
  // The workflow still gets named. The alert deep-links to the run, and a sentence that had
  // dropped the name would strand a person on a Runs page with nothing to match it against.
  assert.match(stall!.reason, /No-Mistakes Review/);
});

test("one unpushed commit is spoken in the singular", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(
    s,
    TH.unfinishedMs,
    TH,
    [mkRun({ status: "waiting_for_new_head" })],
    observed({ ...AHEAD, commits: 1 }),
  );
  assert.match(stall!.reason, /you have 1 commit that is not pushed/);
});

test("a checkout that IS pushed says nothing extra - the missing step is something else", () => {
  // `pushed` is a positive observation and still licenses no clause: HEAD being level with its
  // upstream does not prove the head the Inspector waits for exists. It only rules a push out.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(
    s,
    TH.unfinishedMs,
    TH,
    [mkRun({ status: "waiting_for_new_head" })],
    observed({ state: "pushed", branch: "fix/thing", upstream: "origin/fix/thing" }),
  );
  assert.equal(stall?.reason, "idle 20m - No-Mistakes Review is waiting for a pushed head");
});

test("every UNKNOWN reason claims nothing at all", () => {
  // The load-bearing one. A branch with no upstream is the ordinary state of work nobody has
  // pushed yet, and accusing it of a forgotten step sends a person hunting a mistake that was
  // never made. Enumerated rather than sampled so a new reason cannot default into speech.
  const reasons = [
    "no_checkout",
    "not_a_repo",
    "detached_head",
    "no_upstream",
    "git_failed",
    "unreadable",
  ] as const;
  for (const why of reasons) {
    const s = mkSession({ state: "idle", lastActivity: 0 });
    const stall = one(
      s,
      TH.unfinishedMs,
      TH,
      [mkRun({ status: "waiting_for_new_head" })],
      observed({ state: "unknown", why }),
    );
    assert.equal(
      stall?.reason,
      "idle 20m - No-Mistakes Review is waiting for a pushed head",
      `${why} must add no clause`,
    );
  }
});

test("no observation yet reads as no claim, not as nothing unpushed", () => {
  // The first watcher tick, and every embedder that wired no observer. An empty map has to be
  // indistinguishable from the behaviour before any of this existed.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(s, TH.unfinishedMs, TH, [mkRun({ status: "waiting_for_new_head" })], new Map());
  assert.equal(stall?.reason, "idle 20m - No-Mistakes Review is waiting for a pushed head");
});

test("an observation keyed to a DIFFERENT run is never borrowed", () => {
  // A multi-repo task holds one run per repository, each on its own checkout. Reading another
  // run's count would report one repository's commits against a different repository's run.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(
    s,
    TH.unfinishedMs,
    TH,
    [mkRun({ id: "run-here", status: "waiting_for_new_head" })],
    observed(AHEAD, "run-elsewhere"),
  );
  assert.equal(stall?.reason, "idle 20m - No-Mistakes Review is waiting for a pushed head");
});

test("waiting_for_session never quotes a push - it is un-parked by a resubmission", () => {
  // Even with commits genuinely unpushed, "push the branch" is the wrong instruction for a
  // round that never reopened, and the two must not blur into one sentence.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const stall = one(s, TH.unfinishedMs, TH, [mkRun()], observed(AHEAD));
  assert.match(stall!.reason, /repair round 2 never reopened/);
  assert.doesNotMatch(stall!.reason, /not pushed/);
});

test("an unpushed count does not make a healthy session stall", () => {
  // The observation only ever changes the WORDING of a stall the clock already decided on. It
  // is not itself evidence of being stuck - a session that just reported is still fine.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  assert.equal(
    one(s, TH.unfinishedMs - 1, TH, [mkRun({ status: "waiting_for_new_head" })], observed(AHEAD)),
    null,
  );
});

test("a parked run belonging to ANOTHER session is not this session's stall", () => {
  const s = mkSession({ id: "mine", state: "idle", lastActivity: 0 });
  assert.equal(one(s, 999 * MIN, TH, [mkRun({ sessionId: "theirs" })]), null);
});

test("a run whose session was orphaned strands nobody - it belongs to no session", () => {
  // `orphanBinding` nulls `sessionId` and blocks the run. It is somebody's problem, but not
  // this idle session's, and a null must never match a session that also has no id to give.
  const s = mkSession({ id: "mine", state: "idle", lastActivity: 0 });
  assert.equal(one(s, 999 * MIN, TH, [mkRun({ sessionId: null })]), null);
});

test("a run that is RUNNING is not parked - the workflow is working, not waiting", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  for (const status of ["running", "capturing", "completed", "blocked"] as const) {
    assert.equal(one(s, 999 * MIN, TH, [mkRun({ status })]), null, status);
  }
});

test("waiting_for_pr and waiting_for_inspector wait on machinery, not on the session", () => {
  // Neither is un-parked by anything the bound session can do at its keyboard, so neither is
  // outstanding work against it. `waiting_for_pr` already has its own missing-pr alert.
  const s = mkSession({ state: "idle", lastActivity: 0 });
  for (const status of ["waiting_for_pr", "waiting_for_inspector"] as const) {
    assert.equal(one(s, 999 * MIN, TH, [mkRun({ status })]), null, status);
  }
});

test("a workflow that owns the next move keeps open work from becoming a session stall", () => {
  const s = mkSession({
    state: "idle",
    lastActivity: 0,
    task: mkTask({ status: "running" }),
    queue: mkQueue({ openCount: 1, drained: false }),
  });
  const now = TH.unfinishedMs;
  for (const status of WORKFLOW_RUN_STATUSES) {
    const expected = workflowRunParkedOnSession(status) ? "workflow-parked"
      : workflowRunIsOpen(status) ? null : "unfinished-work";
    assert.equal(one(s, now, TH, [mkRun({ status })])?.kind ?? null, expected, status);
  }
  const active = mkRun({ id: "sibling", status: "running" });
  assert.equal(one(s, now, TH, [mkRun(), active]), null);
  assert.equal(one(s, now, TH, [{ ...active, sessionId: "other" }])?.kind, "unfinished-work");
});

test("a workflow that owns the next move suppresses silence and escalation stalls", () => {
  const run = mkRun({ status: "running" });
  const working = mkSession({ state: "working", lastActivity: 0 });
  const escalated = mkSession({ state: "idle", note: mkNote({ disposition: "escalated", updatedAt: 0 }) });
  const now = Math.max(TH.workingMs, TH.escalationMs);
  assert.equal(one(working, now)?.kind, "silent-working");
  assert.equal(one(escalated, now)?.kind, "escalated");
  assert.equal(one(working, now, TH, [run]), null);
  assert.equal(one(escalated, now, TH, [run]), null);
});

test("a parked run is reported ahead of an open task - it is the more specific cause", () => {
  const s = mkSession({
    state: "idle",
    lastActivity: 0,
    task: mkTask({ status: "running" }),
    queue: mkQueue({ openCount: 3, drained: false }),
  });
  const stall = one(s, TH.unfinishedMs, TH, [mkRun()]);
  assert.equal(stall?.kind, "workflow-parked");
  assert.match(stall!.reason, /never reopened/);
});

test("a parked run shares the unfinished-work clock rather than getting one of its own", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  assert.equal(one(s, TH.unfinishedMs - 1, TH, [mkRun()]), null);
  assert.equal(one(s, TH.unfinishedMs, TH, [mkRun()])?.kind, "workflow-parked");
});

test("a WORKING session with a parked run is not stalled - it is still on the repair", () => {
  // The whole point is the silence AFTER the fix. A session mid-turn has not gone quiet, and
  // flagging it would nag exactly the agent that is doing what the packet asked.
  const s = mkSession({ state: "working", lastActivity: 999 * MIN });
  assert.equal(one(s, 999 * MIN, TH, [mkRun()]), null);
});

test("an UNINSTRUMENTED session with a parked run stays silent - no usable clock", () => {
  // The same gate the other two silence rules take. `lastActivity` is stale or null without
  // hooks, so every uninstrumented session would trip the moment the threshold elapsed.
  const s = mkSession({ instrumented: false, state: "idle", lastActivity: null, firstSeen: 0 });
  assert.equal(one(s, 999 * MIN, TH, [mkRun()]), null);
});

// ---- escalated ----

test("an unanswered escalation past the threshold is stuck", () => {
  const s = mkSession({ state: "idle", note: mkNote({ disposition: "escalated", updatedAt: 0 }) });
  const stall = one(s, TH.escalationMs);
  assert.equal(stall?.kind, "escalated");
  assert.match(stall!.reason, /escalated to you 5m ago, still unanswered/);
});

test("an ANSWERED note never stalls, however old", () => {
  const s = mkSession({ state: "idle", note: mkNote({ disposition: "answered", updatedAt: 0 }) });
  assert.equal(one(s, 999 * MIN), null);
});

test("an escalation does not fire while working and does not reappear on idle once activity moves past the note", () => {
  // While working, Foreman's old escalation does not raise an escalated stall.
  const working = mkSession({
    state: "working",
    lastActivity: 100 * MIN,
    note: mkNote({ disposition: "escalated", updatedAt: 90 * MIN }),
  });
  assert.equal(one(working, 100 * MIN + TH.escalationMs), null);

  // After finishing work and returning to idle, lastActivity is past note.updatedAt so the old
  // escalation stays retired instead of immediately popping back up.
  const backToIdle = { ...working, state: "idle" as const };
  assert.equal(one(backToIdle, 120 * MIN), null);

  // Only a newer escalation written after that activity fires again once escalationMs passes.
  const freshEscalation = { ...backToIdle, note: mkNote({ disposition: "escalated", updatedAt: 105 * MIN }) };
  assert.equal(one(freshEscalation, 105 * MIN + TH.escalationMs - 1), null);
  assert.equal(one(freshEscalation, 105 * MIN + TH.escalationMs)?.kind, "escalated");
});









test("detectStalls returns at most one entry per session and skips healthy ones", () => {
  const stuck = mkSession({ id: "a", state: "working", lastActivity: 0 });
  const fine = mkSession({ id: "b", state: "working", lastActivity: 100 * MIN });
  const done = mkSession({ id: "c", state: "idle", lastActivity: 0, task: mkTask({ status: "done" }) });
  const stalls = detectStalls([stuck, fine, done], [], NO_UNPUSHED, 100 * MIN + 30_000);
  assert.deepEqual(
    stalls.map((x) => x.sessionId),
    ["a"],
  );
});

test("detectStalls matches each parked run to the session it is bound to", () => {
  const parked = mkSession({ id: "a", state: "idle", lastActivity: 0 });
  const alsoParked = mkSession({ id: "b", state: "idle", lastActivity: 0 });
  const free = mkSession({ id: "c", state: "idle", lastActivity: 0 });
  const stalls = detectStalls(
    [parked, alsoParked, free],
    [
      mkRun({ id: "run-a", sessionId: "a" }),
      mkRun({ id: "run-b", sessionId: "b", status: "waiting_for_new_head" }),
    ],
    NO_UNPUSHED,
    999 * MIN,
  );
  assert.deepEqual(
    stalls.map((x) => [x.sessionId, x.workflowRunId]),
    [["a", "run-a"], ["b", "run-b"]],
  );
});

test("the indexed fleet pass matches the individual rules using the full run list", () => {
  const sessions = [
    mkSession({ id: "working" }),
    mkSession({ id: "unfinished", state: "idle", task: mkTask({ status: "running" }) }),
    mkSession({ id: "parked", state: "idle" }),
    mkSession({ id: "owned", state: "idle", note: mkNote() }),
    mkSession({ id: "escalated", state: "idle", note: mkNote() }),
    mkSession({ id: "quiet", state: "idle" }),
  ];
  const runs = [
    mkRun({ id: "orphan", sessionId: null }),
    mkRun({ id: "parked-first", sessionId: "parked", status: "waiting_for_new_head" }),
    mkRun({ id: "owned-parked", sessionId: "owned" }),
    mkRun({ id: "parked-second", sessionId: "parked" }),
    mkRun({ id: "owned-active", sessionId: "owned", status: "running" }),
  ];
  const unpushed: UnpushedByRun = new Map([
    ["parked-first", { state: "ahead", commits: 2, branch: "fix", upstream: "origin/fix" }],
  ]);
  const at = 30 * MIN;
  const expected = sessions.flatMap((session) => {
    const stall = detectStall(session, sessions, runs, unpushed, at);
    return stall ? [stall] : [];
  });
  assert.deepEqual(expected.map(({ kind }) => kind), [
    "silent-working", "unfinished-work", "workflow-parked", "escalated",
  ]);
  assert.equal(expected.find(({ kind }) => kind === "workflow-parked")?.workflowRunId, "parked-first");
  assert.deepEqual(detectStalls(sessions, runs, unpushed, at), expected);
});

test("an empty run list is the pre-workflow behaviour exactly", () => {
  // Every existing caller that has no runs to give must keep getting the answers it got.
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ status: "running" }) });
  assert.equal(one(s, TH.unfinishedMs, TH, [])?.kind, "unfinished-work");
});

test("forMs reports how long it has been stuck", () => {
  const s = mkSession({ state: "working", lastActivity: 0 });
  assert.equal(one(s, 42 * MIN)?.forMs, 42 * MIN);
});

test("a blocked session raises no unfinished-work stall: its blocker explains the silence", () => {
  const blocker = { id: "blk-fixture", kind: "dependency" as const, reason: "Needs #1402", waitingOn: "Platform", resumeWhen: "#1402 merges", details: null, referenceUrl: null, startedAt: 1, updatedAt: 1, checkedAt: null, reply: null };
  const s = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ status: "running" }), blocker });
  assert.equal(one(s, TH.unfinishedMs), null);
  assert.equal(one({ ...s, blocker: null }, TH.unfinishedMs)?.kind, "unfinished-work");
});

// ---- facts and fingerprint (the inbox's Stuck row) ----

test("a silent-working stall carries its activity line and when it went quiet", () => {
  const s = mkSession({ state: "working", lastActivity: 5 * MIN, activity: "Running npm test" });
  const st = one(s, 30 * MIN)!;
  assert.deepEqual(st.facts, { kind: "silent-working", activity: "Running npm test", quietSince: 5 * MIN });
  assert.equal(st.reason, "working but silent for 25m (last: Running npm test)");
});

test("unfinished work names a task with no queue, a queue with no task, and both", () => {
  const idle = { state: "idle" as const, lastActivity: 0 };
  const taskOnly = one(mkSession({ ...idle, task: mkTask({ id: "t1", title: "Fix it" }) }), TH.unfinishedMs)!;
  assert.deepEqual(taskOnly.facts, { kind: "unfinished-work", task: { id: "t1", title: "Fix it" }, queueOpen: 0 });
  const queueOnly = one(mkSession({ ...idle, queue: mkQueue({ openCount: 3 }) }), TH.unfinishedMs)!;
  assert.deepEqual(queueOnly.facts, { kind: "unfinished-work", task: null, queueOpen: 3 });
  const both = one(mkSession({ ...idle, task: mkTask({ id: "t1", title: "Fix it" }), queue: mkQueue({ openCount: 2 }) }), TH.unfinishedMs)!;
  assert.deepEqual(both.facts, { kind: "unfinished-work", task: { id: "t1", title: "Fix it" }, queueOpen: 2 });
  // A drained queue beside an open task is not open work of its own.
  const drained = one(mkSession({ ...idle, task: mkTask(), queue: mkQueue({ openCount: 2, drained: true }) }), TH.unfinishedMs)!;
  assert.equal(drained.facts?.kind === "unfinished-work" && drained.facts.queueOpen, 0);
  for (const st of [taskOnly, queueOnly, both]) assert.equal(st.reason, "idle 20m with work unfinished");
});

const resubmitRecovery: WorkflowRunRecovery = {
  operations: ["cancel", "resubmit"], primary: "resubmit", phaseKnown: true, triage: null, grantRounds: 0,
  resubmit: { resuming: false, refusal: null, unchanged: null, requestId: null },
};

test("a parked run's facts say whether Resubmit can move it and how many commits are unpushed", () => {
  const s = mkSession({ state: "idle", lastActivity: 0 });
  const manual = one(s, TH.unfinishedMs, TH, [mkRun({ resumptionPolicy: "manual", recovery: resubmitRecovery })])!;
  assert.deepEqual(manual.facts, {
    kind: "workflow-parked",
    runId: "run",
    workflowName: "No-Mistakes Review",
    status: "waiting_for_session",
    round: 2,
    resubmittable: true,
    unpushedCommits: 0,
    externalSource: null,
  });
  assert.equal(manual.reason, "idle 20m - No-Mistakes Review repair round 2 never reopened");
  const pinnedRecovery: WorkflowRunRecovery = {
    ...resubmitRecovery,
    resubmit: { ...resubmitRecovery.resubmit!, expectedSubmissionId: "submission-2" },
  };
  const pinned = one(s, TH.unfinishedMs, TH, [mkRun({ resumptionPolicy: "manual", recovery: pinnedRecovery })])!;
  assert.deepEqual(pinned.facts, { ...manual.facts, expectedSubmissionId: "submission-2" });
  const preview = one(s, TH.unfinishedMs, TH, [mkRun({ deliveryMode: "preview", recovery: resubmitRecovery })])!;
  assert.equal(preview.facts?.kind === "workflow-parked" && preview.facts.resubmittable, true);
  const auto = one(s, TH.unfinishedMs, TH, [mkRun({ resumptionPolicy: "auto", deliveryMode: "live", recovery: resubmitRecovery })])!;
  assert.equal(auto.facts?.kind === "workflow-parked" && auto.facts.resubmittable, false);
  const external = one(s, TH.unfinishedMs, TH, [mkRun({ resumptionPolicy: "manual", externalSource: { kind: "ensemble", sourceId: "e1", createdAt: 0 } })])!;
  assert.equal(external.facts?.kind === "workflow-parked" && external.facts.resubmittable, false);
  assert.equal(external.facts?.kind === "workflow-parked" && external.facts.externalSource, "ensemble");
  assert.equal(external.reason, "idle 20m - No-Mistakes Review repair round 2 never reopened");
  const head = one(s, TH.unfinishedMs, TH, [mkRun({ status: "waiting_for_new_head", resumptionPolicy: "manual", recovery: resubmitRecovery })], observed(AHEAD))!;
  assert.equal(head.facts?.kind === "workflow-parked" && head.facts.resubmittable, false);
  assert.equal(head.facts?.kind === "workflow-parked" && head.facts.unpushedCommits, 2);
  const pushed = one(s, TH.unfinishedMs, TH, [mkRun({ status: "waiting_for_new_head" })], observed({ state: "pushed", branch: "b", upstream: "origin/b" }))!;
  assert.equal(pushed.facts?.kind === "workflow-parked" && pushed.facts.unpushedCommits, 0);
});

test("parked ensemble reviews offer Resubmit only when Workflow allows it and keep Preview source-owned", () => {
  const session = mkSession({ state: "idle", lastActivity: 0 });
  const parked = mkRun({
    status: "waiting_for_session",
    resumptionPolicy: "manual",
    externalSource: { kind: "ensemble", sourceId: "winner", createdAt: 0 },
  });
  const facts = (deliveryMode: "live" | "preview", recovery?: WorkflowRunRecovery) => {
    const stall = one(session, TH.unfinishedMs, TH, [{ ...parked, deliveryMode, recovery }]);
    assert.equal(stall?.facts?.kind, "workflow-parked");
    return stall.facts;
  };
  const live = facts("live", resubmitRecovery);
  assert.equal(live.resubmittable, true);
  assert.equal(live.externalSource, null);
  const cancelOnly: WorkflowRunRecovery = { ...resubmitRecovery, operations: ["cancel"], primary: null, resubmit: null };
  assert.equal(facts("live", cancelOnly).resubmittable, false, "Workflow withheld Resubmit");
  assert.equal(facts("live").resubmittable, false, "older summaries do not authorize recovery");
  const preview = facts("preview", cancelOnly);
  assert.equal(preview.resubmittable, false);
  assert.equal(preview.externalSource, "ensemble");
});

test("an escalation carries what Foreman escalated", () => {
  const s = mkSession({ state: "idle", note: mkNote({ brief: "Approve the migration?", updatedAt: 0 }) });
  const st = one(s, TH.escalationMs)!;
  assert.deepEqual(st.facts, { kind: "escalated", text: "Approve the migration?" });
  assert.equal(st.reason, "escalated to you 5m ago, still unanswered");
  assert.deepEqual(one(mkSession({ state: "idle", note: mkNote() }), TH.escalationMs)!.facts, { kind: "escalated", text: null });
});

test("a fingerprint holds while minutes pass and changes when the round or the open work does", () => {
  const idle = mkSession({ state: "idle", lastActivity: 0, task: mkTask({ id: "t1" }) });
  assert.equal(one(idle, 20 * MIN)!.fingerprint, one(idle, 90 * MIN)!.fingerprint);
  assert.notEqual(one(idle, 20 * MIN)!.reason, one(idle, 90 * MIN)!.reason);
  assert.notEqual(
    one(idle, 20 * MIN)!.fingerprint,
    one({ ...idle, task: mkTask({ id: "t2" }) }, 20 * MIN)!.fingerprint,
  );
  assert.notEqual(
    one(idle, 20 * MIN)!.fingerprint,
    one({ ...idle, queue: mkQueue({ openCount: 1 }) }, 20 * MIN)!.fingerprint,
  );
  const parked = mkSession({ state: "idle", lastActivity: 0 });
  const round = (n: number, now: number) => one(parked, now, TH, [mkRun({ round: n })])!.fingerprint;
  assert.equal(round(2, 20 * MIN), round(2, 60 * MIN));
  assert.notEqual(round(2, 20 * MIN), round(3, 20 * MIN));
  // A silent session's age is left out: the same quiet stretch read later is the same row.
  const silentAt = mkSession({ state: "working", lastActivity: 0, activity: "Running npm test" });
  assert.equal(one(silentAt, 30 * MIN)!.fingerprint, one(silentAt, 90 * MIN)!.fingerprint);
});

test("a session that moved and then stalled again is a new episode, with the same facts", () => {
  // Silent again with the same activity line: it spoke at 40m, so this is a different stall.
  const silent = (spokeAt: number) =>
    one(mkSession({ state: "working", lastActivity: spokeAt, activity: "Running npm test" }), spokeAt + 30 * MIN)!;
  assert.equal(silent(0).reason, silent(40 * MIN).reason);
  assert.notEqual(silent(0).fingerprint, silent(40 * MIN).fingerprint);
  // Idle again on the same open task after a turn of work.
  const idle = (spokeAt: number) =>
    one(mkSession({ state: "idle", lastActivity: spokeAt, task: mkTask({ id: "t1" }) }), spokeAt + 30 * MIN)!;
  assert.equal(idle(60 * MIN).since, 60 * MIN);
  assert.notEqual(idle(0).fingerprint, idle(60 * MIN).fingerprint);
  // Foreman escalates the same text again: a new note, a new row.
  const escalated = (at: number) =>
    one(mkSession({ state: "idle", note: mkNote({ brief: "Approve the migration?", updatedAt: at }) }), at + TH.escalationMs)!;
  assert.deepEqual(escalated(0).facts, escalated(30 * MIN).facts);
  assert.notEqual(escalated(0).fingerprint, escalated(30 * MIN).fingerprint);
  assert.equal(
    one(mkSession({ state: "idle", note: mkNote({ brief: "Approve?", updatedAt: 0 }) }), TH.escalationMs)!.fingerprint,
    one(mkSession({ state: "idle", note: mkNote({ brief: "Approve?", updatedAt: 0 }) }), 60 * MIN)!.fingerprint,
  );
});

test("stallStillAppliesToSession shares detectStall's clearing rules across every stall kind", () => {
  const idleBase = mkSession({ state: "idle", firstSeen: 1000, lastActivity: null, note: mkNote({ updatedAt: 100 }) });
  const escalated = one(idleBase, 100 + TH.escalationMs)!;
  assert.equal(escalated.kind, "escalated");

  // Escalations stay valid while idle with null lastActivity (even when firstSeen > note.updatedAt).
  assert.equal(stallStillAppliesToSession(escalated, idleBase), true);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, lastActivity: 100 }), true);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, lastActivity: 101 }), false);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, state: "working" }), false);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, state: "starting" }), false);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, note: mkNote({ disposition: "answered", updatedAt: 100 }) }), false);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, state: "exited" }), false);
  assert.equal(stallStillAppliesToSession(escalated, { ...idleBase, state: "stopping" }), false);
  assert.equal(stallStillAppliesToSession(escalated, {
    ...idleBase,
    pause: { reason: "operator", phase: "frozen", since: 200, interrupted: null, stopped: true },
  }), false);

  // Silent-working applies only while working/starting with no newer activity.
  const workingBase = mkSession({ state: "working", lastActivity: 100, firstSeen: 100 });
  const silent = one(workingBase, 100 + TH.workingMs)!;
  assert.equal(silent.kind, "silent-working");
  assert.equal(stallStillAppliesToSession(silent, workingBase), true);
  assert.equal(stallStillAppliesToSession(silent, { ...workingBase, state: "starting" }), true);
  assert.equal(stallStillAppliesToSession(silent, { ...workingBase, state: "idle" }), false);
  assert.equal(stallStillAppliesToSession(silent, { ...workingBase, lastActivity: 101 }), false);

  // Idle stalls clear on working, starting, active declared wait, blocker, or activity past `since`.
  const taskIdle = mkSession({ state: "idle", lastActivity: 100, firstSeen: 100, task: mkTask({ id: "t1" }) });
  const unfinished = one(taskIdle, 100 + TH.unfinishedMs)!;
  assert.equal(unfinished.kind, "unfinished-work");
  assert.equal(stallStillAppliesToSession(unfinished, taskIdle), true);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, state: "working" }), false);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, state: "starting" }), false);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, lastActivity: 101 }), false);
  const awaiting = {
    id: "wait-1", what: "CI checks", wakeSource: "monitor" as const,
    startedAt: 100, updatedAt: 100, expectedBy: 500, referenceUrl: null, details: null,
  };
  const blocker = {
    id: "blk-1", kind: "dependency" as const, reason: "Needs #1402", waitingOn: "Platform",
    resumeWhen: "#1402 merges", details: null, referenceUrl: null,
    startedAt: 100, updatedAt: 100, checkedAt: null, reply: null,
  };
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, awaiting }, 499), false);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, awaiting }, 500), true);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, blocker }, 500), false);
  assert.equal(stallStillAppliesToSession(unfinished, { ...taskIdle, blocker: null }, 500), true);
  const parked = one(mkSession({ state: "idle", lastActivity: 100, firstSeen: 100 }), 100 + TH.unfinishedMs, TH, [mkRun()])!;
  assert.equal(parked.kind, "workflow-parked");
  assert.equal(stallStillAppliesToSession(parked, { ...taskIdle, awaiting }, 499), false);
  assert.equal(stallStillAppliesToSession(parked, { ...taskIdle, awaiting }, 500), true);
  assert.equal(stallStillAppliesToSession(parked, { ...taskIdle, blocker }, 500), false);
  assert.equal(stallStillAppliesToSession(parked, { ...taskIdle, blocker: null }, 500), true);
});

test("a parked run hands its own stall to workflow attention without hiding another run", () => {
  const session = mkSession({ state: "idle", lastActivity: 0 });
  const run = mkRun({ attention: { need: "owed", cause: "Resubmit", stopKey: "stop", since: 1 } });
  assert.equal(one(session, TH.unfinishedMs, TH, [run]), null);
  assert.equal(one(session, TH.unfinishedMs, TH, [run, mkRun({ id: "other" })])?.workflowRunId, "other");
});
