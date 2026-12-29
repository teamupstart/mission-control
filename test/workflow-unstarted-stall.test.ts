import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STALL_THRESHOLDS,
  detectStall,
  detectStalls,
  NO_UNPUSHED,
  stallStillAppliesToSession,
  type UnstartedBySession,
  type WorkflowUnstartedFacts,
} from "../src/shared/stall.ts";
import { detectAlerts, stuckAlert } from "../src/shared/alerts.ts";
import type { Session } from "../src/shared/types.ts";
import { workflowUnstartedCauseText } from "../src/shared/workflow-unstarted.ts";

// The `workflow-unstarted` stall: drawn from the daemon's projection, it is the session's one row,
// ahead of the generic unfinished-work rule, and it alerts once per intent episode.

const MIN = 60_000;
const TH = DEFAULT_STALL_THRESHOLDS;
const COMPLETED = 1_000 * MIN;

function session(over: Partial<Session> = {}): Session {
  return {
    blocker: null,
    awaiting: null,
    id: "s",
    agent: "claude",
    name: "sess",
    runtime: "terminal",
    foremanInvite: "dispatch",
    nameSource: "process",
    state: "idle",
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
    instrumented: false,
    stateConfirmed: false,
    hooksSeen: true,
    activity: null,
    startedAt: null,
    firstSeen: 0,
    lastSeen: 0,
    lastActivity: COMPLETED,
    pendingReviews: 0, openQuestions: 0,
    task: {
      id: "t",
      title: "Ship it",
      status: "running",
      kind: "ship",
    } as Session["task"],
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
    workCycle: { logicalKey: "k", generation: 2, active: false, completedAt: COMPLETED, updatedAt: COMPLETED },
    ...over,
  };
}

function facts(over: Partial<WorkflowUnstartedFacts> = {}): WorkflowUnstartedFacts {
  return {
    bindingId: "b1",
    workflowVersionId: "v1",
    workflowName: "No-Mistakes Review",
    workflowVersion: 8,
    episodeKey: "intent:1:3",
    generation: 2,
    cause: "artifact_only",
    mode: "notice",
    dueAt: null,
    heldAt: null,
    refusal: null,
    refusalCode: null,
    objective: "Ship the fix",
    foremanRunning: true,
    completedAt: COMPLETED,
    ...over,
  };
}

const projected = (f: WorkflowUnstartedFacts = facts(), id = "s"): UnstartedBySession => new Map([[id, f]]);

test("the projection becomes a Stuck row naming the workflow and the cause, after the quiet window", () => {
  const s = session();
  assert.equal(detectStall(s, [s], [], NO_UNPUSHED, COMPLETED + TH.unfinishedMs - 1, TH, projected()), null,
    "the row appeared before the unfinished-work window");
  const st = detectStall(s, [s], [], NO_UNPUSHED, COMPLETED + TH.unfinishedMs, TH, projected());
  assert.equal(st?.kind, "workflow-unstarted");
  assert.equal(st?.since, COMPLETED);
  assert.equal(st?.reason, `No-Mistakes Review v8 has not started: ${workflowUnstartedCauseText("artifact_only")}`);
  assert.equal(st?.facts?.kind, "workflow-unstarted");
  assert.equal(st?.facts?.kind === "workflow-unstarted" ? st.facts.episodeKey : null, "intent:1:3");
});

test("it is the session's one row: it precedes unfinished-work and needs no hooks", () => {
  // Uninstrumented: the silence rules cannot fire, and a running task would read as unfinished
  // work. The unstarted row is the more specific cause.
  const s = session({ instrumented: true, stateConfirmed: true });
  const now = COMPLETED + TH.unfinishedMs * 2;
  assert.equal(detectStall(s, [s], [], NO_UNPUSHED, now, TH)?.kind, "unfinished-work");
  assert.equal(detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected())?.kind, "workflow-unstarted");
  const quiet = session();
  assert.equal(detectStall(quiet, [quiet], [], NO_UNPUSHED, now, TH, projected())?.kind, "workflow-unstarted");
  const stalls = detectStalls([s], [], NO_UNPUSHED, now, TH, projected());
  assert.deepEqual(stalls.map((st) => st.kind), ["workflow-unstarted"]);
});

