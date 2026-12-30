import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { EnsembleSummary } from "../src/shared/ensemble.ts";
import type { PipelineRun } from "../src/shared/pipeline.ts";
import type { AttentionDismissal, AttentionSnooze, UiConfig } from "../src/shared/protocol.ts";
import type { ResidentRunSummary } from "../src/shared/residents.ts";
import type { Stall } from "../src/shared/stall.ts";
import type { MissionReport, ReviewItem, ServerEvent, Session, Task } from "../src/shared/types.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";
import { mkEnsembleSummary, mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { mkReport } from "./helpers/report-fixture.ts";

// The daemon's Inbox figures (`src/server/inbox-figures.ts`): that its one assembler folds what the
// dashboard folds, that `reportCountsNow` publishes them only under the flag, and that every input
// the fold reads - ensemble summaries, a snooze the sweep clears, a question it wakes - reaches the
// counts stream with nothing else changing.

const home = tempDir("mission-inbox-figures-");
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry, invalidatesReportCounts } = await import("../src/server/registry.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { sseHandler } = await import("../src/server/sse.ts");
const { computeInboxFigures, sessionsHoldingAsks } = await import("../src/server/inbox-figures.ts");
const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
const { INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
const snoozeStore = await import("../src/server/attention-snoozes.ts");
const shared = await import("../src/shared/inbox/index.ts");
// The dashboard's own helpers, so the browser side below is assembled exactly as `App.tsx` does.
const { heldSessionIds } = await import("../src/web/lib/held.ts");
const { awaitingSessionIds } = await import("../src/web/lib/awaiting.ts");
const { residentPlacement: placeResidents } = await import("../src/web/lib/resident-placement.ts");
const { residentMarksBySession, pinnedResidentSessions } = await import("../src/web/residents/marker.ts");
const { Hono } = await import("hono");
const { pipelineRunKeyOf } = await import("../src/shared/pipeline.ts");
const { getResidentRun } = await import("../src/server/residents/store.ts");
const { residentRunSummary } = await import("../src/shared/residents.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");

const T = 1_800_000_000_000;
const HOUR = 60 * 60_000;

const flag = (enabled: boolean) => {
  const result = applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled });
  assert.ok(result.ok);
};
const clearStores = () => {
  openDb().exec("DELETE FROM attention_snoozes");
  openDb().exec("DELETE FROM attention_dismissals");
  openDb().exec("DELETE FROM reviews");
};

function review(over: Partial<ReviewItem> & { id: string; sessionId: string }): ReviewItem {
  return {
    kind: "input",
    title: "Which parser?",
    body: "Which parser should I use?",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    ...over,
  };
}

function stall(sessionId: string, over: Partial<Stall> = {}): Stall {
  return {
    sessionId,
    kind: "escalated",
    forMs: 12 * 60_000,
    reason: "escalated to you 12m ago, still unanswered",
    fingerprint: `{"kind":"escalated","s":"${sessionId}"}`,
    ...over,
  };
}

function haltedRun(): PipelineRun {
  return {
    provider: "ai-conductor",
    repoRoot: "/repo",
    slug: "fix-the-thing",
    worktree: "/repo/.worktrees/fix-the-thing",
    tier: "L",
    track: "technical",
    steps: [{ name: "build_review", state: "failed" }],
    lastStep: "build_review",
    halt: { class: "needs-human", reason: "the build review found two blocking defects" },
    group: "halted",
    prUrl: null,
    costTokens: null,
    updatedAt: 5000,
  } as PipelineRun;
}

function residentRun(taskId: string, pin: boolean): ResidentRunSummary {
  return {
    id: `run-${taskId}`,
    taskId,
    profileId: `profile-${taskId}`,
    profileRevision: 1,
    personaName: null,
    loopState: "running",
    pauseReason: null,
    settings: {
      identity: { name: "Watcher" },
      board: { colorId: "amber", label: null, pin },
      authority: { controlOtherSessions: false },
    },
  } as unknown as ResidentRunSummary;
}

