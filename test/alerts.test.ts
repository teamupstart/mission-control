import { test } from "node:test";
import { mkTask as baseTask } from "./helpers/session-fixture.ts";
import assert from "node:assert/strict";
import {
  batchSeverity,
  bufferable,
  deliverable,
  detectAlerts,
  digestLine,
  heldForAway,
  heldReportStillDue,
  reportStillOwed,
  hasReportable,
  shouldDeliver,
  summarizeAlerts,
  withKnownStalls,
  workflowAlertDelivered,
  type Alert,
  type AlertScope,
  type NotifySwitches,
} from "../src/shared/alerts.ts";
import type { ReportItem } from "../src/shared/reports.ts";
import { mkReport } from "./helpers/report-fixture.ts";
import type { Stall } from "../src/shared/stall.ts";
import { chimeGate } from "../src/web/lib/chime.ts";
import type {
  ReviewItem,
  Session,
  SessionQueueSummary,
  SessionState,
  Task,
  TaskSummary,
} from "../src/shared/types.ts";
import type { PipelineCommission } from "../src/shared/pipeline.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";

function mkSession(over: Partial<Session> = {}): Session {
  return {
    blocker: null,
    awaiting: null,
    id: "s",
    agent: "claude",
    name: "sess",
    runtime: "terminal",
    // Alerts are the operator's, not Foreman's: a plainly discovered session raises them too.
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
    note: null, cost: null, goal: null,
    queue: null,
    pendingTurns: [],
    orphanedQueue: null,
    inspector: null,
    pipeline: null,
    paneDialog: null,
    ...over,
  };
}

/** The shared task fixture with this file's defaults on top. */
const mkTask = (over: Partial<Task> = {}): Task =>
  baseTask({ id: "t", intent: "do", status: "running", createdAt: 0, updatedAt: 0, ...over });

const scope = (
  sessions: Session[],
  tasks: Task[] = [],
  stalls: Stall[] = [],
  workflowRuns: WorkflowRunSummary[] = [],
): AlertScope => ({
  sessions,
  tasks,
  stalls,
  workflowRuns,
});

function workflowRun(over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: "workflow-run",
    bindingId: "binding",
    workflowId: "workflow",
    workflowName: "Review flow",
    workflowVersion: 1,
    sessionId: "session",
    noteKey: "note",
    status: "running",
    phase: "persona_review",
    round: 1,
    maxRepairRounds: 5,
    activePersonaNames: [],
    failedPersonaCount: 0,
    bypassedPersonaReview: false,
    gate: "none",
    gatePrNumber: null,
    gateHeadShort: null,
    reviewPosture: null,
    uncertainDeliveryCount: 0,
    refusedDeliveryCount: 0,
    updatedAt: 1,
    ...over,
  };
}

function pipelineCommission(over: Partial<PipelineCommission> = {}): PipelineCommission {
  return {
    id: "commission-1",
    taskId: "t1",
    provider: "ai-conductor",
    repoRoot: "/repo/demo",
    correlationId: "commission-1",
    lifecycle: "authoring",
    attempts: [],
    activeAttempt: 1,
    steps: [],
    currentStep: null,
    tier: null,
    track: null,
    project: null,
    authoringWorktree: null,
    authoringBranch: null,
    planSlug: null,
    handoff: null,
    linkedRun: null,
    blocker: null,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

test("a session entering awaiting_input alerts once (attention), then stays quiet", () => {
  const working = mkSession({ id: "a", state: "working" });
  const waiting = mkSession({ id: "a", state: "awaiting_input" });

  const first = detectAlerts(scope([working]), scope([waiting]));
  assert.equal(first.length, 1);
  assert.equal(first[0]?.kind, "needs-input");
  assert.equal(first[0]?.severity, "attention");
  assert.equal(first[0]?.body, "needs input");

  // Same state on the next tick -> no repeat.
  assert.equal(detectAlerts(scope([waiting]), scope([waiting])).length, 0);
});

test("a new pending review alerts as a review", () => {
  const idle = mkSession({ id: "a", state: "idle" });
  const review = mkSession({ id: "a", state: "idle", pendingReviews: 2 });
  const r = detectAlerts(scope([idle]), scope([review]));
  assert.equal(r[0]?.kind, "review");
  assert.equal(r[0]?.body, "2 to review");
});

test("a new question alerts even while another review is pending, without repeating on updates or answers", () => {
  const waiting = mkSession({ id: "a", state: "working", pendingReviews: 1 });
  const question = { ...waiting, pendingReviews: 2 };
  const alerts = detectAlerts(scope([waiting]), scope([question])).filter(deliverable);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.kind, "review");
  assert.equal(alerts[0]?.body, "2 to review");
  assert.deepEqual(detectAlerts(scope([question]), scope([{ ...question, activity: "still waiting" }])), []);
  assert.deepEqual(detectAlerts(scope([question]), scope([waiting])), []);
});

test("review notifications name the latest pending question, not an older or resolved review", () => {
  const review = (over: Partial<ReviewItem>): ReviewItem => ({
    id: "old", sessionId: "a", kind: "diff", title: "Review the migration", body: "private patch",
    status: "pending", response: null, createdAt: 1, resolvedAt: null, ...over,
  });
  const before = scope([mkSession({ id: "a", pendingReviews: 1 })]);
  const after: AlertScope = {
    ...scope([mkSession({ id: "a", pendingReviews: 2 })]),
    reviews: [
      review({ id: "new", kind: "input", title: "Short heading", body: "Should we include\n the migration?", createdAt: 2 }),
      review({}),
      review({ id: "resolved", body: "Already answered", status: "answered", createdAt: 3 }),
      review({ id: "other", sessionId: "other", createdAt: 4 }),
    ],
  };
  const alert = detectAlerts(before, after).find((a) => a.kind === "review")!;
  assert.match(alert.title, /needs your answer$/);
  assert.equal(alert.body, "Should we include the migration?");
  assert.match(summarizeAlerts([alert]), /Should we include the migration\?/);

  after.reviews = [review({})];
  const diff = detectAlerts(before, after).find((a) => a.kind === "review")!;
  assert.match(diff.title, /needs review$/);
  assert.equal(diff.body, "Review the migration", "a diff's raw patch must not become notification prose");

  after.reviews = [review({ kind: "input", body: "x".repeat(300) })];
  assert.equal(detectAlerts(before, after).find((a) => a.kind === "review")!.body.length, 240);
});

test("a menu appearing alerts, even with no hooks to report it", () => {
  // The gap: `awaiting_input` is hook-reported, so the uninstrumented session a pane
  // dialog is the ONLY evidence for got a correct board badge and no notification - the
  // most definitively blocked session on the board, silent to someone away from it.
  const menu = { options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }], highlighted: 1 };
  const quiet = mkSession({ id: "a", state: "idle" });
  const parked = mkSession({ id: "a", state: "idle", paneDialog: menu });

  const r = detectAlerts(scope([quiet]), scope([parked]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "needs-input");
  assert.equal(r[0]?.severity, "attention");
  assert.equal(r[0]?.body, "2 options to pick from");

  // Edge-triggered: the same menu still up next tick is not news.
  assert.equal(detectAlerts(scope([parked]), scope([parked])).length, 0);

  // Nor is the cursor moving in the terminal - that is the same question, read again.
  const moved = mkSession({ id: "a", state: "idle", paneDialog: { ...menu, highlighted: 2 } });
  assert.equal(detectAlerts(scope([parked]), scope([moved])).length, 0);
});

