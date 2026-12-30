// Headless mode: a session the dashboard tones `attention` needs the person in the inbox too, and the
// banner's session figures and the dashboard's own counting agree on the same fleet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { ResidentRunSummary } from "../src/shared/residents.ts";
import type { ReviewItem, Session, Task } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-session-asks-"));
process.env.MISSION_HOME = home;

const { closeDb, openDb, recordEpisode } = await import("../src/server/db.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkSession, mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { buildInbox, sessionFiguresOf, visibleResidents, SESSION_ASK_PREFIX } = await import("../src/server/home-dispatch/inbox.ts");
const { inboxStateFor, sessionNeedsYou } = await import("../src/shared/home-dispatch-inbox.ts");
const { HomeDispatchInboxSchema, SESSION_FIGURE_KINDS } = await import("../src/shared/home-dispatch.ts");
const { SIDEKICK_PROFILE_ID, withoutSystemResidents } = await import("../src/shared/residents.ts");
const { stateDisplay } = await import("../src/shared/inbox/tone.ts");
const { countsFromInbox, kindsFromInbox, sessionsFromInbox } = await import("../src/modv2/hooks/status.ts");
const { bannerModel } = await import("../src/modv2/hooks/banner.ts");
const { runCli } = await import("../src/cli/index.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
});

// ---- a fleet the inbox reads through the registry's own methods --------------------------------

interface Fleet {
  sessions: Session[];
  tasks: Task[];
  reviews?: ReviewItem[];
  runs?: ResidentRunSummary[];
}

/** The registry methods `buildInbox` reads, over fixed data. */
function registryOf(fleet: Fleet) {
  const active = (t: Task) => t.status === "running" || t.status === "dispatching";
  return {
    listTasks: () => fleet.tasks,
    getTask: (id: string) => fleet.tasks.find((t) => t.id === id),
    getSession: (id: string) => fleet.sessions.find((s) => s.id === id),
    sessionList: () => fleet.sessions,
    listResidentRuns: () => fleet.runs ?? [],
    getResidentProfile: () => undefined,
    actionablePendingReviews: (sessionId?: string) =>
      (fleet.reviews ?? []).filter((r) => r.status === "pending" && (sessionId === undefined || r.sessionId === sessionId)),
    taskForSession: (sessionId: string) => fleet.tasks.find((t) => t.sessionId === sessionId && active(t)),
  } as never;
}

const caller = { surface: "cli", sessionId: null, repoRoot: null } as never;
const resolved = { caller, sessionId: null, allRepos: true } as never;
const inboxOf = (fleet: Fleet) => buildInbox({ registry: registryOf(fleet) }, resolved, 5_000);

const PROMPT = { prompt: "Allow Write to src/a.ts?", options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }], highlighted: 1 };
const running = (id: string, sessionId: string | null, over: Partial<Task> = {}): Task =>
  mkTask({ id, title: id, status: "running", sessionId, dispatchedAt: 100, createdAt: 100, updatedAt: 200, ...over });
const live = (id: string, over: Partial<Session> = {}): Session =>
  mkSession({ id, agentSessionId: `agent-${id}`, state: "working", ...over });
const question = (sessionId: string): ReviewItem =>
  ({ id: "r1", sessionId, kind: "input", title: "Keep it?", body: "Keep it?", status: "pending", response: null, createdAt: 300, resolvedAt: null, snoozable: true } as ReviewItem);

// ---- 1. the shared rule -------------------------------------------------------------------------

test("sessionNeedsYou is the dashboard's attention tone, and never an exited or stopping session", () => {
  assert.equal(sessionNeedsYou(live("a", { paneDialog: PROMPT })), true);
  assert.equal(sessionNeedsYou(live("a", { state: "awaiting_input" })), true);
  assert.equal(sessionNeedsYou(live("a")), false);
  assert.equal(sessionNeedsYou(live("a", { state: "idle" })), false);
  assert.equal(sessionNeedsYou(live("a", { state: "exited", paneDialog: PROMPT })), false);
  assert.equal(sessionNeedsYou(live("a", { state: "stopping", paneDialog: PROMPT })), false);
  assert.equal(sessionNeedsYou(undefined), false);
  // Whatever it says, it is exactly the tone the dashboard draws.
  for (const s of [live("a", { paneDialog: PROMPT }), live("b", { state: "awaiting_review" }), live("c", { state: "idle" })]) {
    assert.equal(sessionNeedsYou(s), stateDisplay(s).tone === "attention");
  }
});