/** The fixture fleet the plan names, with every Board input the Stuck rows depend on in play. */
function fixture() {
  const asking = mkSession({ id: "s-ask", name: "Asking", state: "awaiting_input", pendingReviews: 3 });
  const busy = mkSession({ id: "s-busy", name: "Busy", state: "working", stateConfirmed: true });
  const snoozedStuck = mkSession({ id: "s-snoozed", name: "Snoozed stuck", state: "idle" });
  // An idle stall Idle's Stalled section draws: never a Stuck row.
  const idleStalled = mkSession({ id: "s-idle", name: "Idle stalled", state: "idle" });
  // A resident in Drawer placement with an idle stall: off the fleet, so not drawn in Idle, and so
  // it keeps its Stuck row.
  const resident = mkSession({
    id: "s-resident", name: "Resident", state: "idle", task: mkTaskSummary({ id: "resident-task", kind: "resident" }),
  });
  // A session an open workflow run holds, and one inside a declared wait.
  const held = mkSession({ id: "s-held", name: "Held", state: "idle" });
  const waiting = mkSession({ id: "s-wait", name: "Waiting", state: "idle", awaiting: { expectedBy: T + HOUR, startedAt: T - 1 } as Session["awaiting"] });
  const sessions = [asking, busy, snoozedStuck, idleStalled, resident, held, waiting];
  const reviews = [
    review({ id: "q1", sessionId: "s-ask", createdAt: 1 }),
    review({ id: "q2", sessionId: "s-ask", createdAt: 2 }),
    review({ id: "f1", sessionId: "s-ask", kind: "plan-decisions", createdAt: 3 }),
    // Still working: a message-mode question its confirmed-working agent works past.
    review({ id: "q3", sessionId: "s-busy", waitMode: "message", createdAt: 4 }),
    // Not answerable: its session is gone, and one already answered.
    review({ id: "q-gone", sessionId: "s-gone", createdAt: 5 }),
    review({ id: "q-done", sessionId: "s-ask", status: "answered", createdAt: 6 }),
  ];
  const stalls = [
    stall("s-snoozed"),
    stall("s-idle", { kind: "unfinished-work", reason: "idle with open work", fingerprint: '{"kind":"unfinished-work","s":"s-idle"}' }),
    stall("s-resident", { kind: "unfinished-work", reason: "idle with open work", fingerprint: '{"kind":"unfinished-work","s":"s-resident"}' }),
  ];
  const reports = [mkReport({ id: "r-dismissed", sessionId: "s-ask" }), mkReport({ id: "r-unread", sessionId: "s-busy" })];
  const residentRuns = [residentRun("resident-task", true)];
  const workflowRuns = [{ id: "wf-1", sessionId: "s-held", status: "running", updatedAt: 1 } as unknown as WorkflowRunSummary];
  const dismissals: AttentionDismissal[] = [{
    ...shared.reportDismissalKey("r-dismissed"), dismissedAt: T, revision: 1,
  }];
  const snoozes: AttentionSnooze[] = [{ itemId: "stuck:s-snoozed", rule: "escalated", until: T + HOUR, snoozedAt: T }];
  const ui: Pick<UiConfig, "inbox" | "residentPlacement" | "groupBoardByRepo" | "blockedPlacement"> = {
    inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, pipelines: false } },
    residentPlacement: "drawer",
    groupBoardByRepo: true,
    blockedPlacement: "needs-you",
  };
  return {
    sessions, reviews, stalls, reports, residentRuns, workflowRuns, dismissals, snoozes, ui,
    ensembles: [] as EnsembleSummary[], pipelineRuns: [haltedRun()], pipelineCommissions: [], tasks: [] as Task[],
  };
}

/** The browser's fold of the fixture, assembled line for line as `App.tsx` assembles it. */
function browserFigures(f: ReturnType<typeof fixture>) {
  const systemTasks = new Set(f.tasks.filter((task) => task.systemResident).map((task) => task.id));
  const fleetSessions = f.sessions.filter((session) => !session.task || !systemTasks.has(session.task.id));
  const dismissed = new Map(f.dismissals.map((entry) => [entry.itemId, entry.occurrence]));
  const snoozes = new Map(f.snoozes.map((s) => [s.itemId, { rule: s.rule, until: s.until }]));
  const runsBySession = new Map<string, WorkflowRunSummary[]>();
  for (const run of f.workflowRuns) if (run.sessionId) runsBySession.set(run.sessionId, [...(runsBySession.get(run.sessionId) ?? []), run]);
  const heldIds = heldSessionIds(runsBySession);
  const residentBySession = residentMarksBySession(fleetSessions, f.residentRuns, [], false);
  const pinnedResidents = pinnedResidentSessions(residentBySession);
  const placement = placeResidents({
    placement: f.ui.residentPlacement,
    residentIds: residentBySession.keys(),
    toneOf: (id) => {
      const session = fleetSessions.find((candidate) => candidate.id === id);
      return session ? shared.stateDisplay(session).tone : null;
    },
    drawerOpen: false,
    openDetailId: null,
  });
  const awaitingIds = awaitingSessionIds(fleetSessions, T);
  const stalledById = shared.stalledSessions(f.stalls, dismissed, true);
  const pipelineRunByKey = new Map(f.pipelineRuns.map((run) => [pipelineRunKeyOf(run), run]));
  const pipelineCommissionById = new Map();
  const placed = fleetSessions.filter((s) => !placement.excluded.has(s.id));
  const stalledDrawn = shared.stalledInOrder(shared.orderSessions(
    placed, heldIds, f.ui.groupBoardByRepo, pipelineCommissionById, pipelineRunByKey, pinnedResidents, f.ui.blockedPlacement,
    awaitingIds, stalledById,
  ).groups);
  const attention = shared.foldAttention({
    sessions: fleetSessions,
    workflowRuns: f.workflowRuns,
    reviewSessions: f.sessions,
    reviews: f.reviews.filter((r) => r.status === "pending"),
    residentRuns: f.residentRuns,
    ensembles: f.ensembles,
    pipelineRuns: f.pipelineRuns,
    pipelineCommissions: f.pipelineCommissions,
    tasks: f.tasks.filter((task) => !task.systemResident),
    dismissed,
    reports: f.reports,
    categories: f.ui.inbox.categories,
    inboxRules: true,
    snoozes,
    now: T,
    stalls: shared.inboxStalls(f.stalls, stalledDrawn),
  });
  return { attention, figures: shared.inboxFigures(attention), stalledDrawn, fleetSessions };
}