test("a menu replaced by a DIFFERENT one with no observed gap still alerts", () => {
  // Answering a permission prompt only for the next one to open inside the same 1.5s poll
  // leaves a menu on both sides of the transition. Edge-triggering on presence reads that
  // as "still parked" and never announces the new question, so the tightening is onto
  // identity: prompt plus rows.
  const first = mkSession({
    id: "a",
    state: "idle",
    inspector: null,
    paneDialog: { prompt: "Run npm test?", options: [{ number: 1, label: "Yes" }], highlighted: 1 },
  });
  const second = mkSession({
    id: "a",
    state: "idle",
    inspector: null,
    paneDialog: {
      prompt: "Which database?",
      options: [{ number: 1, label: "Postgres" }, { number: 2, label: "SQLite" }],
      highlighted: 1,
    },
  });
  const r = detectAlerts(scope([first]), scope([second]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "needs-input");
  assert.equal(r[0]?.body, "2 options to pick from");
});

test("a promoted driver request alerts when its visible shape is unchanged", () => {
  const menu = {
    source: "driver" as const,
    kind: "question" as const,
    prompt: "Choose one",
    options: [{ number: 1, label: "Yes" }],
    highlighted: 0,
  };
  const first = mkSession({
    id: "a",
    state: "idle",
    runtime: "sdk",
    paneDialog: { ...menu, requestId: "request-one" },
  });
  const second = mkSession({
    id: "a",
    state: "idle",
    runtime: "sdk",
    paneDialog: { ...menu, requestId: "request-two" },
  });
  const r = detectAlerts(scope([first]), scope([second]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "needs-input");
});

test("a menu opening on a session with reviews waiting announces the MENU", () => {
  // `needsYouReason` puts an open review first - correct for triage, where a review is the
  // more specific ask. An alert is the other question: what just happened. Routing the
  // body through it made the one toast the human gets say "to review" about a menu, and
  // the review alert can't correct that (the pending count has not risen).
  const menu = { options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }], highlighted: 1 };
  const reviewing = mkSession({ id: "a", state: "idle", pendingReviews: 3 });
  const parked = mkSession({ id: "a", state: "idle", pendingReviews: 3, paneDialog: menu });

  const r = detectAlerts(scope([reviewing]), scope([parked]));
  const input = r.filter((a) => a.kind === "needs-input");
  assert.equal(input.length, 1);
  assert.equal(input[0]?.body, "2 options to pick from");
});

test("one blocked session is one alert, however many ways it says so", () => {
  // An instrumented session hits both paths on the same tick - the Notification hook
  // flips the state as the pane capture reads the menu - and two toasts for one prompt
  // is how an alert stream teaches people to ignore it.
  const menu = { options: [{ number: 1, label: "Yes" }], highlighted: 1 };
  const working = mkSession({ id: "a", state: "working" });
  const both = mkSession({ id: "a", state: "awaiting_input", paneDialog: menu });
  const r = detectAlerts(scope([working]), scope([both]));
  assert.equal(r.filter((a) => a.kind === "needs-input").length, 1);
});

test("a menu left on an exited session's screen alerts nobody", () => {
  const menu = { options: [{ number: 1, label: "Yes" }], highlighted: 1 };
  const live = mkSession({ id: "a", state: "working" });
  const dead = mkSession({ id: "a", state: "exited", paneDialog: menu });
  assert.equal(detectAlerts(scope([live]), scope([dead])).length, 0);
});

test("a session entering awaiting_review alerts too (needs a decision)", () => {
  const working = mkSession({ id: "a", state: "working" });
  const review = mkSession({ id: "a", state: "awaiting_review" });
  const r = detectAlerts(scope([working]), scope([review]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "needs-input");
  assert.equal(r[0]?.body, "needs review");
});

test("a review landing on an already-waiting session still alerts (stacked causes)", () => {
  const waiting = mkSession({ id: "a", state: "awaiting_input", pendingReviews: 0 });
  const plusReview = mkSession({ id: "a", state: "awaiting_input", pendingReviews: 1 });
  const r = detectAlerts(scope([waiting]), scope([plusReview]));
  // Still awaiting input (no new input alert), but a fresh review alert fires.
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "review");
  assert.equal(r[0]?.body, "to review");
});