test("a working session draws no row, and a stale row stops applying once work resumes", () => {
  const now = COMPLETED + TH.unfinishedMs;
  const working = session({ state: "working" });
  assert.equal(detectStall(working, [working], [], NO_UNPUSHED, now, TH, projected())?.kind ?? null, null);
  const idle = session();
  const st = detectStall(idle, [idle], [], NO_UNPUSHED, now, TH, projected())!;
  assert.equal(stallStillAppliesToSession(st, idle), true);
  assert.equal(stallStillAppliesToSession(st, working), false);
  const nextCycle = session({ workCycle: { ...idle.workCycle!, generation: 3 } });
  assert.equal(stallStillAppliesToSession(st, nextCycle), false, "a new generation kept the old row");
  const active = session({ workCycle: { ...idle.workCycle!, active: true } });
  assert.equal(stallStillAppliesToSession(st, active), false);
  const awaiting = {
    id: "wait-1", what: "CI checks", wakeSource: "monitor" as const,
    startedAt: COMPLETED, updatedAt: COMPLETED, expectedBy: now + MIN, referenceUrl: null, details: null,
  };
  const blocker = {
    id: "blk-1", kind: "dependency" as const, reason: "Waiting on API", waitingOn: "Platform",
    resumeWhen: "API is live", details: null, referenceUrl: null,
    startedAt: COMPLETED, updatedAt: COMPLETED, checkedAt: null, reply: null,
  };
  assert.equal(stallStillAppliesToSession(st, session({ awaiting }), now + MIN - 1), false);
  assert.equal(stallStillAppliesToSession(st, session({ awaiting }), now + MIN), true);
  assert.equal(stallStillAppliesToSession(st, session({ blocker }), now + MIN), false);
  assert.equal(stallStillAppliesToSession(st, session({ blocker: null }), now + MIN), true);
});

test("the fingerprint is stable across the episode and changes with it", () => {
  const s = session();
  const now = COMPLETED + TH.unfinishedMs;
  const first = detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected())!;
  const later = detectStall(s, [s], [], NO_UNPUSHED, now + 30 * MIN, TH, projected(facts({ refusal: "x", heldAt: 9 })))!;
  assert.equal(first.fingerprint, later.fingerprint, "elapsed time or a refusal moved the fingerprint");
  const next = detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected(facts({ episodeKey: "intent:2:4" })))!;
  assert.notEqual(next.fingerprint, first.fingerprint);
});

test("one away alert per episode, with an id that names the episode", () => {
  const s = session();
  const now = COMPLETED + TH.unfinishedMs;
  const st = detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected())!;
  const scope = (stalls: typeof st[]) => ({ sessions: [s], tasks: [], stalls });
  const fired = detectAlerts(scope([]), scope([st])).filter((a) => a.kind === "stuck");
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.id, "stuck:s:workflow-unstarted:b1:intent:1:3");
  assert.equal(stuckAlert(st, [s]).id, fired[0]!.id);
  const again = detectStall(s, [s], [], NO_UNPUSHED, now + 10 * MIN, TH, projected())!;
  assert.deepEqual(detectAlerts(scope([st]), scope([again])).filter((a) => a.kind === "stuck"), [],
    "the same episode alerted twice");
  const nextEpisode = detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected(facts({ episodeKey: "intent:2:4" })))!;
  const refired = detectAlerts(scope([st]), scope([nextEpisode])).filter((a) => a.kind === "stuck");
  assert.equal(refired.length, 1, "a new episode did not alert");
  assert.notEqual(refired[0]!.id, fired[0]!.id);
  const causeChanged = detectStall(s, [s], [], NO_UNPUSHED, now, TH, projected(facts({ cause: "human_ended" })))!;
  assert.deepEqual(detectAlerts(scope([st]), scope([causeChanged])).filter((a) => a.kind === "stuck"), [],
    "a cause change inside one episode alerted again");
});