function daemonInputs(f: ReturnType<typeof fixture>, over: Partial<Parameters<typeof computeInboxFigures>[0]> = {}) {
  return {
    sessions: f.sessions,
    tasks: f.tasks,
    reviews: f.reviews,
    ensembles: f.ensembles,
    residentRuns: f.residentRuns,
    workflowRuns: f.workflowRuns,
    pipelineRuns: f.pipelineRuns,
    pipelineCommissions: f.pipelineCommissions,
    reports: f.reports,
    stalls: f.stalls,
    ui: f.ui,
    readDismissals: () => f.dismissals,
    readSnoozes: () => f.snoozes,
    now: T,
    ...over,
  };
}

test("the daemon's assembler folds the fixture fleet to the browser's figures", () => {
  const f = fixture();
  const browser = browserFigures(f);
  // The fixture exercises what it claims to: the idle stall is Idle's, the drawer resident's is a
  // Stuck row, the snoozed one is held back, the dismissed report and the halt (Pipelines off) are
  // left out, and one question is still being worked past.
  assert.deepEqual([...browser.stalledDrawn], ["s-idle"]);
  assert.deepEqual(browser.attention.items.map((item) => item.id).sort(), [
    "agent-reports:session:s-busy", "reviews:s-ask", "reviews:s-busy", "stuck:s-resident",
  ].sort());
  assert.equal(browser.attention.snoozedStuck?.length, 1);
  assert.equal(browser.figures.asks, 5);
  assert.equal(browser.figures.stillWorking, 1);
  assert.equal(browser.figures.unreadReports, 1);

  const daemon = computeInboxFigures(daemonInputs(f));
  const columns = shared.boardColumnCounts(f.sessions, {
    held: new Set(["s-held"]),
    pinnedResidents: new Set(["s-resident"]),
    awaiting: new Set(["s-wait"]),
    stalls: shared.stalledSessions(f.stalls, new Map(f.dismissals.map((d) => [d.itemId, d.occurrence])), true),
    pipelineRunByKey: new Map(f.pipelineRuns.map((run) => [pipelineRunKeyOf(run), run])),
    blockedPlacement: f.ui.blockedPlacement,
    groupByRepo: f.ui.groupBoardByRepo,
  });
  assert.deepEqual(daemon, {
    asks: browser.figures.asks,
    blocking: browser.figures.blocking,
    stillWorking: browser.figures.stillWorking,
    unreadReports: browser.figures.unreadReports,
    held: false,
    needYou: columns.attention.sessions,
    working: columns.working.sessions,
  });
  assert.equal(daemon.needYou, 1);
  assert.equal(daemon.working, 1);
});

test("computeInboxFigures and sessionsHoldingAsks never count nudges while a session is working", () => {
  const f = fixture();
  // Even if away.stalls() still holds a stale idle or escalated stall for a session that just
  // entered working, it must not leak into inbox.asks or sessionsHoldingAsks.
  const workingIdle = f.sessions.map((s) => (s.id === "s-idle" || s.id === "s-resident" ? { ...s, state: "working" as const } : s));
  const figures = computeInboxFigures(daemonInputs(f, { sessions: workingIdle }));
  const holding = sessionsHoldingAsks(daemonInputs(f, { sessions: workingIdle }));
  assert.equal(figures.asks, 4, "s-resident's Stuck row drops while s-ask and s-busy questions stay");
  assert.equal(figures.stillWorking, 1, "s-busy's explicit message-mode question stays counted");
  assert.deepEqual([...holding].sort(), ["s-ask", "s-busy"]);
});

test("sessionsHoldingAsks names exactly the sessions the fold counts an open ask for", () => {
  const f = fixture();
  // The fixture's open asks: s-ask and s-busy hold questions, s-resident a Stuck row. The snoozed
  // Stuck row, Idle's stalled session, and the held and waiting sessions hold none.
  assert.deepEqual([...sessionsHoldingAsks(daemonInputs(f))].sort(), ["s-ask", "s-busy", "s-resident"]);
  // With a session's question answered it no longer reads as needing you.
  const noBusyQuestion = { ...f, reviews: f.reviews.filter((r) => r.sessionId !== "s-busy") };
  assert.deepEqual([...sessionsHoldingAsks(daemonInputs(noBusyQuestion))].sort(), ["s-ask", "s-resident"]);
  // The set agrees with the browser's fold of the same fixture.
  const browser = browserFigures(f).figures;
  assert.deepEqual([...sessionsHoldingAsks(daemonInputs(f))].sort(), [...browser.bySession.keys()].sort());
  // Splitting the assembler left its figures alone.
  const figures = computeInboxFigures(daemonInputs(f));
  assert.equal(figures.asks, browser.asks);
  assert.equal(figures.stillWorking, browser.stillWorking);
});

test("sessionsHoldingAsks honors dismissals and snoozes", () => {
  const f = fixture();
  // The snoozed Stuck row of s-snoozed is absent while the snooze holds, and present once it ends.
  assert.ok(!sessionsHoldingAsks(daemonInputs(f)).has("s-snoozed"));
  const expired = f.snoozes.map((snooze) => ({ ...snooze, until: T - 1 }));
  assert.ok(sessionsHoldingAsks(daemonInputs(f, { readSnoozes: () => expired })).has("s-snoozed"));
  // A dismissed Stuck row leaves the set.
  const key = shared.stallRuleDismissalKey("s-resident", "unfinished-work");
  const dismissals = [...f.dismissals, { ...key, dismissedAt: T, revision: 1 } as AttentionDismissal];
  assert.ok(!sessionsHoldingAsks(daemonInputs(f, { readDismissals: () => dismissals })).has("s-resident"));
});