test("a task reaching failed alerts (attention) in any mode", () => {
  const running = mkTask({ id: "t1", status: "running" });
  const failed = mkTask({ id: "t1", status: "failed", error: "boom" });
  const r = detectAlerts(scope([], [running]), scope([], [failed]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "task-failed");
  assert.equal(r[0]?.body, "boom");
});

test("idle + task-done are always DETECTED, as info - delivery decides who hears them", () => {
  // These used to be gated on an `afk` flag, which made away mode louder than
  // being at the desk. Detection is now unconditional and the severity carries
  // the meaning: info is digest material, never an interruption.
  const busy = mkSession({ id: "a", state: "working" });
  const idle = mkSession({ id: "a", state: "idle" });
  const running = mkTask({ id: "t1", status: "running" });
  const done = mkTask({ id: "t1", status: "done", outcome: "shipped" });

  const r = detectAlerts(scope([busy], [running]), scope([idle], [done]));
  assert.deepEqual(r.map((a) => a.kind).sort(), ["idle", "task-done"]);
  assert.ok(r.every((a) => a.severity === "info"));
  // ...and none of them is deliverable, at the desk or away.
  assert.equal(r.filter(deliverable).length, 0);
});

test("Pipeline attention replaces idle and task outcome alerts for the same work", () => {
  const taskSummary: TaskSummary = {
    id: "t1",
    title: "Pipeline task",
    fullTitle: "Pipeline task",
    kind: "pipeline",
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
  };
  const before = scope(
    [mkSession({ id: "pipeline-host", state: "working", task: taskSummary })],
    [mkTask({ id: "t1", status: "running", repoRoot: "/repo/demo" })],
  );
  before.pipelineCommissions = [pipelineCommission()];
  const after = scope(
    [mkSession({ id: "pipeline-host", state: "idle", task: { ...taskSummary, status: "done" } })],
    [mkTask({ id: "t1", status: "done", repoRoot: "/repo/demo" })],
  );
  after.pipelineCommissions = [pipelineCommission({
    lifecycle: "failed",
    failure: {
      error: "provider failed",
      class: "provider",
      code: "provider_failed",
      summary: "Provider failed",
      retryable: false,
      remedy: null,
      diagnostic: null,
    },
  })];

  const alerts = detectAlerts(before, after);
  assert.deepEqual(alerts.map((alert) => alert.kind), ["pipeline"]);
  assert.equal(alerts[0]?.severity, "attention");
  assert.match(alerts[0]?.title ?? "", /Task completed before Pipeline/);
});


test("summarizeAlerts lists titles and caps the overflow", () => {
  const a = (title: string): Alert => ({
    id: title, kind: "needs-input", title, body: "", sessionId: null, severity: "attention",
  });
  assert.equal(summarizeAlerts([a("one")]), "one");
  assert.equal(summarizeAlerts([a("one"), a("two")]), "one · two");
  assert.equal(
    summarizeAlerts([a("one"), a("two"), a("three"), a("four"), a("five")]),
    "one · two · three · +2 more",
  );
});

test("batchSeverity is attention if any alert is attention, else info", () => {
  const a = (severity: Alert["severity"]): Alert => ({
    id: "x", kind: "idle", title: "", body: "", sessionId: null, severity,
  });
  assert.equal(batchSeverity([a("info"), a("attention"), a("info")]), "attention");
  assert.equal(batchSeverity([a("info"), a("info")]), "info");
  assert.equal(batchSeverity([]), "info");
});

test("hasReportable is false for an empty/all-exited scope, true when there's activity", () => {
  assert.equal(hasReportable(scope([])), false);
  assert.equal(hasReportable(scope([mkSession({ state: "exited" })])), false);
  assert.equal(hasReportable(scope([mkSession({ state: "idle" })])), true);
  assert.equal(hasReportable(scope([], [mkTask({ status: "backlog" })])), true);
  assert.equal(hasReportable(scope([], [mkTask({ status: "done" })])), false);
});

test("hasReportable ignores a healthy Pipeline commission with no attention", () => {
  const healthy = scope([], [mkTask({ id: "t1", status: "running", repoRoot: "/repo/demo" })]);
  healthy.pipelineCommissions = [pipelineCommission()];

  assert.equal(hasReportable(healthy), false);
  assert.equal(digestLine(healthy), "0 need you · 0 working · 0 idle");
});

test("chimeGate rate-limits, but lets an urgent tone cut through a recent info chime", () => {
  // Outside the window: always play.
  assert.equal(chimeGate(2000, 0, "info", "info"), true);
  // Within the window, same/low severity: suppressed.
  assert.equal(chimeGate(400, 0, "info", "info"), false);
  assert.equal(chimeGate(400, 0, "info", "attention"), false);
  assert.equal(chimeGate(400, 0, "attention", "attention"), false);
  // Within the window, urgent after a trivial chime: cuts through.
  assert.equal(chimeGate(400, 0, "attention", "info"), true);
});

test("digestLine counts sessions by bucket and includes backlog tasks", () => {
  const line = digestLine(
    scope(
      [
        mkSession({ id: "1", state: "awaiting_input" }),
        mkSession({ id: "2", state: "working" }),
        mkSession({ id: "3", state: "working" }),
        mkSession({ id: "4", state: "idle" }),
      ],
      [mkTask({ id: "q", status: "backlog" })],
    ),
  );
  assert.equal(line, "1 need you · 2 working · 1 idle · 1 in backlog");
});

// ---- the work queue's two causes ----

function mkQueue(over: Partial<SessionQueueSummary> = {}): SessionQueueSummary {
  return {
    openCount: 1,
    totalCount: 1,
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

test("an item escalating alerts once, and a SECOND escalation alerts again", () => {
  // Edge-triggered on the COUNT rising rather than on `escalatedCount > 0`: the
  // latter would re-fire on every tick for the life of the row, and a queue that is
  // driving a batch will sit with a finished escalation in it for a long time.
  const before = mkSession({ id: "a", queue: mkQueue() });
  const stuck = mkSession({ id: "a", queue: mkQueue({ escalatedCount: 1 }) });

  const first = detectAlerts(scope([before]), scope([stuck]));
  assert.equal(first.length, 1);
  assert.equal(first[0]?.kind, "foreman");
  assert.equal(first[0]?.id, "queue:a");
  assert.equal(first[0]?.severity, "attention");

  // Same count next tick -> quiet.
  assert.equal(detectAlerts(scope([stuck]), scope([stuck])).length, 0);

  // A second item escalating is a second thing needing you, so it speaks again.
  const worse = mkSession({ id: "a", queue: mkQueue({ escalatedCount: 2 }) });
  assert.equal(detectAlerts(scope([stuck]), scope([worse])).length, 1);
});

test("a queue's first sight with an escalation already in it still alerts", () => {
  // The same first-sight convention the sibling `review:` alert uses: a session that
  // appears (or that the panel sees for the first time) already needing you must not
  // be silently swallowed just because there is no `before` to compare against.
  const stuck = mkSession({ id: "a", queue: mkQueue({ escalatedCount: 1 }) });
  const r = detectAlerts(scope([]), scope([stuck]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.id, "queue:a");
});

test("the drain-time wrap-up ask alerts once per drain", () => {
  // Once per DRAIN, not once ever: the ask is edge-detected on its timestamp moving,
  // so a repeat drain (which clears `wrapupAskedAt` back to null when the new items
  // are queued, then stamps a fresh one) speaks again while a re-render does not.
  const draining = mkSession({ id: "a", queue: mkQueue({ openCount: 0, drained: true }) });
  const asked = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, drained: true, wrapupAskedAt: 123 }),
  });

  const r = detectAlerts(scope([draining]), scope([asked]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.id, "wrapup:a");
  assert.equal(r[0]?.kind, "foreman");

  assert.equal(detectAlerts(scope([asked]), scope([asked])).length, 0);
});

test("an escalation and a wrap-up ask on one tick are two separate alerts", () => {
  // They are different questions - "this item is stuck" and "the batch is done, ship
  // it?" - so neither may swallow the other.
  const before = mkSession({ id: "a", queue: mkQueue() });
  const both = mkSession({
    id: "a",
    queue: mkQueue({ escalatedCount: 1, wrapupAskedAt: 123, drained: true }),
  });
  const r = detectAlerts(scope([before]), scope([both]));
  assert.deepEqual(r.map((a: Alert) => a.id).sort(), ["queue:a", "wrapup:a"]);
});

// ---- stuck (from the daemon's stall detector) ----

const stall = (over: Partial<Stall> = {}): Stall => ({
  sessionId: "a",
  kind: "silent-working",
  forMs: 600_000,
  reason: "working but silent for 10m",
  ...over,
});

test("a newly-stalled session alerts once, as attention", () => {
  const s = mkSession({ id: "a", name: "auth-refactor" });
  const r = detectAlerts(scope([s]), scope([s], [], [stall()]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, "stuck");
  assert.equal(r[0]?.severity, "attention");
  assert.match(r[0]!.title, /auth-refactor looks stuck/);
  assert.equal(r[0]?.body, "working but silent for 10m");
});

test("a cached stall that arrives during a live workflow hold raises no stuck alert", () => {
  const s = mkSession({ id: "a" });
  const prev = scope([s]);
  const next = scope([s], [], [stall({ kind: "unfinished-work" })], [
    workflowRun({ sessionId: s.id, status: "running" }),
  ]);
  assert.equal(detectAlerts(prev, next).some((alert) => alert.kind === "stuck"), false);
});

test("a workflow parked on the stalled session raises a stuck alert linked to that run", () => {
  const s = mkSession({ id: "a", state: "idle" });
  const run = workflowRun({ sessionId: s.id, status: "waiting_for_session" });
  const parked = stall({
    kind: "workflow-parked",
    reason: "idle 20m - Review flow repair round 1 never reopened",
    workflowRunId: run.id,
  });
  const alerts = detectAlerts(scope([s], [], [], [run]), scope([s], [], [parked], [run]));
  const stuck = alerts.filter((alert) => alert.kind === "stuck");
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0]?.sessionId, s.id);
  assert.equal(stuck[0]?.workflowRunId, run.id);
  assert.equal(stuck[0]?.body, parked.reason);
});