test("inboxStateFor honours sessionNeedsYou in every branch that honours hasPending", () => {
  const f = (over: Partial<Parameters<typeof inboxStateFor>[0]>) =>
    inboxStateFor({ taskStatus: "running", enabled: true, hasPending: false, sessionNeedsYou: false, run: null, settledAt: 100, now: 200, ...over });
  for (const taskStatus of ["running", "dispatching", "done", "hibernated", "failed", "cancelled"] as const) {
    assert.equal(f({ taskStatus, sessionNeedsYou: true }), f({ taskStatus, hasPending: true }), taskStatus);
    assert.equal(f({ taskStatus, sessionNeedsYou: true }), "waiting", taskStatus);
  }
  assert.equal(f({ taskStatus: "backlog", sessionNeedsYou: true }), "queued", "a backlog task has no session to ask");
  assert.equal(f({ run: { status: "blocked", actionWait: null }, sessionNeedsYou: true }), "waiting");
  // A run's workflow stop yields to a question the same way it yields to a review.
  const stop = { status: "running", actionWait: null, attention: { need: "stall", cause: "stalled" } } as unknown as Parameters<typeof inboxStateFor>[0]["run"];
  assert.equal(f({ run: stop }), "blocked", "workflow-only attention stays blocked");
  assert.equal(f({ run: stop, hasPending: true }), "waiting");
  assert.equal(f({ run: stop, sessionNeedsYou: true }), "waiting", "a session ask has a review's precedence");
});

// ---- 1. the item ------------------------------------------------------------------------------------

test("a task whose session sits on a permission prompt is waiting, with a dashboard-only question and no review", () => {
  const inbox = inboxOf({ sessions: [live("s1", { state: "idle", paneDialog: PROMPT })], tasks: [running("t1", "s1")] });
  assert.equal(inbox.counts.waiting, 1);
  assert.equal(inbox.counts.running, 0);
  assert.deepEqual(inbox.needsYou, ["t1"]);
  assert.equal(inbox.dashboardOnly, 1);
  const pending = inbox.items[0]!.pending!;
  assert.equal(pending.kind, "question");
  assert.equal(pending.question, "Allow Write to src/a.ts?");
  assert.deepEqual(pending.options, ["Yes", "No"]);
  assert.equal(pending.allowsText, false);
  assert.equal(pending.dashboardOnly, true);
  assert.equal(pending.form, undefined);
  assert.equal(pending.multiSelect, undefined);
  assert.equal(pending.reviewId, `${SESSION_ASK_PREFIX}s1`);
  assert.equal(pending.link, "/#/fleet?session=s1");
  assert.doesNotThrow(() => HomeDispatchInboxSchema.parse(inbox));
});

test("a state that needs input and shows no prompt is worded by the state's label", () => {
  const inbox = inboxOf({ sessions: [live("s1", { state: "awaiting_input" })], tasks: [running("t1", "s1")] });
  assert.equal(inbox.items[0]!.pending!.question, "needs input");
  assert.equal(inbox.items[0]!.pending!.options, undefined);
});

test("a real review wins over the session-derived ask", () => {
  const inbox = inboxOf({
    sessions: [live("s1", { state: "idle", paneDialog: PROMPT, pendingReviews: 1 })],
    tasks: [running("t1", "s1")],
    reviews: [question("s1")],
  });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0]!.pending!.reviewId, "r1");
  assert.equal(inbox.counts.waiting, 1, "one waiting task, not two");
});

test("an exited or stopping session never makes its task wait", () => {
  for (const state of ["exited", "stopping"] as const) {
    const inbox = inboxOf({ sessions: [live("s1", { state, paneDialog: PROMPT })], tasks: [running("t1", "s1")] });
    assert.equal(inbox.counts.waiting, 0, state);
    assert.deepEqual(inbox.needsYou, [], state);
    assert.equal(inbox.items[0]!.pending, undefined, state);
  }
});