test("a dismissals read that throws folds held, as the browser does while its read fails", () => {
  const f = fixture();
  const control = mkSession({
    id: "s-control", name: "Control", state: "idle",
    sessionControlRequest: { id: "req-1", reason: "To restart a stuck worker", requestedAt: T },
  });
  const sessions = [...f.sessions, control];
  const failing = () => { throw new Error("database is locked"); };
  const held = computeInboxFigures(daemonInputs(f, { sessions, readDismissals: failing }));
  const expected = shared.inboxFigures(shared.foldWhileDismissalsUnknown(f.reports, sessions, undefined, {
    categories: f.ui.inbox.categories, inboxRules: true,
  }));
  assert.equal(held.held, true);
  assert.equal(held.asks, expected.asks);
  assert.equal(held.asks, 1, "only the session control request is counted while held");
  assert.equal(held.unreadReports, expected.unreadReports);

  assert.equal(computeInboxFigures(daemonInputs(f, { sessions, readSnoozes: failing })).held, true, "an unreadable snooze table holds too");
  const readable = computeInboxFigures(daemonInputs(f, { sessions }));
  assert.equal(readable.held, false);
  assert.equal(readable.asks, 6);
});

test("reportCountsNow omits inbox with the flag off and carries it with the flag on", () => {
  clearStores();
  flag(false);
  const registry = new Registry();
  assert.equal("inbox" in registry.reportCountsNow(), false);
  flag(true);
  try {
    const counts = registry.reportCountsNow();
    assert.deepEqual(counts.inbox, {
      asks: 0, blocking: 0, stillWorking: 0, unreadReports: 0, held: false, needYou: 0, working: 0,
    });
  } finally {
    flag(false);
  }
});

test("reportCountsNow counts Copilot's live question even though the browser fleet excludes it", () => {
  clearStores();
  setUiConfig({ residentPlacement: "drawer" });
  flag(true);
  try {
    const registry = new Registry();
    const id = "sdk:inbox-figures-copilot";
    const cwd = "/repo/copilot";
    registry.registerSdkSession({ id, agent: "claude", name: "Copilot", cwd, agentSessionId: "thread:copilot" });
    const task = mkTask({
      id: "inbox-copilot-task", kind: "resident", status: "running", sessionId: id, worktreePath: cwd,
    });
    const run = getResidentRun(seedResidentRun(task.id))?.run;
    assert.ok(run);
    const resident = residentRunSummary(run);
    assert.ok(resident);
    // Publishing the task derives its system-resident mark from the stored run.
    registry.upsertTask(task);
    registry.upsertResidentRun(resident);
    registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
    assert.equal(registry.taskListForReads().find((task) => task.id === resident.taskId)?.systemResident, true);

    assert.equal(registry.reportCountsNow().inbox?.asks, 0);
    const reviews = new ReviewManager(registry);
    const asked = reviews.create(id, "input", "Which phrases?", "Which phrases?", null, { snoozable: true, waitMode: "message" });
    const browser = browserFigures({
      ...fixture(),
      sessions: registry.sessionList(),
      tasks: registry.taskListForReads(),
      reviews: registry.reviewList(),
      residentRuns: registry.listResidentRuns(),
      pipelineRuns: [], workflowRuns: [], stalls: [], reports: [], dismissals: [], snoozes: [],
    });
    assert.deepEqual(browser.fleetSessions, []);
    assert.equal(browser.figures.asks, 1);
    assert.equal(browser.figures.stillWorking, 1);
    assert.equal(registry.reportCountsNow().inbox?.asks, browser.figures.asks);
    assert.equal(registry.reportCountsNow().inbox?.stillWorking, browser.figures.stillWorking);
    assert.deepEqual([...registry.sessionsNeedingYou()], [id]);

    reviews.withdrawQuestion(id, asked.id, "Reword the question");
    assert.equal(registry.reportCountsNow().inbox?.asks, 0);
  } finally {
    flag(false);
  }
});

test("Enable all, as Alpha updates sets it, carries inbox in the counts with no choice stored for the flag", () => {
  clearStores();
  flag(false);
  const registry = new Registry();
  // "Turn them on too" clears the stored off, so the flag is left to Enable all alone.
  const master = applyFeatureFlagIntent({ kind: "master", enabled: true, enableDisabled: true });
  assert.ok(master.ok);
  try {
    assert.equal(Object.hasOwn(master.config.overrides, INBOX_TITLE_BAR_FLAG_ID), false);
    assert.equal(featureEnabled(INBOX_TITLE_BAR_FLAG_ID), true);
    assert.equal("inbox" in registry.reportCountsNow(), true);
    // A stored off still wins over Enable all.
    flag(false);
    assert.equal("inbox" in registry.reportCountsNow(), false);
  } finally {
    assert.ok(applyFeatureFlagIntent({ kind: "master", enabled: false }).ok);
    flag(false);
  }
});