test("a parked stall can arrive before its run update, but a newer running update suppresses it", () => {
  const s = mkSession({ id: "a", state: "idle" });
  const run = workflowRun({ sessionId: s.id, status: "running", updatedAt: 10 });
  const parked = stall({ kind: "workflow-parked", since: 0, forMs: 60_000, workflowRunId: run.id });
  const stuck = (runs: WorkflowRunSummary[]) => detectAlerts(
    scope([s], [], [], runs), scope([s], [], [parked], runs),
  ).filter((alert) => alert.kind === "stuck");
  assert.equal(stuck([run])[0]?.workflowRunId, run.id);
  assert.deepEqual(stuck([{ ...run, updatedAt: 60_001 }]), []);
  assert.deepEqual(stuck([run, { ...run, id: "sibling" }]), []);
});

test("a running workflow on another session leaves the stuck alert eligible", () => {
  const s = mkSession({ id: "a", state: "idle" });
  const other = mkSession({ id: "other", state: "idle" });
  const run = workflowRun({ sessionId: other.id, status: "running" });
  const sessions = [s, other];
  const unfinished = stall({ kind: "unfinished-work", reason: "idle 20m with work unfinished" });
  const alerts = detectAlerts(scope(sessions, [], [], [run]), scope(sessions, [], [unfinished], [run]));
  const stuck = alerts.filter((alert) => alert.kind === "stuck");
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0]?.sessionId, s.id);
  assert.equal(stuck[0]?.body, unfinished.reason);
});

test("a stall that PERSISTS does not re-alert every tick", () => {
  // The detector reports a stall as long as it lasts; without edge-triggering this
  // would fire a notification on every poll for as long as the session stayed wedged.
  const s = mkSession({ id: "a" });
  const stalled = scope([s], [], [stall()]);
  assert.equal(detectAlerts(stalled, stalled).length, 0);
});

test("a stall that CHANGES kind alerts again - that is new information", () => {
  const s = mkSession({ id: "a" });
  const quiet = scope([s], [], [stall({ kind: "silent-working" })]);
  const escalated = scope([s], [], [stall({ kind: "escalated", reason: "escalated to you 5m ago" })]);
  const r = detectAlerts(quiet, escalated);
  assert.deepEqual(r.map((a: Alert) => a.kind), ["stuck"]);
  assert.equal(r[0]?.body, "escalated to you 5m ago");
});

test("a stall that RESOLVES alerts nothing", () => {
  const s = mkSession({ id: "a" });
  assert.equal(detectAlerts(scope([s], [], [stall()]), scope([s])).length, 0);
});

test("stuck alerts break through while away - they are attention, not digest material", () => {
  const s = mkSession({ id: "a" });
  const r = detectAlerts(scope([s]), scope([s], [], [stall()]));
  assert.equal(r.filter(deliverable).length, 1);
  assert.equal(r.filter(bufferable).length, 0);
});

// ---- stalls arriving after the snapshot (the notifier's baseline) ----
//
// Stalls are polled on their own channel, so they can land either side of the SSE
// snapshot the rest of the scope arrives in. These pin the property that ordering
// cannot change what you hear: a session stuck BEFORE the page loaded is never
// announced, and one that goes stuck after it is announced exactly once.

test("a session already stuck when the page loads alerts ZERO times", () => {
  // The race this rules out: snapshot first, so the baseline is captured with no
  // stalls, then the stalls fetch resolves and every pre-existing stall reads as new.
  const s = mkSession({ id: "a" });
  const snapshotOnly: AlertScope = { sessions: [s], tasks: [] }; // stalls not read yet
  const withStalls = scope([s], [], [stall()]);
  const r = detectAlerts(withKnownStalls(snapshotOnly, withStalls), withStalls);
  assert.equal(r.length, 0);
});

test("a stall that BEGINS after the first read still alerts exactly once", () => {
  const s = mkSession({ id: "a" });
  const quiet = scope([s], [], []); // read, and nothing was stuck
  const stuck = scope([s], [], [stall()]);
  assert.equal(detectAlerts(withKnownStalls(quiet, stuck), stuck).length, 1);
  assert.equal(detectAlerts(withKnownStalls(stuck, stuck), stuck).length, 0);
});

test("read-and-empty is not the same as never-read", () => {
  // The distinction the whole guard rests on: [] is knowledge, undefined is not.
  const s = mkSession({ id: "a" });
  const stuck = scope([s], [], [stall()]);
  assert.deepEqual(withKnownStalls({ sessions: [s], tasks: [] }, stuck).stalls, stuck.stalls);
  assert.deepEqual(withKnownStalls(scope([s], [], []), stuck).stalls, []);
});

test("a baseline that never read stalls is left alone when the next scope hasn't either", () => {
  const s = mkSession({ id: "a" });
  const bare: AlertScope = { sessions: [s], tasks: [] };
  assert.equal(withKnownStalls(bare, bare).stalls, undefined);
});

test("a scope with no stalls omits the field rather than guessing", () => {
  // Nothing but the daemon can compute stalls - sessionEqual keeps lastActivity off
  // the wire - so a scope built before the client's read of them lands carries none.
  const s = mkSession({ id: "a" });
  const noStalls: AlertScope = { sessions: [s], tasks: [] };
  assert.equal(detectAlerts(noStalls, noStalls).length, 0);
});

test("deliverable and bufferable partition a batch exactly", () => {
  const busy = mkSession({ id: "a", state: "working" });
  const idle = mkSession({ id: "a", state: "idle" });
  const waiting = mkSession({ id: "b", state: "awaiting_input" });
  const r = detectAlerts(scope([busy, mkSession({ id: "b", state: "working" })]), scope([idle, waiting]));
  assert.equal(r.filter(deliverable).length + r.filter(bufferable).length, r.length);
  assert.deepEqual(r.filter(deliverable).map((a: Alert) => a.kind), ["needs-input"]);
  assert.deepEqual(r.filter(bufferable).map((a: Alert) => a.kind), ["idle"]);
});

test("digestLine counts stalled sessions", () => {
  const s = mkSession({ id: "a", state: "working" });
  assert.match(digestLine(scope([s], [], [stall()])), /1 stuck/);
  assert.doesNotMatch(digestLine(scope([s])), /stuck/);
});