test("a task that only shares the session never shows the session's ask", () => {
  const inbox = inboxOf({
    sessions: [live("s1", { paneDialog: PROMPT })],
    tasks: [running("t1", "s1"), running("t2", "s1")],
  });
  assert.equal(inbox.counts.waiting, 0, "two active tasks claim the session, so neither owns its ask");
});

test("a resident on a prompt is listed, and one that is only idle is not", () => {
  const run = { id: "run1", profileId: "operator-resident", taskId: "tr", settings: { identity: {} }, personaName: null } as unknown as ResidentRunSummary;
  const tasks = [running("tr", "sr", { kind: "resident" })];
  assert.equal(inboxOf({ sessions: [live("sr", { state: "idle" })], tasks, runs: [run] }).items.length, 0);
  const asking = inboxOf({ sessions: [live("sr", { paneDialog: PROMPT })], tasks, runs: [run] });
  assert.equal(asking.items.length, 1);
  assert.equal(asking.items[0]!.resident?.runId, "run1");
});

test("Foreman's recommendation is the summary while its latest unresolved episode is escalated", () => {
  const write = (marker: string, over: Record<string, unknown>) => recordEpisode({
    noteKey: "agent-s1", sessionId: "s1", taskId: "t1", marker, situation: "structured-request", surface: "terminal",
    question: "Allow Write to src/a.ts?", pane: null, menu: { options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }], highlighted: 1 }, reviewId: null, purpose: null, brief: null, recommendation: null,
    classification: null, confidence: null, tier: 2, cheapAction: null, divergence: null, triageReason: null, skipReason: null,
    disposition: "escalated", lastAction: "escalated for your decision", sentText: null, sentOption: null, sentBy: null,
    createdAt: 1_000, resolvedAt: null, resolvedBy: null, ...over,
  } as never);
  const fleet = { sessions: [live("s1", { state: "idle", paneDialog: PROMPT })], tasks: [running("t1", "s1")] };
  assert.equal(inboxOf(fleet).items[0]!.pending!.summary, undefined, "no episode, no summary");
  write("m1", { recommendation: "Approve: the write is inside the worktree." });
  assert.equal(inboxOf(fleet).items[0]!.pending!.summary, "Approve: the write is inside the worktree.");
  write("m1", { recommendation: "Approve: the write is inside the worktree.", resolvedAt: 2_000, resolvedBy: "you" });
  assert.equal(inboxOf(fleet).items[0]!.pending!.summary, undefined, "a resolved episode is no longer Foreman's ask");
  // A newer prompt on the pane than the one the episode was about: the old recommendation is not shown.
  const newer = { sessions: [live("s1", { state: "idle", paneDialog: { ...PROMPT, prompt: "Run rm -rf build?", options: [{ number: 1, label: "Run" }, { number: 2, label: "Skip" }] } })], tasks: fleet.tasks };
  write("m1b", { recommendation: "Approve: the write is inside the worktree." });
  assert.equal(inboxOf(newer).items[0]!.pending!.summary, undefined, "an episode about another prompt is not this ask's recommendation");
  // The same Yes and No rows under a different question is a different prompt.
  const sameRows = { sessions: [live("s1", { state: "idle", paneDialog: { ...PROMPT, prompt: "Delete production?" } })], tasks: fleet.tasks };
  assert.equal(inboxOf(sameRows).items[0]!.pending!.summary, undefined, "the same rows under another question are not this ask");
  assert.equal(inboxOf(fleet).items[0]!.pending!.summary, "Approve: the write is inside the worktree.", "the matching prompt still shows it");
  write("m2", { disposition: "answered", recommendation: "Yes", createdAt: 3_000 });
  assert.equal(inboxOf(fleet).items[0]!.pending!.summary, undefined, "an answered episode is not an escalation");
});