test("invalidation fires on review events under the flag, and only the counts' own events with it off", () => {
  clearStores();
  const registry = new Registry();
  let fired = 0;
  const stop = registry.onReportCountsInvalidated(() => { fired += 1; });
  const asked = review({ id: "q-inv", sessionId: "s-inv" });
  flag(false);
  fired = 0;
  registry.upsertReview(asked);
  assert.equal(fired, 0, "with the flag off a review does not change the counts");
  flag(true);
  try {
    fired = 0;
    registry.upsertReview({ ...asked, title: "Which parser, again?" });
    assert.equal(fired, 1);
    registry.invalidateReportCounts();
    assert.equal(fired, 2, "a stall or UI config change reaches every counts reader");
  } finally {
    stop();
    flag(false);
  }
});

test("each input the fold reads invalidates the counts only while the flag is on, and a settings change only in the ui domain", () => {
  const event = (type: string, extra: object = {}) => ({ type, ...extra }) as ServerEvent;
  // The fleet counts' own events, and the flag's change, invalidate whichever way the flag stands.
  const always = [
    "session_upsert", "session_remove", "task_upsert", "task_remove", "pipeline_commission_upsert",
    "pipeline_commission_remove", "pipeline_upsert", "pipeline_remove", "feature_flags",
  ];
  // Every other input of the Inbox fold invalidates only under the preview.
  const gated = [
    "review_upsert", "review_remove", "ensemble_upsert", "ensemble_remove", "resident_run_upsert",
    "resident_run_remove", "workflow_run_upsert", "workflow_run_remove", "report_upsert",
    "attention_dismissals_changed", "settings_restored", "worktree_cleanup_changed",
  ];
  try {
    for (const enabled of [false, true]) {
      flag(enabled);
      for (const type of always) assert.equal(invalidatesReportCounts(event(type)), true, `${type}, flag ${enabled}`);
      for (const type of gated) assert.equal(invalidatesReportCounts(event(type)), enabled, `${type}, flag ${enabled}`);
      assert.equal(invalidatesReportCounts(event("settings_config_changed", { domain: "ui" })), enabled, `ui settings, flag ${enabled}`);
      assert.equal(invalidatesReportCounts(event("settings_config_changed", { domain: "away" })), false, `away settings, flag ${enabled}`);
      assert.equal(invalidatesReportCounts(event("ui_skin_changed")), false, `skin, flag ${enabled}`);
    }

    // Through the registry: a ui settings event wakes counts readers under the flag only.
    const registry = new Registry();
    let fired = 0;
    const stop = registry.onReportCountsInvalidated(() => { fired += 1; });
    flag(false);
    fired = 0;
    registry.emitSettingsConfigChanged("ui");
    assert.equal(fired, 0);
    flag(true);
    fired = 0;
    registry.emitSettingsConfigChanged("ui");
    assert.equal(fired, 1);
    registry.emitSettingsConfigChanged("away");
    assert.equal(fired, 1, "another settings domain leaves the counts alone");
    stop();
  } finally {
    flag(false);
  }
});

test("a saved UI config change reaches the counts: the Inbox categories move the figure under the flag", (t) => {
  clearStores();
  const registry = new Registry();
  const id = "sdk:inbox-figures-ui";
  registry.registerSdkSession({ id, agent: "claude", name: "quiet", cwd: "/repo/quiet", agentSessionId: "thread:quiet" });
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  registry.configureInboxFigures({ stalls: () => [stall(id)], now: () => T });
  const unfollow = registry.followUiConfig();
  let fired = 0;
  const stop = registry.onReportCountsInvalidated(() => { fired += 1; });
  const categories = (stuck: boolean) => ({ inbox: { categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, stuck } } });
  t.after(() => {
    unfollow();
    stop();
    setUiConfig(categories(true));
    flag(false);
  });

  flag(true);
  assert.equal(registry.reportCountsNow().inbox?.asks, 1, "the Stuck row counts");
  fired = 0;
  setUiConfig(categories(false));
  assert.equal(fired, 1, "the save invalidates the counts");
  assert.equal(registry.reportCountsNow().inbox?.asks, 0, "with Stuck off the figure drops, not the stale memo");
  setUiConfig(categories(true));
  assert.equal(registry.reportCountsNow().inbox?.asks, 1);

  flag(false);
  const base = registry.reportCountsNow();
  setUiConfig(categories(false));
  assert.deepEqual(registry.reportCountsNow(), base, "with the flag off a UI config change leaves the counts as they were");
  assert.equal("inbox" in registry.reportCountsNow(), false);

  unfollow();
  flag(true);
  setUiConfig(categories(true));
  const memo = registry.reportCountsNow().inbox?.asks;
  setUiConfig(categories(false));
  assert.equal(registry.reportCountsNow().inbox?.asks, memo, "without the follow, nothing drops the memo: the follow is what moves it");
});

test("an assembler failure omits inbox and keeps the session counts, once per invalidation", (t) => {
  clearStores();
  const errors = t.mock.method(console, "error", () => {});
  const registry = new Registry();
  const id = "sdk:inbox-figures-broken";
  registry.registerSdkSession({ id, agent: "claude", name: "broken", cwd: "/repo/broken", agentSessionId: "thread:broken" });
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: null });
  flag(false);
  const base = registry.reportCountsNow();
  assert.equal(base.working, 1);
  flag(true);
  try {
    // Not the dismissals reader, whose throw folds held: an input read the assembler cannot survive.
    registry.configureInboxFigures({ stalls: () => { throw new Error("stall read broke"); } });
    const counts = registry.reportCountsNow();
    assert.deepEqual(counts, base, "the session counts still go out");
    assert.equal("inbox" in counts, false, "no inbox key, so the tray falls back to needsYou");
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0]!.arguments[0]), /computing the Inbox figures failed/);
    registry.reportCountsNow();
    assert.equal(errors.mock.callCount(), 1, "the failure is memoized until the next invalidation");

    registry.configureInboxFigures({ stalls: () => [] });
    assert.equal(registry.reportCountsNow().inbox?.held, false, "a working read brings the figures back");
  } finally {
    flag(false);
  }
});