test("an idle alert carries no redundant body when the activity is just 'idle'", () => {
  // The Stop hook sets activity to the literal string "idle", so using it
  // unconditionally produced "X went idle - idle" - noise in the digest, and
  // enough to make the digest model report that nothing had happened.
  const busy = mkSession({ id: "a", state: "working" });
  const stopped = mkSession({ id: "a", state: "idle", activity: "idle" });
  assert.equal(detectAlerts(scope([busy]), scope([stopped]))[0]?.body, "");

  // A real last-activity line still rides along, because that DOES add something.
  const withWork = mkSession({ id: "a", state: "idle", activity: "npm test done" });
  assert.equal(detectAlerts(scope([busy]), scope([withWork]))[0]?.body, "npm test done");
});

test("a RE-ARMED prompted wrap-up alerts again, though the ask was never null", () => {
  // The regression this pins. The prompted trigger re-stamps `wrapupAskedAt` over an
  // already-set value - only the drain path passes back through null, because
  // `addItem` clears it when new work is queued. Edge-detecting on the timestamp
  // appearing therefore went silent for every prompted episode after the first, which
  // is the mainline case: re-arm requires a NEW HUMAN PROMPT, so the human does more
  // work, Foreman decides it is shippable, and nothing says so.
  const answered = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, totalCount: 0, wrapupAskedAt: 100, wrapupAnswered: true }),
  });
  const reArmed = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, totalCount: 0, wrapupAskedAt: 200, wrapupAnswered: false }),
  });

  const r = detectAlerts(scope([answered]), scope([reArmed]));
  assert.equal(r.length, 1);
  assert.equal(r[0]?.id, "wrapup:a");
  // ...and it is worded as a prompted wrap-up, not as a queue that drained.
  assert.doesNotMatch(r[0]?.title ?? "", /queue/i);

  // Still edge-triggered: the same episode re-rendered says nothing more.
  assert.equal(detectAlerts(scope([reArmed]), scope([reArmed])).length, 0);
});

test("answering an ask is not itself an alert", () => {
  // The answer lands on the same timestamp, so nothing new was asked. Without the
  // pending check a frame carrying a new ask AND its answer together would announce a
  // question that is already settled.
  const asked = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, totalCount: 0, wrapupAskedAt: 200 }),
  });
  const done = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, totalCount: 0, wrapupAskedAt: 200, wrapupAnswered: true }),
  });
  assert.equal(detectAlerts(scope([asked]), scope([done])).length, 0);

  const fresh = mkSession({
    id: "a",
    queue: mkQueue({ openCount: 0, totalCount: 0, wrapupAskedAt: 300, wrapupAnswered: true }),
  });
  assert.equal(detectAlerts(scope([done]), scope([fresh])).length, 0);
});

test("workflow transitions use the shared edge-triggered alert engine", () => {
  const base = workflowRun();
  const cases: Array<{
    next: WorkflowRunSummary;
    id: string;
    severity: "attention" | "info";
  }> = [
    {
      next: workflowRun({ uncertainDeliveryCount: 1, phase: "delivery_uncertain" }),
      id: "workflow:workflow-run:uncertain",
      severity: "attention",
    },
    {
      next: workflowRun({ status: "failed", phase: "persona_error" }),
      id: "workflow:workflow-run:failed",
      severity: "attention",
    },
    {
      next: workflowRun({ gate: "waiting_pr", phase: "waiting_for_pr" }),
      id: "workflow:workflow-run:missing-pr",
      severity: "attention",
    },
    {
      next: workflowRun({ status: "blocked", gate: "blocked", phase: "inspector_disabled" }),
      id: "workflow:workflow-run:inspector-enablement",
      severity: "attention",
    },
    {
      next: workflowRun({ status: "completed", phase: "complete" }),
      id: "workflow:workflow-run:completed",
      severity: "info",
    },
  ];
  for (const item of cases) {
    const previous = scope([], [], [], [base]);
    const next = scope([], [], [], [item.next]);
    const alerts = detectAlerts(previous, next);
    assert.equal(alerts.length, 1, item.id);
    assert.equal(alerts[0]?.id, item.id);
    assert.equal(alerts[0]?.severity, item.severity);
    assert.equal(alerts[0]?.workflowRunId, "workflow-run");
    assert.deepEqual(detectAlerts(next, next), [], `${item.id} repeated without an edge`);
  }
});

test("PARKING in waiting_for_session is not itself an alert - nothing is owed yet", () => {
  // This transition used to fire `manual-resubmit`, at the one instant it could not be true:
  // the packet has just been prepared and the agent has not read it, so there is nothing to
  // resubmit and no way to know whether there ever will be. The moment a resubmit is
  // genuinely owed is a silence, which the `workflow-parked` stall reports on a clock.
  const parked = workflowRun({ status: "waiting_for_session", phase: "unchanged_evidence" });
  assert.deepEqual(
    detectAlerts(scope([], [], [], [workflowRun()]), scope([], [], [], [parked])),
    [],
  );
});

test("a parked run alerts through the stall detector, deep-linked to the run", () => {
  // The retimed half of the alert above: the daemon's clock said this session went quiet
  // with a run still parked on it, so now there IS something to say - and it names the run,
  // so the notification lands on the control that clears it rather than on the session.
  const session = mkSession({ id: "s1", state: "idle" });
  const parked = workflowRun({ status: "waiting_for_session" });
  const before = scope([session], [], [], [parked]);
  const after = scope([session], [], [{
    sessionId: "s1",
    kind: "workflow-parked",
    forMs: 22 * 60_000,
    reason: "idle 22m - Review repair round 2 never reopened",
    workflowRunId: "workflow-run",
  }], [parked]);
  const alerts = detectAlerts(before, after);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.id, "stuck:s1:workflow-parked");
  assert.equal(alerts[0]?.kind, "stuck");
  assert.equal(alerts[0]?.workflowRunId, "workflow-run");
  assert.equal(alerts[0]?.severity, "attention");
  assert.match(alerts[0]?.body ?? "", /never reopened/);
  // Edge-triggered on (session, kind), so a stall that persists across polls says it once.
  assert.deepEqual(detectAlerts(after, after), []);
});

// ---- names (`inbox` flag): `AlertScope.names` makes a title use the one naming rule ----

const residentNames = [
  { taskId: "t-resident", settings: { identity: { name: "Linter watcher" }, board: { colorId: "teal" } } },
];
const named = (s: Session[], names?: AlertScope["names"]): AlertScope => ({ ...scope(s), ...(names ? { names } : {}) });
const withTask = (id: string, title: string, over: Partial<Session> = {}) => mkSession({
  id: `s-${id}`,
  name: `${id}-session`,
  task: { id, title } as TaskSummary,
  ...over,
});

test("without names an alert title reads exactly as before: task title, then session name", () => {
  const resident = withTask("t-resident", "Watch lint");
  const plain = mkSession({ id: "bare", name: "bare-session" });
  const titles = detectAlerts(
    named([resident, plain]),
    named([{ ...resident, state: "awaiting_input" }, { ...plain, state: "awaiting_input" }]),
  ).map((a) => a.title);
  assert.deepEqual(titles, ["Watch lint needs you", "bare-session needs you"]);
});

