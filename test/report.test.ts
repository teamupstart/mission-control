import { before, test, type TestContext } from "node:test";
import { mkTask as baseTask } from "./helpers/session-fixture.ts";
import assert from "node:assert/strict";
import { buildReport, renderReportMarkdown } from "../src/server/report.ts";
import { reportBucket } from "../src/shared/session.ts";
import { EVENT_STREAM_HEARTBEAT_MS } from "../src/shared/daemon-protocol.ts";
import type { PipelineCommission, PipelineRun } from "../src/shared/pipeline.ts";
import type { MissionReport, Session, SessionState, Task, TaskSummary } from "../src/shared/types.ts";

function mkSession(over: Partial<Session> = {}): Session {
  return {
    blocker: null,
    awaiting: null,
    id: "s",
    agent: "claude",
    name: "sess",
    runtime: "terminal",
    // The report buckets every session on the machine, invited or not.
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
  baseTask({ id: "t", intent: "do", status: "backlog", createdAt: 0, updatedAt: 0, ...over });

const shipSummary: TaskSummary = {
  id: "task-run",
  title: "Wire dispatch",
  fullTitle: "Wire dispatch",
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
};

function pipelineCommission(over: Partial<PipelineCommission> = {}): PipelineCommission {
  return {
    id: "commission-1",
    taskId: "task-run",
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

test("buildReport buckets sessions the same way the shared helper does", () => {
  const sessions = [
    mkSession({ id: "s1", state: "awaiting_input" }),
    mkSession({ id: "s2", state: "idle" }),
    mkSession({ id: "s3", state: "working", task: shipSummary }),
    mkSession({ id: "s4", state: "working", pendingReviews: 2 }),
    mkSession({ id: "s5", state: "exited" }),
  ];
  const tasks = [
    mkTask({ id: "task-run", status: "running", worktreePath: "/wt" }),
    mkTask({ id: "q1", title: "Backlog one", status: "backlog" }),
    mkTask({ id: "d1", title: "Shipped it", status: "done", outcome: "opened PR #7", updatedAt: 50 }),
  ];

  const r = buildReport({ sessions, tasks }, 1_700_000_000_000);

  // Bucket parity: each session lands where reportBucket says.
  for (const s of sessions) {
    const b = reportBucket(s);
    const inNeeds = r.needsYou.some((i) => i.sessionId === s.id);
    const inWorking = r.working.some((i) => i.sessionId === s.id);
    const inIdle = r.idle.some((i) => i.sessionId === s.id);
    if (b === "needs-you") assert.ok(inNeeds, `${s.id} should be in needsYou`);
    else if (b === "working") assert.ok(inWorking, `${s.id} should be in working`);
    else if (b === "idle") assert.ok(inIdle, `${s.id} should be in idle`);
    else assert.ok(!inNeeds && !inWorking && !inIdle, `${s.id} (exited) should be listed nowhere`);
  }

  assert.equal(r.counts.needsYou, 2);
  assert.equal(r.counts.working, 1);
  assert.equal(r.counts.idle, 1);
  assert.equal(r.counts.exited, 1);
  assert.equal(r.counts.sessions, 4); // exited excluded from the live count

  // needsYou reasons.
  const s4 = r.needsYou.find((i) => i.sessionId === "s4");
  assert.equal(s4?.reason, "2 to review");
  const s1 = r.needsYou.find((i) => i.sessionId === "s1");
  assert.equal(s1?.reason, "needs input");

  // working item carries the task intent.
  const s3 = r.working.find((i) => i.sessionId === "s3");
  assert.equal(s3?.taskTitle, "Wire dispatch");
  assert.equal(s3?.kind, "ship");

  // backlog + recent.
  assert.equal(r.backlog.length, 1);
  assert.equal(r.backlog[0]?.id, "q1");
  assert.equal(r.recent.length, 1);
  assert.equal(r.recent[0]?.id, "d1");
  assert.equal(r.recentTruncated, false);
});

test("buildReport uses the presented reason for a session that needs input", () => {
  const session = mkSession({ state: "awaiting_input" });
  const report = buildReport({ sessions: [session], tasks: [] }, 0,
    (text) => text === "needs input" ? "Waiting for operator input" : text);

  assert.equal(report.needsYou[0]?.sessionId, session.id);
  assert.equal(report.needsYou[0]?.reason, "Waiting for operator input");
});

test("reportBucket: working is confirmed-running, idle is everything else that's open", () => {
  // Working = an agent we can confirm is running. Hooks are one source.
  assert.equal(reportBucket(mkSession({ state: "working", instrumented: true })), "working");
  assert.equal(reportBucket(mkSession({ state: "starting", instrumented: true })), "working");
  // An explicit transcript lifecycle marker is another, including for a manual Codex
  // launch that has no injected hooks.
  assert.equal(reportBucket(mkSession({ state: "working", instrumented: false, stateConfirmed: true })), "working");

  // Idle = open, not prompting you, and either confirmed idle or lacking a live signal.
  assert.equal(reportBucket(mkSession({ state: "idle", instrumented: true })), "idle");
  assert.equal(reportBucket(mkSession({ state: "working", instrumented: false, stateConfirmed: false })), "idle");
  assert.equal(reportBucket(mkSession({ state: "starting", instrumented: false, stateConfirmed: false })), "idle");

  // Needs you = prompting you for input (or a review / parked gate).
  assert.equal(reportBucket(mkSession({ state: "awaiting_input", instrumented: true })), "needs-you");
  assert.equal(reportBucket(mkSession({ state: "awaiting_review", instrumented: true })), "needs-you");
  assert.equal(reportBucket(mkSession({ state: "idle", pendingReviews: 1 })), "needs-you");

  // A set of uninstrumented sessions must produce a non-empty Idle section.
  const sessions = [
    mkSession({ id: "a", state: "working", instrumented: false, stateConfirmed: false }),
    mkSession({ id: "b", state: "working", instrumented: false, stateConfirmed: false }),
    mkSession({ id: "c", state: "working", instrumented: true }), // the only confirmed-running one
  ];
  const r = buildReport({ sessions: sessions, tasks: [] }, 0);
  assert.deepEqual(r.idle.map((i) => i.sessionId).sort(), ["a", "b"]);
  assert.deepEqual(r.working.map((i) => i.sessionId), ["c"]);
});

test("provider lifecycle attention replaces the host bucket and covers a hostless commission", () => {
  const task = mkTask({ id: "task-run", status: "running", repoRoot: "/repo/demo" });
  const blocked = pipelineCommission({
    readinessRequired: true,
    readiness: {
      status: "blocked",
      code: "authentication_required",
      summary: "GitHub authentication is required",
      checkedCapabilities: ["gh"],
      retryable: true,
      remedy: "Authenticate GitHub",
      diagnostic: null,
      fingerprint: "blocked",
      permitted: false,
      checkedAt: "2026-09-04T12:00:00.000Z",
    },
  });
  const withHost = buildReport({
    sessions: [mkSession({ id: "host", state: "idle", task: shipSummary })],
    tasks: [task],
    pipelineCommissions: [blocked],
  });
  assert.deepEqual(withHost.needsYou.map((item) => item.sessionId), ["host"]);
  assert.equal(withHost.idle.length, 0);
  assert.match(withHost.needsYou[0]?.reason ?? "", /Pipeline launch blocked/);

  const withoutHost = buildReport({
    sessions: [],
    tasks: [task],
    pipelineCommissions: [blocked],
  });
  assert.deepEqual(withoutHost.needsYou.map((item) => item.sessionId), ["pipeline:commission-1"]);
  assert.match(renderReportMarkdown(withoutHost), /GitHub authentication is required/);
});

async function loadCountsDaemon() {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const { DatabaseSync } = await import("node:sqlite");
  const { Hono } = await import("hono");
  const { openDb } = await import("../src/server/db.ts");
  const { TaskTitlePresenter } = await import("../src/server/task-titles.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  return {
    AsyncLocalStorage, DatabaseSync, Hono, openDb, TaskTitlePresenter, Registry, TaskManager, ReviewManager,
    QueueManager, buildApp, featureEnabled, INBOX_TITLE_BAR_FLAG_ID, overrideFeatureFlag,
  };
}
let countsDaemon: Awaited<ReturnType<typeof loadCountsDaemon>>;
// On a loaded host the first load of the daemon's module graph in this process, transpiled
// cold, took over 30 s, and the first open of the fixture database (schema and migrations)
// another 10 s, while the counts work below takes about a second. Do both under the suite
// timeout so the test's own budget measures only the counts, HTTP and SSE work it asserts.
before(async () => {
  countsDaemon = await loadCountsDaemon();
  countsDaemon.openDb();
});

test("counts HTTP and SSE match the full report without snapshots, title presentation, or SQLite reads", { timeout: 15_000 }, async t => {
  const {
    AsyncLocalStorage, DatabaseSync, Hono, openDb, TaskTitlePresenter, Registry, TaskManager, ReviewManager,
    QueueManager, buildApp, featureEnabled, INBOX_TITLE_BAR_FLAG_ID, overrideFeatureFlag,
  } = countsDaemon;
  // These are the counts without the daemon's Inbox figure: the `inbox-title-bar` flag is on by
  // default, so this switches it off the way an operator does (`inbox-figures.test.ts` covers it
  // on). The config is read from SQLite once per connection and cached. A running daemon has long
  // since loaded it; load it here before the observation starts, so what is asserted is the
  // per-request path.
  overrideFeatureFlag(t, INBOX_TITLE_BAR_FLAG_ID, false);
  assert.equal(featureEnabled(INBOX_TITLE_BAR_FLAG_ID), false);
  const registry = new Registry();
  const app = buildApp({
    registry, tasks: new TaskManager(registry), reviews: new ReviewManager(registry), queues: new QueueManager(registry),
  });
  const countsRequest = new AsyncLocalStorage<boolean>();
  const observedApp = new Hono()
    .use("*", async (_context, next) => countsRequest.run(true, next))
    .route("/", app);
  const call = (path: string) => observedApp.request(path, { headers: { host: "127.0.0.1:7317" } });
  const backlog = mkTask({ id: "q-count", status: "backlog" });
  const commissionTask = mkTask({ id: "task-run", status: "running", repoRoot: "/repo/demo" });
  const failedCommission = pipelineCommission({ lifecycle: "failed" });
  t.after(() => {
    registry.removeTask(backlog.id);
    registry.removeTask(commissionTask.id);
    registry.removeTask("q-live");
  });
  registry.upsertTask(backlog);
  registry.upsertTask(commissionTask);
  registry.registerSdkSession({ id: "sdk:idle-count", name: "Idle", agent: "claude", cwd: "/repo" });
  registry.upsertPipelineCommission(failedCommission);
  const full = await call("/api/report");
  assert.equal(full.status, 200);
  const { counts } = await full.json() as ReturnType<typeof buildReport>;
  assert.deepEqual(counts, { sessions: 1, working: 0, idle: 1, needsYou: 1, exited: 0, backlog: 1 });

  const snapshot = t.mock.method(registry, "snapshot", () => { throw new Error("heavy snapshot"); });
  const statementPrototype = Object.getPrototypeOf(openDb().prepare("SELECT 1"));
  const titleCalls: string[] = [];
  const sqliteCalls: string[] = [];
  function observe(target: object, names: string[], calls: string[]) {
    const methods = target as Record<string, (...args: unknown[]) => unknown>;
    for (const name of names) {
      const original = methods[name]!;
      t.mock.method(methods, name, function (this: object, ...args: unknown[]) {
        if (countsRequest.getStore()) calls.push(name);
        return Reflect.apply(original, this, args);
      });
    }
  }
  // Request context includes the SSE writer across awaits and excludes fixture mutations
  // and their independent subscribers, which may read and persist registry data.
  observe(TaskTitlePresenter.prototype, ["snapshot", "event", "session", "review", "text"], titleCalls);
  observe(DatabaseSync.prototype, ["prepare", "exec"], sqliteCalls);
  observe(statementPrototype, ["get", "all", "iterate"], sqliteCalls);
  const assertCountsOnly = () => {
    assert.deepEqual(titleCalls, [], "counts must skip title presentation");
    assert.deepEqual(sqliteCalls, [], "counts must skip SQLite");
  };
  const response = await call("/api/report/counts");
  assert.equal(response.status, 200);
  const body = await response.text();
  assertCountsOnly();
  assert.ok(Buffer.byteLength(body) < 100);
  assert.deepEqual(JSON.parse(body), counts);

  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = await call("/events?report_counts=1");
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  const frame = async () => {
    const result = decoder.decode((await reader.read()).value);
    assertCountsOnly();
    return result;
  };
  try {
    assert.equal(await frame(), `event: report_counts\ndata: ${body}\n\n`);
    // Let the stream arm its heartbeat before moving the clocks. No registry event wakes it.
    await new Promise<void>(resolve => setImmediate(resolve));
    let receivedIdleFrame = false;
    const idleFrame = frame().then(value => {
      receivedIdleFrame = true;
      return value;
    });
    now += EVENT_STREAM_HEARTBEAT_MS - 1;
    t.mock.timers.tick(EVENT_STREAM_HEARTBEAT_MS - 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(receivedIdleFrame, false);
    now += 1;
    t.mock.timers.tick(1);
    assert.equal(await idleFrame, "event: ping\ndata: \n\n");

    registry.upsertTask({ ...backlog, title: "Renamed, same count" });
    // Give the subscriber a turn to suppress the rename before changing a count.
    await new Promise<void>(resolve => setImmediate(resolve));
    registry.removePipelineCommission("commission-1");
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, needsYou: 0 })}\n\n`);
    await new Promise<void>(resolve => setImmediate(resolve));
    now += EVENT_STREAM_HEARTBEAT_MS;
    registry.upsertTask({ ...backlog, title: "Heartbeats survive unchanged counts" });
    assert.equal(await frame(), "event: ping\ndata: \n\n");
    const added = mkTask({ id: "q-live", status: "backlog" });
    registry.upsertTask(added);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, needsYou: 0, backlog: 2 })}\n\n`);
    registry.removeTask(added.id);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, needsYou: 0, backlog: 1 })}\n\n`);
    registry.upsertPipelineCommission(failedCommission);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, needsYou: 1 })}\n\n`);
    registry.applyDriverEvent("sdk:idle-count", { kind: "exited", reason: "finished", resumable: false });
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, sessions: 0, idle: 0, exited: 1 })}\n\n`);
    // The exit frame drops the live counts. Eviction must also clear the linger count.
    t.mock.timers.tick(8_000);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...counts, sessions: 0, idle: 0, exited: 0 })}\n\n`);

    const linkedRun = { provider: failedCommission.provider, repoRoot: failedCommission.repoRoot, slug: "finished-implementation" };
    const run: PipelineRun = {
      ...linkedRun,
      worktree: null,
      tier: null,
      track: null,
      steps: [],
      lastStep: null,
      halt: null,
      group: "processed",
      prUrl: null,
      costTokens: null,
      updatedAt: 1,
    };
    registry.upsertTask({ ...commissionTask, status: "done" });
    registry.upsertPipelineCommission(pipelineCommission({ linkedRun }));
    // A done task still needs attention without its processed run. Drain the setup
    // invalidations before changing only the run so they cannot mask a missing subscription.
    await new Promise<void>(resolve => setImmediate(resolve));
    const afterEviction = { ...counts, sessions: 0, idle: 0 };
    registry.upsertPipelineRun(run);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...afterEviction, needsYou: 0 })}\n\n`);
    registry.removePipelineRun(run.provider, run.repoRoot, run.slug);
    assert.equal(await frame(), `event: report_counts\ndata: ${JSON.stringify({ ...afterEviction, needsYou: 1 })}\n\n`);
    assert.equal(snapshot.mock.callCount(), 0);
  } finally {
    await reader.cancel();
  }
});






test("counts stream sends only the final counts after mutations during a pending write", { timeout: 5000 }, async t => {
  const { Hono } = await import("hono");
  const { SSEStreamingApi } = await import("hono/streaming");
  const { Registry } = await import("../src/server/registry.ts");
  const { sseHandler } = await import("../src/server/sse.ts");
  const registry = new Registry();
  const initial = registry.reportCountsNow();
  let resumeWrite = () => {};
  const pending = new Promise<void>(resolve => { resumeWrite = resolve; });
  const write = SSEStreamingApi.prototype.writeSSE;
  const backlogs: number[] = [];
  t.mock.method(SSEStreamingApi.prototype, "writeSSE", async function (
    this: InstanceType<typeof SSEStreamingApi>,
    message: Parameters<typeof write>[0],
  ) {
    assert.equal(typeof message.data, "string");
    backlogs.push(JSON.parse(message.data as string).backlog);
    if (backlogs.length === 1) await pending;
    await write.call(this, message);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = new Hono().get("/events", sseHandler(registry));
  const response = await app.request("/events?report_counts=1");
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frame = async () => decoder.decode((await reader.read()).value);
  const expected = (backlog: number) => `event: report_counts\ndata: ${JSON.stringify({ ...initial, backlog })}\n\n`;
  try {
    assert.deepEqual(backlogs, [initial.backlog]);
    registry.upsertTask(mkTask({ id: "q-burst-first" }));
    registry.upsertTask(mkTask({ id: "q-burst-second" }));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(backlogs, [initial.backlog]);

    resumeWrite();
    assert.equal(await frame(), expected(initial.backlog));
    assert.equal(await frame(), expected(initial.backlog + 2));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(backlogs, [initial.backlog, initial.backlog + 2]);
  } finally {
    resumeWrite();
    await reader.cancel();
  }
});

async function countsStreamCleanupFixture(t: TestContext) {
  const { Hono } = await import("hono");
  const { Registry } = await import("../src/server/registry.ts");
  const { sseHandler } = await import("../src/server/sse.ts");
  const { openEndedRequests } = await import("../src/server/http-shutdown.ts");
  const registry = new Registry();
  const listeners = registry.listenerCount("event");
  const add = openEndedRequests.add.bind(openEndedRequests);
  let released = false;
  t.mock.method(openEndedRequests, "add", (end: () => void) => {
    const release = add(end);
    return () => {
      release();
      released = true;
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const app = new Hono().get("/events", sseHandler(registry));
  const openReader = async () => {
    const response = await app.request("/events?report_counts=1");
    assert.equal(response.status, 200);
    return response.body!.getReader();
  };
  return { registry, listeners, openReader, isReleased: () => released };
}

test("cancelling an idle counts stream releases its registry subscription and shutdown registration", async t => {
  const { registry, listeners, openReader, isReleased } = await countsStreamCleanupFixture(t);
  const reader = await openReader();
  try {
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /^event: report_counts\n/);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(registry.listenerCount("event"), listeners + 1);
    assert.equal(isReleased(), false);
  } finally {
    await reader.cancel();
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(registry.listenerCount("event"), listeners);
  assert.equal(isReleased(), true, "cancellation must wake the idle stream and finish its handler");
});

test("a rejected counts write releases the subscription and shutdown registration without a client abort", { timeout: 5000 }, async t => {
  const { SSEStreamingApi } = await import("hono/streaming");
  const { registry, listeners, openReader, isReleased } = await countsStreamCleanupFixture(t);
  const failure = new Error("counts write rejected");
  const log = t.mock.method(console, "error", () => {});
  const abort = t.mock.method(SSEStreamingApi.prototype, "abort");
  const write = SSEStreamingApi.prototype.writeSSE;
  let rejectWrite = false;
  t.mock.method(SSEStreamingApi.prototype, "writeSSE", async function (
    this: InstanceType<typeof SSEStreamingApi>,
    message: Parameters<typeof write>[0],
  ) {
    if (rejectWrite) throw failure;
    await write.call(this, message);
  });
  const reader = await openReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /^event: report_counts\n/);
  assert.equal(registry.listenerCount("event"), listeners + 1);
  assert.equal(isReleased(), false);

  rejectWrite = true;
  registry.upsertTask(mkTask({ id: "q-rejected-write" }));
  assert.equal((await reader.read()).done, true);
  assert.equal(abort.mock.callCount(), 0);
  assert.equal(registry.listenerCount("event"), listeners);
  assert.equal(isReleased(), true);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[failure]]);
});

test("renderReportMarkdown reflects sections, counts, and outcomes", () => {
  const r = buildReport(
    {
      sessions: [mkSession({ id: "s1", state: "awaiting_input", name: "auth" })],
      tasks: [mkTask({ id: "d1", title: "Ship it", status: "done", outcome: "opened PR #7" })],
    },
    1_700_000_000_000,
  );
  const md = renderReportMarkdown(r);
  assert.match(md, /# Mission bearings - \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.match(md, /Needs you \(1\)/);
  assert.match(md, /- "?auth"? - needs input/);
  assert.match(md, /Recent outcomes \(1\)/);
  assert.match(md, /Ship it.*opened PR #7/);
});

test("the digest says which backlog rows the autopilot is skipping", () => {
  // A sitrep is pasted into a channel and read as a list of what is queued. A parked
  // item that looked identical to a live one is the one line in it that is not true -
  // and the reader has no switch in front of them to check it against.
  const r = buildReport(
    {
      sessions: [],
      tasks: [
        mkTask({ id: "q1", title: "Going ahead", status: "backlog", createdAt: 1 }),
        mkTask({ id: "q2", title: "On hold", status: "backlog", enabled: false, createdAt: 2 }),
      ],
    },
    1_700_000_000_000,
  );
  const md = renderReportMarkdown(r);
  assert.match(md, /"On hold" \(ship, disabled\)/);
  assert.match(md, /"Going ahead" \(ship\)/, "an ordinary row reads exactly as it always did");
});

test("recent outcomes are capped and the cap is disclosed", () => {
  const tasks = Array.from({ length: 25 }, (_, i) =>
    mkTask({ id: `d${i}`, title: `t${i}`, status: "done", updatedAt: i }),
  );
  const r = buildReport({ sessions: [], tasks }, 0);
  assert.equal(r.recent.length, 20);
  assert.equal(r.recentTruncated, true);
  // newest first (highest updatedAt).
  assert.equal(r.recent[0]?.id, "d24");
  assert.match(renderReportMarkdown(r), /Recent outcomes \(20\+\)/);
});

test("sessionless tasks sort by dispatch time with creation time as the fallback", () => {
  const tasks = [
    mkTask({ id: "latest-dispatch", status: "running", sessionId: null, dispatchedAt: 30, createdAt: 0 }),
    mkTask({ id: "creation-fallback", status: "running", sessionId: null, dispatchedAt: null, createdAt: 20 }),
    mkTask({ id: "earliest-dispatch", status: "running", sessionId: null, dispatchedAt: 10, createdAt: 5 }),
  ];
  const report = buildReport({ tasks, sessions: [] });
  assert.deepEqual(report.sessionless.map((task) => task.id), [
    "earliest-dispatch", "creation-fallback", "latest-dispatch",
  ]);
});

test("report and copied digest expose running tasks with missing session bindings only", () => {
  const tasks = [
    baseTask({ id: "null", title: "Lost binding", status: "running", sessionId: null, dispatchedAt: 1 }),
    baseTask({ id: "absent", title: "Missing session", status: "running", sessionId: "missing", dispatchedAt: 2 }),
    baseTask({ id: "live", status: "running", sessionId: "live" }),
    baseTask({ id: "linger", status: "running", sessionId: "linger" }),
    baseTask({ id: "launch", status: "dispatching", sessionId: null }),
    baseTask({ id: "backlog", status: "backlog", sessionId: null }),
    baseTask({ id: "done", status: "done", sessionId: null }),
  ];
  const report = buildReport({ tasks, sessions: [mkSession({ id: "live" }), mkSession({ id: "linger", state: "exited" })] });
  assert.deepEqual(report.sessionless.map((task) => task.id), ["null", "absent"]);
  const text = renderReportMarkdown(report);
  assert.match(text, /Lost tasks \(2\)/);
  assert.match(text, /"Lost binding".*no session is attached, so nothing will finish it/);
  assert.match(text, /"Missing session".*no session is attached, so nothing will finish it/);
  assert.doesNotMatch(text, /Pipeline runs without sessions/);
});

test("report: a sessionless task its Pipeline run owns is listed apart from the lost ones", () => {
  const tasks = [
    baseTask({ id: "lost", title: "Lost binding", status: "running", sessionId: null, dispatchedAt: 1 }),
    baseTask({
      id: "owned", title: "Provider run", kind: "pipeline", status: "running", sessionId: null, dispatchedAt: 2,
      pipelineRun: { provider: "ai-conductor", repoRoot: "/repo", slug: "run-1" },
    }),
  ];
  const text = renderReportMarkdown(buildReport({ tasks, sessions: [] }));
  assert.match(text, /Lost tasks \(1\)\n- "Lost binding"/);
  assert.match(text, /Pipeline runs without sessions \(1\)\n- "Provider run" \(pipeline\) - running; its Pipeline run still owns it/);
});

test("both report routes preserve titled activity, lost tasks and sessionless pipeline runs without building a dashboard snapshot", async t => {
  const { Registry } = await import("../src/server/registry.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const registry = new Registry();
  const task = mkTask({ id: "86e824f0-2652-4958-8ac8-b78651743347", title: "Measure daemon latency" });
  registry.upsertTask(task);
  registry.upsertTask(mkTask({ id: "lost", title: "Restore the missing session", status: "running", dispatchedAt: 1 }));
  const link = { provider: "ai-conductor" as const, repoRoot: "/repo/successor", slug: "verify-storage" };
  registry.upsertTask(mkTask({ id: "owned", title: "Verify storage", kind: "pipeline", status: "running",
    dispatchedAt: 2, repoRoot: "/repo/demo", pipelineRun: link }));
  // A linked run from a different repository contributes a commission attention
  // item. Dropping either the commissions or the runs would hide that item.
  registry.upsertPipelineCommission(pipelineCommission({ taskId: "owned", linkedRun: link }));
  registry.upsertPipelineRun({ ...link, worktree: "/repo/wt", tier: "L", track: "technical",
    steps: [{ name: "build", state: "in_progress" }], lastStep: "build", halt: null, group: "building", prUrl: null, costTokens: null, updatedAt: 1 });
  t.mock.method(registry, "sessionList", () => [mkSession({ state: "working", activity: "Reviewing " + task.id })]);
  const full = t.mock.method(registry, "snapshot", () => assert.fail("report built the full dashboard snapshot"));
  const app = buildApp({ registry, tasks: new TaskManager(registry), queues: new QueueManager(registry), reviews: new ReviewManager(registry) });
  const request = (path: string) => app.request(path, { headers: { host: "127.0.0.1" } });
  const json = await request("/api/report");
  const md = await request("/api/report.md");
  assert.equal(json.status, 200);
  assert.equal(md.status, 200);
  const report: MissionReport = await json.json();
  assert.equal(report.working[0]?.activity, 'Reviewing "Measure daemon latency"');
  assert.deepEqual(report.sessionless.map(t => [t.title, t.pipelineRun]), [
    ["Restore the missing session", null], ["Verify storage", link],
  ]);
  assert.equal(report.needsYou[0]?.sessionId, "pipeline:commission-1");
  assert.match(report.needsYou[0]!.reason, /Pipeline successor drift/);
  const markdown = await md.text();
  assert.match(markdown, /Reviewing "Measure daemon latency"/);
  assert.match(markdown, /Lost tasks \(1\)\n- "Restore the missing session"/);
  assert.match(markdown, /Pipeline runs without sessions \(1\)\n- "Verify storage"/);
  assert.match(markdown, /Needs you \(1\)\n- "Verify storage" \(pipeline\) - Pipeline successor drift/);
  assert.equal(full.mock.callCount(), 0);
});