/** A counts stream wired as `sse.ts` wires it, reading each frame's counts. */
async function countsStream(registry: InstanceType<typeof Registry>) {
  const app = new Hono().get("/events", sseHandler(registry));
  const response = await app.request("/events?report_counts=1");
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const next = async (): Promise<MissionReport["counts"]> => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (frame.startsWith("event: report_counts") && data) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, "the counts stream ended");
      buffered += decoder.decode(value);
    }
  };
  return { next, close: () => reader.cancel() };
}

test("ensemble decisions and parked finalizations reach the counts stream with no other event", { timeout: 10_000 }, async () => {
  clearStores();
  flag(true);
  const registry = new Registry();
  const stream = await countsStream(registry);
  try {
    const first = await stream.next();
    assert.equal(first.inbox?.asks, 0);
    let fired = 0;
    const stop = registry.onReportCountsInvalidated(() => { fired += 1; });

    registry.upsertEnsemble(mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision", attention: true }));
    assert.equal(fired, 1, "one upsert, one invalidation");
    assert.equal((await stream.next()).inbox?.asks, 1);

    registry.upsertEnsemble(mkEnsembleSummary({ id: "run-final", status: "finalizing", error: "merge failed" }));
    assert.equal((await stream.next()).inbox?.asks, 2);

    registry.removeEnsemble("run-decide");
    assert.equal((await stream.next()).inbox?.asks, 1);
    stop();
  } finally {
    await stream.close();
    flag(false);
  }
});

test("a Stuck snooze the sweep clears, and a question it wakes, raise the figure with nothing else changing", { timeout: 10_000 }, async () => {
  clearStores();
  flag(true);
  const registry = new Registry();
  const id = "sdk:inbox-figures-stuck";
  registry.registerSdkSession({ id, agent: "claude", name: "stuck", cwd: "/repo/stuck", agentSessionId: "thread:stuck" });
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  const persisting = stall(id);
  registry.configureInboxFigures({ stalls: () => [persisting], now: () => T });
  const reviews = new ReviewManager(registry);
  snoozeStore.snoozeAttentionItem({ itemId: `stuck:${id}`, rule: "escalated", until: T + HOUR, snoozedAt: T });
  registry.invalidateReportCounts();

  const stream = await countsStream(registry);
  try {
    const before = (await stream.next()).inbox!;
    assert.equal(before.asks, 0, "the snooze holds the Stuck row back");

    const events: ServerEvent["type"][] = [];
    const unsubscribe = registry.subscribe((event) => events.push(event.type));
    let fired = 0;
    const stop = registry.onReportCountsInvalidated(() => { fired += 1; });
    registry.configureInboxFigures({ now: () => T + HOUR });
    fired = 0;
    reviews.sweepSnoozed(T + HOUR);
    assert.deepEqual(events.filter((type) => type === "attention_dismissals_changed").length, 1);
    assert.equal(fired, 1, "the sweep's broadcast invalidates the counts");
    assert.equal((await stream.next()).inbox?.asks, before.asks + 1);

    // A question snoozed with Remind me later comes back the same way, through `review_upsert`.
    const asked = reviews.create(id, "input", "Which linter?", "Which linter?", null, { snoozable: true });
    const withQuestion = (await stream.next()).inbox!.asks;
    reviews.snooze(asked.id, HOUR, { mode: "hold" }, T + HOUR);
    assert.equal((await stream.next()).inbox?.asks, withQuestion - 1);
    events.length = 0;
    fired = 0;
    reviews.sweepSnoozed(T + 2 * HOUR);
    assert.ok(events.includes("review_upsert"));
    assert.ok(fired >= 1);
    assert.equal((await stream.next()).inbox?.asks, withQuestion);
    stop();
    unsubscribe();
  } finally {
    await stream.close();
    flag(false);
  }
});

test("tray and dock count each stamped run once and follow the category and verdict", () => {
  const f = fixture();
  const before = computeInboxFigures(daemonInputs(f));
  const held = f.workflowRuns[0]!;
  const attention = { need: "hard" as const, cause: "Stopped", stopKey: "stop", since: T };
  f.workflowRuns = [{ ...held, attention }, { ...held, id: "second", attention }];
  const after = computeInboxFigures(daemonInputs(f));
  assert.equal(after.asks, browserFigures(f).figures.asks);
  assert.deepEqual(after, { ...before, asks: before.asks + 2, blocking: before.blocking + 2, needYou: before.needYou + 2 });
  f.ui.inbox = { ...f.ui.inbox, categories: { ...f.ui.inbox.categories, workflowRuns: false } };
  assert.deepEqual(computeInboxFigures(daemonInputs(f)), before);
  f.ui.inbox.categories.workflowRuns = true;
  f.workflowRuns = [{ ...held, attention: null }];
  assert.deepEqual(computeInboxFigures(daemonInputs(f)), before);
});

test("worktree cleanup attention counts 1 in daemon asks parity, updates via worktree_cleanup_changed, and hides when category or flag is off", async () => {
  clearStores();
  flag(true);
  const { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const prevAutoFlag = featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, enabled: true }).ok);

  const sampleAttention = {
    issues: [
      {
        id: "task:wt-1",
        targetKind: "task-checkout" as const,
        sweepClass: "task-checkout" as const,
        ownership: {
          kind: "task" as const,
          taskId: "wt-1",
          taskTitle: "Add metrics",
          taskStatus: "done" as const,
          completed: true,
          active: false,
          terminal: true,
          sessionId: null,
          prUrl: null,
          prNumber: null,
          prState: null,
        },
        label: "Add metrics",
        repoName: "app",
        repoRoot: "/repo/app",
        branch: "feat/metrics",
        path: "/tmp/wt-1",
        slotOrdinal: null,
        checkoutCount: 1,
        diskBytes: 2048,
        reason: "checkout has untracked files",
        risks: ["local-changes" as const],
        blockingFiles: [],
        blockingFilesTotal: 0,
        unpushedCommits: [],
        unpushedCommitsTotal: 0,
        cleanable: true,
        defaultSelected: true,
        detectedAt: T,
      },
    ],
    pendingQuestion: null,
    qaHistory: [],
    savedSelectedIds: null,
    resurfaceRevision: 0,
    lastSweepAt: T,
  };

  try {
    // Pure assembler parity: counts +1 ask (blocking), 0 session shares, respects category toggle and pendingQuestion.
    const f = fixture();
    const withoutCleanup = computeInboxFigures(daemonInputs(f));
    const withCleanup = computeInboxFigures(daemonInputs(f, { worktreeCleanupAttention: sampleAttention }));
    assert.equal(withCleanup.asks, withoutCleanup.asks + 1);
    assert.equal(withCleanup.blocking, withoutCleanup.blocking + 1);
    assert.equal(withCleanup.unreadReports, withoutCleanup.unreadReports);

    const occurrence = "c".repeat(64);
    const inspection = { ...sampleAttention, capability: "inspect" as const,
      issues: ["a", "b"].map(caseId => ({ ...sampleAttention.issues[0]!, id: caseId, recovery: {
        caseId, occurrence, sourceId: caseId, generation: caseId, resource: caseId, physical: null, repository: null,
        presence: "missing" as const, blocker: "archive" as const, actionability: "recover" as const, previewKnown: false,
      } })) };
    for (const count of [0, 1, 2]) {
      const dismissals = [...f.dismissals, ...inspection.issues.slice(0, count).map(issue => ({
        itemId: "cleanup-case:" + issue.id, occurrence, revision: 2, dismissedAt: T,
      }))];
      for (const receiptRevision of [0, 1, 2, 3, 4, 5, 6]) {
        const figures = computeInboxFigures(daemonInputs(f, {
          worktreeCleanupAttention: { ...inspection, receiptRevision }, readDismissals: () => dismissals,
        }));
        assert.equal(figures.asks, withoutCleanup.asks + Number(count < 2));
        assert.equal(figures.unreadReports, withoutCleanup.unreadReports);
      }
    }
    const whileAsking = computeInboxFigures(daemonInputs(f, {
      worktreeCleanupAttention: {
        ...sampleAttention,
        pendingQuestion: { id: "q-1", question: "Safe?", askedAt: T + 1 },
      },
    }));
    assert.equal(whileAsking.asks, withoutCleanup.asks, "pendingQuestion hides the item from asks");

    const categoryOff = computeInboxFigures(daemonInputs(f, {
      worktreeCleanupAttention: sampleAttention,
      ui: {
        ...f.ui,
        inbox: { ...f.ui.inbox, categories: { ...f.ui.inbox.categories, worktreeCleanup: false } },
      },
    }));
    assert.equal(categoryOff.asks, withoutCleanup.asks, "turning worktreeCleanup category off decrements asks");

    // Live Registry counts & invalidation:
    assert.equal(invalidatesReportCounts({ type: "worktree_cleanup_changed", state: sampleAttention }), true);
    const registry = new Registry();
    let liveState: import("../src/shared/worktree-automatic-cleanup.ts").WorktreeCleanupAttentionState = sampleAttention;
    registry.setWorktreeCleanupAttentionReader(() => liveState);
    assert.equal(registry.reportCountsNow().inbox?.asks, 1);

    // Turning automatic-worktree-cleanup off drops the live count immediately.
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, enabled: false }).ok);
    registry.invalidateReportCounts();
    assert.equal(registry.reportCountsNow().inbox?.asks, 0);

    // Turning it back on restores it, and resolving clears it via emitWorktreeCleanupChanged.
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, enabled: true }).ok);
    registry.invalidateReportCounts();
    assert.equal(registry.reportCountsNow().inbox?.asks, 1);
    liveState = EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE;
    registry.emitWorktreeCleanupChanged(liveState);
    assert.equal(registry.reportCountsNow().inbox?.asks, 0);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, enabled: prevAutoFlag });
    flag(false);
  }
});