test("with names a resident's alert takes its resident name, and others keep task title then session name", () => {
  const resident = withTask("t-resident", "Watch lint");
  const task = withTask("t-plain", "Fix the parser");
  const plain = mkSession({ id: "bare", name: "bare-session" });
  const prev = named([resident, task, plain], residentNames);
  const next = named(
    [resident, task, plain].map((s) => ({ ...s, state: "awaiting_input" as SessionState })),
    residentNames,
  );
  assert.deepEqual(detectAlerts(prev, next).map((a) => a.title), [
    "Linter watcher needs you",
    "Fix the parser needs you",
    "bare-session needs you",
  ]);
});

test("a stall's title names its agent by the same rule as the scope it came from", () => {
  const resident = withTask("t-resident", "Watch lint");
  const stall: Stall = { sessionId: resident.id, kind: "silent-working", forMs: 600_000, reason: "silent for 10m" };
  const off = detectAlerts({ ...named([resident]), stalls: [] }, { ...named([resident]), stalls: [stall] });
  const on = detectAlerts(
    { ...named([resident], residentNames), stalls: [] },
    { ...named([resident], residentNames), stalls: [stall] },
  );
  assert.equal(off[0]?.title, "Watch lint looks stuck");
  assert.equal(on[0]?.title, "Linter watcher looks stuck");
});

// ---- "What notifies you" (`inbox` flag): notify classes, report alerts, delivery ----
//
// Each switch silences only its own kind of item, and only its notification. A report is raised
// once, on its announce stamp, worded by it, and held while away. With the flag off (`notify`
// null) delivery is exactly `deliverable`, so every alert that predates the switches is unchanged.

test("the four kinds of item with a switch carry its class, and no other alert carries one", () => {
  const blocking = detectAlerts(scope([mkSession({ id: "a" })]), scope([mkSession({ id: "a", pendingReviews: 1 })]));
  assert.deepEqual(blocking.map((a) => [a.kind, a.notify]), [["review", "blocking-question"]]);
  const filed = detectAlerts(scope([mkSession({ id: "a" })]), scope([mkSession({ id: "a", openQuestions: 1 })]));
  assert.deepEqual(filed.map((a) => [a.kind, a.notify]), [["review", "filed-question"]]);
  const stuck = detectAlerts(scope([mkSession({ id: "a" })]), scope([mkSession({ id: "a" })], [], [stall()]));
  assert.deepEqual(stuck.map((a) => [a.kind, a.notify]), [["stuck", "stuck"]]);
  const others = detectAlerts(
    scope([mkSession({ id: "a", state: "working" })]),
    scope([mkSession({ id: "a", state: "awaiting_input" })], [mkTask({ id: "t", status: "failed" })]),
  );
  assert.ok(others.length >= 2);
  for (const a of others) assert.equal(a.notify, undefined, `${a.kind} has no switch`);
});

const reportsScope = (reports: ReportItem[] | undefined, extra: Partial<AlertScope> = {}): AlertScope => ({
  ...scope([]),
  ...(reports ? { reports } : {}),
  ...extra,
});
const stamped = (as: "back" | "working", over: Partial<ReportItem> = {}) =>
  mkReport({ id: "r-1", title: "Build failure diagnosed", body: "The cache key ignored the lockfile.", announcedAs: as, announcedAt: 5, author: { key: "resident:steve", name: "Steve", residentProfileId: "steve" }, ...over });

test("a report alerts once, on its stamp, worded by it and named by the name it stored", () => {
  const posted = reportsScope([mkReport({ id: "r-1", author: { key: "resident:steve", name: "Steve", residentProfileId: "steve" } })]);
  // The post itself is not news: the agent is mid-turn, so the wording is not known yet.
  assert.deepEqual(detectAlerts(reportsScope([]), posted), []);
  const back = detectAlerts(posted, reportsScope([stamped("back")]));
  assert.deepEqual(back.map((a) => ({ id: a.id, kind: a.kind, title: a.title, severity: a.severity, notify: a.notify, reportId: a.reportId })), [
    { id: "report:r-1", kind: "report", title: "Steve's back: Build failure diagnosed", severity: "info", notify: "report", reportId: "r-1" },
  ]);
  assert.equal(back[0]!.body, "The cache key ignored the lockfile.");
  assert.equal(back[0]!.agentName, "Steve");
  const working = detectAlerts(posted, reportsScope([stamped("working")]));
  assert.equal(working[0]!.title, "Steve posted a report: Build failure diagnosed");
  // Once: the stamp persisting raises nothing more.
  assert.deepEqual(detectAlerts(reportsScope([stamped("back")]), reportsScope([stamped("back")])), []);
});

test("a report alert uses the current Voice flag and a label change alone never announces it again", () => {
  const author = { key: "session:a", name: "Alice", residentProfileId: null, labels: { spoken: "Alice", fallback: "Check the parser" } };
  const waiting = reportsScope([mkReport({ id: "r-1", author })]);
  const off = reportsScope([stamped("working", { author })], { spokenNames: false });
  const on = { ...off, spokenNames: true };
  assert.equal(detectAlerts(waiting, off)[0]?.agentName, "Check the parser");
  assert.equal(detectAlerts(waiting, on)[0]?.agentName, "Alice");
  assert.deepEqual(detectAlerts(off, on), []);
});

test("a report read or replaced before its stamp, and a session stopping without one, raise nothing", () => {
  const posted = reportsScope([mkReport({ id: "r-1" })]);
  assert.deepEqual(detectAlerts(posted, reportsScope([stamped("back", { readAt: 4, readBy: "mark-read" })])), []);
  assert.deepEqual(detectAlerts(posted, reportsScope([stamped("back", { supersededBy: "r-2" })])), []);
  const stopped = detectAlerts(
    { ...scope([mkSession({ id: "s1", state: "working" })]), reports: [] },
    { ...scope([mkSession({ id: "s1", state: "idle" })]), reports: [] },
  );
  assert.deepEqual(stopped.filter((a) => a.kind === "report"), []);
});

test("reports a scope never read are not news: turning the flag on announces nothing waiting", () => {
  // The flag going on hands the window every report already waiting, stamped long ago.
  assert.deepEqual(detectAlerts(reportsScope(undefined), reportsScope([stamped("back")])), []);
  // Without a read time, a stamped report the previous scope did not hold is never news.
  assert.deepEqual(detectAlerts(reportsScope([]), reportsScope([stamped("back")])), []);
  // With one, a report stamped well before it was already waiting when the flag went on.
  assert.deepEqual(detectAlerts(
    reportsScope(undefined, { takenAt: 60_000 }),
    reportsScope([stamped("back", { createdAt: 5, announcedAt: 10_000 })], { takenAt: 61_000 }),
  ), []);
});