test("a session no task owns that needs the person is its own dashboard-only waiting item", () => {
  const inbox = inboxOf({ sessions: [live("s-free", { state: "idle", paneDialog: PROMPT }), live("s-quiet", { state: "idle" })], tasks: [] });
  assert.deepEqual(inbox.items.map((i) => i.taskId), [`${SESSION_ASK_PREFIX}s-free`]);
  const item = inbox.items[0]!;
  assert.equal(item.state, "waiting");
  assert.equal(item.pending!.dashboardOnly, true);
  assert.equal(item.pending!.question, "Allow Write to src/a.ts?");
  assert.deepEqual(inbox.needsYou, [`${SESSION_ASK_PREFIX}s-free`]);
  assert.equal(inbox.counts.waiting, 1);
  assert.equal(inbox.dashboardOnly, 1);
  assert.equal(inbox.sessions!.kinds.other, 2);
  // A review already standing for the session means it is not listed twice.
  const withReview = inboxOf({ sessions: [live("s-free", { state: "idle", pendingReviews: 1 })], tasks: [], reviews: [question("s-free")] });
  assert.deepEqual(withReview.items.map((i) => i.taskId), ["review:r1"]);
});

// ---- 1. the answers route refuses it ------------------------------------------------------------------

test("POST /dispatch/answers refuses the id of a real session ask and delivers nothing", async () => {
  const registry = new Registry();
  const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
  const app = buildApp({
    registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
    workflowRouter: createTestWorkflowRouter(),
  });
  const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
  const dir = join(home, "repo");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const reg = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId: "home-1", harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "startup", entrypoint: "cli", interactive: true, beforeFirstPrompt: true, launcherDisabled: false }),
  });
  assert.equal(reg.status, 200);
  // A live session parked on a permission prompt, owned by a running task.
  registry.applyDiscovery([{
    syntheticId: "live-1", agent: "claude", name: "live-1", nameSource: "process", cwd: join(home, "worker"), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: "live-1", windowName: "w", windowIndex: 0, paneId: "%1" })],
    startedAt: 0, paneDialog: PROMPT,
  } as never]);
  registry.upsertTask(mkTask({ id: "t-live", title: "t-live", status: "running", sessionId: "live-1", dispatchedAt: 100, createdAt: 100, updatedAt: 200 }));

  const inbox = HomeDispatchInboxSchema.parse(await (await app.request("/dispatch/inbox?session=home-1", { headers })).json());
  const item = inbox.items.find((i) => i.taskId === "t-live")!;
  assert.equal(item.state, "waiting", "the real session's ask is in the inbox");
  const askId = item.pending!.reviewId;
  assert.equal(askId, `${SESSION_ASK_PREFIX}live-1`);

  const before = openDbRows();
  const res = await app.request("/dispatch/answers", {
    method: "POST", headers,
    body: JSON.stringify({ action: "answer", taskId: "t-live", reviewId: askId, text: "yes", sessionId: "home-1" }),
  });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "answer this in the dashboard" });
  // Nothing was delivered or recorded: no receipt, nothing queued for the session, no review made.
  assert.deepEqual(openDbRows(), before);
  assert.equal(registry.getSession("live-1")!.pendingTurns.length, 0);
  assert.equal(registry.actionablePendingReviews().length, 0);
});

function openDbRows(): { receipts: number } {
  const row = openDb().prepare(`SELECT count(*) AS n FROM home_dispatch_receipts`).get() as { n: number };
  return { receipts: row.n };
}

test("a session that holds a review its task does not own is not asked twice", () => {
  // The review predates the task, so it is not the task's (`reviewBelongsTo`); it is listed on its own.
  const old = { ...question("s1"), createdAt: 50 };
  const inbox = inboxOf({
    sessions: [live("s1", { state: "idle", pendingReviews: 1 })],
    tasks: [running("t1", "s1")],
    reviews: [old],
  });
  const task = inbox.items.find((i) => i.taskId === "t1")!;
  assert.equal(task.pending, undefined, "no second, session-derived ask beside the listed review");
  assert.equal(task.state, "running");
  assert.deepEqual(inbox.items.filter((i) => i.state === "waiting").map((i) => i.taskId), ["review:r1"]);
  assert.equal(inbox.counts.waiting, 1, "one waiting entry, not two");
  assert.deepEqual(inbox.needsYou, ["review:r1"]);
});