test("ReportManager.markLegacyWorktreeCleanupNoticesRead marks unread legacy cleanup notices read without deleting history", async () => {
  const { ReportManager, LEGACY_WORKTREE_CLEANUP_NOTICE_TITLE } = await import("../src/server/reports.ts");
  const registry = new Registry();
  const reports = new ReportManager(registry, { now: () => T });
  try {
    const legacy = reports.postNotice({
      title: LEGACY_WORKTREE_CLEANUP_NOTICE_TITLE,
      body: "- 2 × checkout has uncommitted changes",
    });
    const unrelated = reports.postNotice({
      title: "Disk space is running low",
      body: "Free up space.",
    });
    assert.equal(reports.get(legacy.id)?.readAt, null);
    assert.equal(reports.get(unrelated.id)?.readAt, null);

    const marked = reports.markLegacyWorktreeCleanupNoticesRead();
    assert.equal(marked, 1);
    const afterLegacy = reports.get(legacy.id);
    assert.ok(afterLegacy, "history row is preserved");
    assert.equal(afterLegacy.readAt, T);
    assert.equal(afterLegacy.readBy, "mark-read");
    assert.equal(reports.get(unrelated.id)?.readAt, null, "unrelated Mission Control notices stay unread");
    assert.equal(reports.markLegacyWorktreeCleanupNoticesRead(), 0, "idempotent on subsequent startups");
  } finally {
    reports.stop();
  }
});