test("two scopes can straddle a post and its stamp: a report newer than the last read is news", () => {
  // The Away watcher reads on a timer, and the dashboard can receive a post and its stamp in one
  // batch when the agent stops right after posting.
  const report = stamped("back", { createdAt: 20_000, announcedAt: 21_000 });
  assert.equal(detectAlerts(reportsScope([], { takenAt: 19_000 }), reportsScope([report], { takenAt: 25_000 })).length, 1);
  // Stamped a moment before the previous scope was built, its event still in flight: still news.
  assert.equal(detectAlerts(reportsScope([], { takenAt: 23_000 }), reportsScope([report], { takenAt: 25_000 })).length, 1);
  // Stamped long before the last read, it was already waiting: its absence meant it was not listed.
  assert.equal(detectAlerts(reportsScope([], { takenAt: 40_000 }), reportsScope([report], { takenAt: 41_000 })).length, 0);
  // The flag went on between the two reads: the earlier one carried no reports at all, and still
  // only the report posted since then is news.
  const old = stamped("back", { id: "r-0", createdAt: 500, announcedAt: 600 });
  assert.deepEqual(
    detectAlerts(reportsScope(undefined, { takenAt: 19_000 }), reportsScope([old, report], { takenAt: 25_000 })).map((a) => a.reportId),
    [report.id],
  );
});

test("turning the flag on announces nothing already waiting, however recently it was stamped", () => {
  // Stamped two seconds before the flag went on: within the in-flight allowance that applies
  // while the flag is on, and still not news, because it was posted before the previous read.
  const recent = stamped("back", { createdAt: 9_000, announcedAt: 18_000 });
  assert.deepEqual(detectAlerts(reportsScope(undefined, { takenAt: 20_000 }), reportsScope([recent], { takenAt: 21_000 })), []);
  // The same stamp while the flag was already on, and the report somehow unheld, is news.
  assert.equal(detectAlerts(reportsScope([], { takenAt: 20_000 }), reportsScope([recent], { takenAt: 21_000 })).length, 1);
  // A report posted after the flag-off read is the only kind a flag flip lets through.
  const posted = stamped("back", { id: "r-9", createdAt: 20_500, announcedAt: 20_800 });
  assert.deepEqual(
    detectAlerts(reportsScope(undefined, { takenAt: 20_000 }), reportsScope([recent, posted], { takenAt: 21_000 })).map((a) => a.reportId),
    ["r-9"],
  );
});

test("shouldDeliver: with the flag off it is exactly deliverable, for every alert and in Away mode", () => {
  const alerts: Alert[] = [
    { id: "a", kind: "needs-input", title: "", body: "", sessionId: null, severity: "attention" },
    { id: "b", kind: "idle", title: "", body: "", sessionId: null, severity: "info" },
    { id: "c", kind: "review", title: "", body: "", sessionId: null, severity: "attention", notify: "blocking-question" },
    { id: "d", kind: "stuck", title: "", body: "", sessionId: null, severity: "attention", notify: "stuck" },
  ];
  for (const a of alerts) {
    for (const away of [false, true]) assert.equal(shouldDeliver(a, null, away), deliverable(a), `${a.kind} away=${away}`);
  }
});

test("shouldDeliver: each switch stops only its own notification; reports are held while away and stuck breaks through", () => {
  const ALL_ON: NotifySwitches = { blockingQuestions: true, filedQuestions: true, reports: true, stuck: true, systemAlerts: true };
  const classed: Array<[Alert, keyof NotifySwitches]> = [
    [{ id: "q", kind: "review", title: "", body: "", sessionId: null, severity: "attention", notify: "blocking-question" }, "blockingQuestions"],
    [{ id: "f", kind: "review", title: "", body: "", sessionId: null, severity: "attention", notify: "filed-question" }, "filedQuestions"],
    [reportAlertFixture(), "reports"],
    [{ id: "s", kind: "stuck", title: "", body: "", sessionId: null, severity: "attention", notify: "stuck" }, "stuck"],
  ];
  const unclassed: Alert[] = [
    { id: "n", kind: "needs-input", title: "", body: "", sessionId: null, severity: "attention" },
    { id: "i", kind: "idle", title: "", body: "", sessionId: null, severity: "info" },
    { id: "t", kind: "task-failed", title: "", body: "", sessionId: null, severity: "attention" },
  ];
  for (const away of [false, true]) {
    for (const [alert, own] of classed) {
      const expected = alert.kind === "report" ? !away : true;
      assert.equal(shouldDeliver(alert, ALL_ON, away), expected, `${alert.notify} on, away=${away}`);
      for (const [other] of classed) {
        const off = { ...ALL_ON, [own]: false };
        const want = other === alert ? false : other.kind === "report" ? !away : true;
        assert.equal(shouldDeliver(other, off, away), want, `${own} off: ${other.notify}, away=${away}`);
      }
    }
    // Unclassed alerts ignore every switch.
    const allOff: NotifySwitches = { blockingQuestions: false, filedQuestions: false, reports: false, stuck: false, systemAlerts: false };
    for (const a of unclassed) assert.equal(shouldDeliver(a, allOff, away), deliverable(a), `${a.kind} away=${away}`);
  }
});

test("a report a return digest already counted raises nothing when its stamp lands, in any window", () => {
  const posted = reportsScope([mkReport({ id: "r-1" })], { takenAt: 1_000 });
  // The ordinary stamp is news.
  assert.equal(detectAlerts(posted, reportsScope([stamped("back")], { takenAt: 2_000 })).length, 1);
  // A report its digest counted is stored with the mark: no alert, whether the window held it
  // unstamped, has just reloaded (no prior report held), or is in a later away window.
  const counted = stamped("back", { countedInDigestAt: 1_700, createdAt: 1_500, announcedAt: 1_900 });
  assert.deepEqual(detectAlerts(posted, reportsScope([counted], { takenAt: 2_000 })), []);
  assert.deepEqual(detectAlerts(reportsScope([], { takenAt: 1_000 }), reportsScope([counted], { takenAt: 2_000 })), []);
  // A reconnect missed the stamp's event: the baseline from before the drop holds the report
  // unstamped and unmarked, and the reconnect snapshot carries it stamped, with the stored mark.
  const beforeDrop = reportsScope([mkReport({ id: "r-1", createdAt: 1_500 })], { takenAt: 1_600 });
  assert.deepEqual(detectAlerts(beforeDrop, reportsScope([counted], { takenAt: 5_000 })), []);
  // The same when the window never held the report: posted and stamped while its stream was down,
  // then counted by the digest, the reconnect snapshot is the first it hears of it.
  assert.deepEqual(detectAlerts(reportsScope([], { takenAt: 1_400 }), reportsScope([counted], { takenAt: 5_000 })), []);
});

test("heldForAway: a report alert is held while this window is away or does not know yet; nothing else is", () => {
  const ALL_ON: NotifySwitches = { blockingQuestions: true, filedQuestions: true, reports: true, stuck: true, systemAlerts: true };
  const report = reportAlertFixture();
  const others: Alert[] = [
    { id: "n", kind: "needs-input", title: "", body: "", sessionId: null, severity: "attention" },
    { id: "s", kind: "stuck", title: "", body: "", sessionId: null, severity: "attention", notify: "stuck" },
    { id: "q", kind: "review", title: "", body: "", sessionId: null, severity: "attention", notify: "blocking-question" },
  ];
  assert.equal(heldForAway(report, ALL_ON, null), true, "Away mode unknown");
  assert.equal(heldForAway(report, ALL_ON, true), true, "away, which may be stale: held, not dropped");
  assert.equal(heldForAway(report, ALL_ON, false), false, "known at the desk: decided at once");
  // The flag off, or the reports switch off: nothing is held (the switch drops it outright).
  assert.equal(heldForAway(report, null, true), false);
  assert.equal(heldForAway(report, { ...ALL_ON, reports: false }, true), false);
  // Every alert that existed before is decided at once, Away mode known or not; stuck still breaks through.
  for (const a of others) for (const away of [null, true]) assert.equal(heldForAway(a, ALL_ON, away), false, `${a.kind} away=${away}`);
});