// ---- 2 and 3. the session figures, held against the dashboard's own counting ---------------------------

function parityFleet(): Fleet {
  const operator = { id: "run-op", profileId: "operator-resident", taskId: "t-res", settings: { identity: {} }, personaName: null } as unknown as ResidentRunSummary;
  const copilot = { id: "run-cop", profileId: SIDEKICK_PROFILE_ID, taskId: "t-cop", settings: { identity: { system: true } }, personaName: null } as unknown as ResidentRunSummary;
  return {
    sessions: [
      live("s-work"),
      live("s-idle", { state: "idle" }),
      live("s-perm", { state: "idle", paneDialog: PROMPT }),
      live("s-review", { pendingReviews: 1 }),
      live("s-res", { state: "idle" }),
      live("s-cop", { state: "idle" }),
      live("s-none", { state: "idle" }),
      live("s-gone", { state: "exited" }),
    ],
    tasks: [
      running("t-work", "s-work", { kind: "ship" }),
      running("t-idle", "s-idle", { kind: "scout" }),
      running("t-perm", "s-perm", { kind: "bugfix" }),
      running("t-review", "s-review", { kind: "plan" }),
      running("t-res", "s-res", { kind: "resident" }),
      running("t-cop", "s-cop", { kind: "resident" }),
      running("t-gone", "s-gone", { kind: "ship" }),
      mkTask({ id: "t-backlog", title: "later", status: "backlog", kind: "ship", sessionId: null }),
    ],
    reviews: [question("s-review")],
    runs: [operator, copilot],
  };
}

test("the banner, the inbox and the dashboard agree on one fleet", () => {
  const fleet = parityFleet();
  const inbox = inboxOf(fleet);

  // The dashboard's own counting of the same sessions and residents.
  const dashboardSessions = fleet.sessions.length;
  const dashboardAttention = fleet.sessions.filter((s) => stateDisplay(s).tone === "attention").length;
  const dockResidents = withoutSystemResidents(fleet.runs!).length;

  // Needs you: the permission prompt and the pending review, as the dashboard shows them.
  assert.equal(dashboardAttention, 2);
  assert.equal(inbox.counts.waiting + inbox.counts.blocked, dashboardAttention);
  assert.equal(inbox.needsYou.length, dashboardAttention);

  // Sessions: the top bar's count less the one that exited and is not removed yet.
  const sessions = inbox.sessions!;
  assert.equal(dashboardSessions, 8);
  assert.equal(sessions.total, dashboardSessions - fleet.sessions.filter((s) => s.state === "exited").length);
  assert.equal(sessions.total, 7);

  // Residents: the dock's count, with Copilot apart.
  assert.equal(sessions.kinds.resident, dockResidents);
  assert.equal(sessions.kinds.copilot, 1);
  assert.equal(sessions.kinds.other, 1);

  // The kinds sum to the total, and name every kind.
  assert.deepEqual(Object.keys(sessions.kinds).sort(), [...SESSION_FIGURE_KINDS].sort());
  assert.equal(Object.values(sessions.kinds).reduce((a, b) => a + b, 0), sessions.total);

  // The banner draws the same numbers, and its row sums to its first number.
  const status = {
    health: "healthy" as const,
    counts: countsFromInbox(inbox.counts),
    kinds: kindsFromInbox(inbox.kindCounts),
    sessions: sessionsFromInbox(inbox.sessions),
    foreman: null,
    daemonUrl: "http://127.0.0.1:7317",
  };
  const model = bannerModel(status, 160, 10)!;
  assert.deepEqual(model.totals!.stats.map((s) => [s.label, s.count]), [["sessions", sessions.total], ["needs you", dashboardAttention]]);
  assert.ok(model.work.show === "kinds");
  const summed = model.work.kinds.filter((k) => !k.apart).reduce((n, k) => n + k.count, 0);
  assert.equal(summed, sessions.total);
  assert.deepEqual(model.work.kinds.at(-1), { kind: "backlog", label: "backlog", count: 1, mark: "■", color: model.work.kinds.at(-1)!.color, apart: true });
});