test("prompting one of two stuck sessions or stalled workflow runs removes only that session from daemon figures", () => {
  const s1 = mkSession({ id: "s-stuck-1", name: "Stuck 1", state: "idle", lastActivity: 100 });
  const s2 = mkSession({ id: "s-stuck-2", name: "Stuck 2", state: "idle", lastActivity: 100 });
  const esc1: Stall = {
    sessionId: s1.id, kind: "escalated", forMs: 10 * 60_000, since: 100,
    reason: "escalated 10m ago", facts: { kind: "escalated", text: "Approve 1?" }, fingerprint: "esc-1",
  };
  const esc2: Stall = {
    sessionId: s2.id, kind: "escalated", forMs: 10 * 60_000, since: 100,
    reason: "escalated 10m ago", facts: { kind: "escalated", text: "Approve 2?" }, fingerprint: "esc-2",
  };
  const baseInputs = {
    tasks: [],
    reviews: [],
    ensembles: [],
    residentRuns: [],
    pipelineRuns: [],
    pipelineCommissions: [],
    reports: [],
    ui: UI_CONFIG_DEFAULTS,
    readDismissals: () => [] as AttentionDismissal[],
    readSnoozes: () => [] as AttentionSnooze[],
    now: T,
  };

  // Two escalated Stuck sessions: moving s1 to working drops only s1, keeping s2 counted.
  const stuckBefore = computeInboxFigures({ ...baseInputs, sessions: [s1, s2], workflowRuns: [], stalls: [esc1, esc2] });
  assert.equal(stuckBefore.asks, 2);
  assert.deepEqual([...sessionsHoldingAsks({ ...baseInputs, sessions: [s1, s2], workflowRuns: [], stalls: [esc1, esc2] })].sort(), [s1.id, s2.id]);

  const s1Working = { ...s1, state: "working" as const, lastActivity: T };
  const stuckAfter = computeInboxFigures({ ...baseInputs, sessions: [s1Working, s2], workflowRuns: [], stalls: [esc1, esc2] });
  assert.equal(stuckAfter.asks, 1);
  assert.deepEqual([...sessionsHoldingAsks({ ...baseInputs, sessions: [s1Working, s2], workflowRuns: [], stalls: [esc1, esc2] })], [s2.id]);

  // Two stalled workflow runs: moving s1 to working withdraws only s1's run card, keeping s2's run counted.
  const runFor = (id: string, sessionId: string): WorkflowRunSummary => ({
    id, bindingId: `b-${id}`, workflowId: "wf-1", workflowName: "Review", workflowVersion: 1,
    sessionId, noteKey: sessionId, status: "running", phase: "persona_review", round: 1,
    maxRepairRounds: 3, activePersonaNames: [], failedPersonaCount: 0, bypassedPersonaReview: false,
    gate: "none", gatePrNumber: null, gateHeadShort: null, reviewPosture: null,
    uncertainDeliveryCount: 0, refusedDeliveryCount: 0, updatedAt: 100, bindingState: "active",
    attention: { need: "stall", stopKey: `${id}:stall`, since: 100, cause: "waiting for review" },
  });
  const runs = [runFor("run-1", s1.id), runFor("run-2", s2.id)];
  const wfBefore = computeInboxFigures({ ...baseInputs, sessions: [s1, s2], workflowRuns: runs, stalls: [] });
  assert.equal(wfBefore.asks, 2);
  assert.deepEqual([...sessionsHoldingAsks({ ...baseInputs, sessions: [s1, s2], workflowRuns: runs, stalls: [] })].sort(), [s1.id, s2.id]);

  const wfAfter = computeInboxFigures({ ...baseInputs, sessions: [s1Working, s2], workflowRuns: runs, stalls: [] });
  assert.equal(wfAfter.asks, 1);
  assert.deepEqual([...sessionsHoldingAsks({ ...baseInputs, sessions: [s1Working, s2], workflowRuns: runs, stalls: [] })], [s2.id]);
});