test("reportStillOwed: the daemon's copy decides whether a held report still notifies", () => {
  const waiting = stamped("working");
  assert.equal(reportStillOwed(waiting), true);
  assert.equal(reportStillOwed({ ...waiting, countedInDigestAt: 9 }), false, "the return digest counted it");
  assert.equal(reportStillOwed({ ...waiting, readAt: 9, readBy: "reply" }), false, "answered meanwhile");
  assert.equal(reportStillOwed({ ...waiting, supersededBy: "r-2" }), false, "replaced; its replacement notifies itself");
});

test("heldReportStillDue: a held report alert is owed only while its report waits and no digest counted it", () => {
  const alert = reportAlertFixture();
  const waiting = stamped("working");
  assert.equal(heldReportStillDue(alert, [waiting]), true, "away ended elsewhere before any digest counted it");
  assert.equal(heldReportStillDue(alert, [{ ...waiting, countedInDigestAt: 9 }]), false, "the return digest already told you");
  assert.equal(heldReportStillDue(alert, [{ ...waiting, readAt: 9, readBy: "mark-read" }]), false, "read meanwhile");
  assert.equal(heldReportStillDue(alert, []), false, "no longer held by this window: read or replaced");
  assert.equal(heldReportStillDue(alert, undefined), false);
});

test("a session entering awaiting_review on a new blocking question: both of its alerts answer to the Blocking questions switch", () => {
  const before = scope([mkSession({ id: "a", state: "working" })]);
  const after = scope([mkSession({ id: "a", state: "awaiting_review", pendingReviews: 1 })]);
  const alerts = detectAlerts(before, after);
  assert.deepEqual(alerts.map((a) => [a.kind, a.notify]), [["needs-input", "blocking-question"], ["review", "blocking-question"]]);
  const off: NotifySwitches = { blockingQuestions: false, filedQuestions: true, reports: true, stuck: true, systemAlerts: true };
  assert.deepEqual(alerts.filter((a) => shouldDeliver(a, off, false)), [], "the switch silences the question, not half of it");
  // Flag off: both delivered exactly as before.
  assert.equal(alerts.filter((a) => shouldDeliver(a, null, false)).length, 2);
  // Becoming blocked any other way keeps no class: a permission prompt, or a review state without a new question.
  const prompt = detectAlerts(before, scope([mkSession({ id: "a", state: "awaiting_input" })]));
  assert.deepEqual(prompt.map((a) => [a.kind, a.notify]), [["needs-input", undefined]]);
  const reviewState = detectAlerts(
    scope([mkSession({ id: "a", state: "working", pendingReviews: 1 })]),
    scope([mkSession({ id: "a", state: "awaiting_review", pendingReviews: 1 })]),
  );
  assert.deepEqual(reviewState.map((a) => [a.kind, a.notify]), [["needs-input", undefined]]);
});

function reportAlertFixture(): Alert {
  return detectAlerts(reportsScope([mkReport({ id: "r-1" })]), reportsScope([stamped("working")]))[0]!;
}

// ---- a muted author (Phase 7) ----

test("shouldDeliver: a muted author's report raises nothing; another author's still does, and no other alert reads mutes", () => {
  const ALL_ON: NotifySwitches = { blockingQuestions: true, filedQuestions: true, reports: true, stuck: true, systemAlerts: true };
  const report = reportAlertFixture();
  assert.equal(report.authorKey, "resident:steve", "the alert carries the key a mute is keyed by");
  const muted = new Set([report.authorKey!]);
  assert.equal(shouldDeliver(report, ALL_ON, false), true);
  assert.equal(shouldDeliver(report, ALL_ON, false, muted), false);
  assert.equal(shouldDeliver(report, ALL_ON, false, new Set(["session:someone-else"])), true);
  // Every other alert, from that same session, is unaffected by the mute.
  const sameSession: Alert[] = [
    { id: "q", kind: "review", title: "", body: "", sessionId: "s1", severity: "attention", notify: "blocking-question" },
    { id: "s", kind: "stuck", title: "", body: "", sessionId: "s1", severity: "attention", notify: "stuck" },
    { id: "n", kind: "needs-input", title: "", body: "", sessionId: "s1", severity: "attention" },
  ];
  for (const a of sameSession) assert.equal(shouldDeliver(a, ALL_ON, false, muted), shouldDeliver(a, ALL_ON, false), a.id);
  // With the flag off there are no report alerts to mute, and delivery is exactly `deliverable`.
  for (const a of sameSession) assert.equal(shouldDeliver(a, null, false, muted), deliverable(a));
});

test("workflow alerts follow stop changes and the desktop setting, including owed action under hard", () => {
  const baseline = scope([], [], [], [workflowRun()]);
  for (const need of ["owed", "stall", "hard", "failed"] as const) {
    const snapshot = (stopKey: string) => scope([], [], [], [workflowRun({
      status: need === "hard" ? "blocked" : need === "failed" ? "failed" : "running",
      attention: { need, stopKey, cause: "waiting", since: 1 },
    })]);
    const first = snapshot("a");
    const alerts = detectAlerts(baseline, first);
    assert.equal(alerts.length, 1);
    const alert = alerts[0]!;
    const wait = need === "owed" || need === "stall";
    assert.equal(alert.kind, wait ? "workflow-attention" : "workflow");
    assert.deepEqual(detectAlerts(first, first), []);
    assert.equal(detectAlerts(first, snapshot("b")).length, wait ? 1 : 0);
    assert.equal(workflowAlertDelivered(alert, "off", true), false);
    assert.equal(workflowAlertDelivered(alert, "hard", true), need !== "stall");
    assert.equal(workflowAlertDelivered(alert, "all", true), true);
    assert.equal(workflowAlertDelivered(alert, "off", false), true);
  }
  assert.deepEqual(detectAlerts(scope([]), baseline), []);
  const owed = workflowRun({ gate: "waiting_pr", attention: {
    need: "owed", stopKey: "pr", cause: "pull request on the wrong branch", since: 1,
  } });
  const [alert, ...extra] = detectAlerts(baseline, scope([], [], [], [owed]));
  assert.equal(alert?.kind, "workflow-attention");
  assert.deepEqual(extra, []);
  assert.equal(workflowAlertDelivered({ ...alert!, kind: "workflow-repeat" }, "off", true), false);
  assert.equal(workflowAlertDelivered({ ...alert!, kind: "stuck" }, "off", true), true);
});