test("the status command agrees with the banner on the same fleet", async () => {
  const inbox = inboxOf(parityFleet());
  const global = { running: 5, waiting: 2, blocked: 0, queued: 1, ready: 0, slots: { used: 1, ceiling: 3 } };
  const body = { ...inbox, global };
  const io = (out: string[]) => ({
    stdout: (t: string) => out.push(t), stderr: () => {},
    env: { MISSION_API_TOKEN: "tok", MISSION_PORT: "7999" }, cwd: "/fake", stdinIsTty: false,
    fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
  });

  const status = {
    health: "healthy" as const,
    counts: countsFromInbox(inbox.counts),
    kinds: kindsFromInbox(inbox.kindCounts),
    sessions: sessionsFromInbox(inbox.sessions),
    foreman: null,
    daemonUrl: "http://127.0.0.1:7317",
  };
  const model = bannerModel(status, 200, 10)!;
  assert.ok(model.work.show === "kinds");
  const totals = model.totals!.stats.map((s) => ({ label: s.label, count: s.count }));
  const kinds = model.work.kinds.filter((k) => !k.apart).map((k) => ({ label: k.label, count: k.count }));
  const backlog = model.work.kinds.filter((k) => k.apart).map((k) => ({ label: k.label, count: k.count }));
  assert.deepEqual(backlog, [{ label: "backlog", count: 1 }]);

  // The line carries the banner's figures word for word, the backlog apart, then queued and slots.
  const words = (rows: Array<{ label: string; count: number }>, order: "count first" | "label first") =>
    rows.map((r) => (order === "count first" ? `${r.count} ${r.label}` : `${r.label} ${r.count}`));
  const line: string[] = [];
  assert.equal(await runCli(["status", "--line"], io(line)), 0);
  assert.equal(
    line.join(""),
    `Mission Control  ${[...words(totals, "count first"), ...words(kinds, "label first")].join(" · ")} │ backlog 1 · 1 queued · 1/3 slots\n`,
  );

  // The default form lists the same figures, one row each, label then count.
  const human: string[] = [];
  assert.equal(await runCli(["status"], io(human)), 0);
  const rows = human.join("").split("\n").slice(1).filter(Boolean).map((r) => {
    const [, label, count] = /^\s*(.+?)\s{2,}(\S+)$/.exec(r)!;
    return { label, count };
  });
  const shown = [...totals, ...kinds];
  assert.deepEqual(rows.slice(0, shown.length).map((r) => [r.label, Number(r.count)]), shown.map((r) => [r.label, r.count]));
  assert.deepEqual(rows[shown.length], { label: "backlog", count: "1" });

  // Whatever the surface, the kinds it shows sum to the session total.
  assert.equal(kinds.reduce((n, k) => n + k.count, 0), inbox.sessions!.total);
});

test("sessionFiguresOf counts a session once, by the task that owns it, and leaves an exited one out", () => {
  const fleet = parityFleet();
  const figures = sessionFiguresOf({ registry: registryOf(fleet) }, visibleResidents({ registry: registryOf(fleet) }, caller));
  assert.deepEqual(figures.kinds, { ship: 1, scout: 1, plan: 1, pipeline: 0, chat: 0, bugfix: 1, document: 0, resident: 1, copilot: 1, other: 1 });
  const chat = sessionFiguresOf(
    { registry: registryOf({ sessions: [live("c")], tasks: [running("tc", "c", { kind: "chat" })] }) },
    new Map(),
  );
  assert.deepEqual([chat.total, chat.kinds.chat], [1, 1]);
});

test("counts, kindCounts and global keep their meaning beside the new block", () => {
  const inbox = inboxOf(parityFleet());
  // Tasks, as before: five running (work, idle, res, cop, gone) and two waiting (perm, review).
  assert.equal(inbox.counts.running, 5);
  assert.equal(inbox.counts.waiting, 2);
  assert.equal(inbox.counts.shelved + inbox.counts.queued, 1);
});
