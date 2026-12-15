// The Herdr app's board routes: the tree, the board's answers, a request's text and opening a
// session. Each is behind `headless-mode` (`home-dispatch-routes.test.ts`
// pins the gate); this file pins what they serve.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import type { PlanDecision } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-herdr-board-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HomeDispatchReceiptSchema } = await import("../src/shared/home-dispatch.ts");
const { HerdrTreeSchema, HerdrOpenResultSchema, HerdrRequestTextSchema, HERDR_BOARD_CALLER_ID } = await import("../src/shared/herdr-tree.ts");
const { BOARD_KEY_FILE, boardKeyPath, checkBoardKey, ensureBoardKey } = await import("../src/server/home-dispatch/herdr-board-key.ts");
const { herdrOpenHandler } = await import("../src/server/home-dispatch/herdr.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { PLAN_APPROVAL_DECISION } = await import("../src/shared/managed-plans.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const reviews = new ReviewManager(registry);
const app = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflows: { runs: () => [], localPlanPublication: () => null } as never,
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
});

const QUESTION: PlanDecision = { id: "q", question: "Keep or delete?", options: [{ id: "keep", label: "Keep" }, { id: "del", label: "Delete" }] };
const BUNDLE: PlanDecision = {
  id: PLAN_APPROVAL_DECISION, question: "Approve?",
  options: [{ id: "approve", label: "Approve final bundle" }, { id: "revise", label: "Needs revision" }],
};

/** A task with a worker session of its own, so a review can be asked on it. */
function addTask(id: string, over: Parameters<typeof mkTask>[0] = {}): string {
  const worker = `w-${id}`;
  registry.upsertTask(mkTask({ id, title: id, status: "running", sessionId: worker, createdAt: 1_000, updatedAt: 1_000, ...over }));
  return worker;
}

function managedPlan(worker: string, taskId: string, hash = "b".repeat(64)) {
  const review = reviews.create(worker, "plan-decisions", "Plan", "The plan", [BUNDLE]);
  openDb()
    .prepare(`INSERT INTO managed_plan_reviews (review_id, plan_id, revision, session_id, task_id, manifest_hash) VALUES (?, ?, 1, ?, ?, ?)`)
    .run(review.id, `plan-${review.id}`, worker, taskId, hash);
  return { review, hash };
}

const boardKey = ensureBoardKey();
const board = (answer: Record<string, unknown>, key: unknown = boardKey) =>
  app.request("/dispatch/herdr/answers", { method: "POST", headers, body: JSON.stringify({ key, answer }) });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

// ---- the board key ---------------------------------------------------------------------

test("the board key is made once, kept private, and compared exactly", () => {
  const path = boardKeyPath();
  assert.equal(path, join(home, BOARD_KEY_FILE), "it lives in the daemon's state directory");
  assert.match(boardKey, /^[0-9a-f]{64}$/);
  assert.equal(ensureBoardKey(), boardKey, "every install hands out the same key");
  assert.equal(statSync(path).mode & 0o777, 0o600, "readable by its owner only");
  assert.equal(checkBoardKey(boardKey), true);
  for (const wrong of ["", "x", boardKey.slice(1), `${boardKey}0`, boardKey.toUpperCase()]) assert.equal(checkBoardKey(wrong), false, JSON.stringify(wrong));
});

test("no key made yet means no key matches", () => {
  const empty = join(home, "elsewhere", BOARD_KEY_FILE);
  mkdirSync(join(home, "elsewhere"), { recursive: true });
  assert.equal(checkBoardKey(boardKey, empty), false);
});

// ---- the tree --------------------------------------------------------------------------

const treeOf = async (query = "") => {
  const res = await app.request(`/dispatch/herdr/tree${query}`, { headers });
  assert.equal(res.status, 200, await res.clone().text());
  return HerdrTreeSchema.parse(await res.json());
};

test("the tree's Needs you is the inbox's, in the same ids and the same order", async () => {
  const older = addTask("t-older");
  const newer = addTask("t-newer");
  const failed = addTask("t-failed", { status: "failed", completedAt: 2_000, updatedAt: 2_000 });
  addTask("t-running");
  reviews.create(newer, "input", "Newer", "Keep?", [QUESTION], { now: Date.now() - 1_000 });
  reviews.create(older, "input", "Older", "Keep?", [QUESTION], { now: Date.now() - 5_000 });
  reviews.create(failed, "input", "Failed ask", "Keep?", [QUESTION], { now: Date.now() - 3_000 });

  const inbox = (await (await app.request(`/dispatch/inbox?repo=${encodeURIComponent("*")}`, { headers: cliHeaders })).json()) as { needsYou: string[] };
  assert.ok(inbox.needsYou.length >= 3, "the fixture has requests waiting");
  const tree = await treeOf();
  assert.deepEqual(tree.needsYou.map((need) => need.taskId), inbox.needsYou);
  assert.equal(tree.needsYou[0]?.taskId, "t-older", "the oldest waiting request is first");
  assert.ok(tree.needsYou.every((need) => need.alert === (need.request !== null)), "alert is a request the daemon can show");
});

test("the tree groups every task under a label, and a task needing the person is Needs you", async () => {
  const tree = await treeOf();
  const tasks = tree.groups.flatMap((group) => group.tasks);
  const labelOf = (id: string) => tasks.find((task) => task.id === id)?.label;
  assert.equal(labelOf("t-older"), "Needs you");
  assert.equal(labelOf("t-running"), "Running");
  assert.equal(labelOf("t-failed"), "Needs you", "a failed task with a pending request is waiting, as the inbox says");
});

test("the counter holds while nothing shown changes, moves when something does, and a stale one answers at once", async () => {
  const first = await treeOf();
  assert.equal((await treeOf()).seq, first.seq, "a read that changed nothing keeps the counter");
  addTask("t-new-row");
  const next = await treeOf();
  assert.ok(next.seq > first.seq);
  const started = Date.now();
  const stale = await treeOf(`?since=${first.seq}`);
  assert.equal(stale.seq, next.seq);
  assert.ok(Date.now() - started < 1_000, "a counter the tree already left does not wait");
});

test("a malformed since is a 400", async () => {
  assert.equal((await app.request("/dispatch/herdr/tree?since=-1", { headers })).status, 400);
  assert.equal((await app.request("/dispatch/herdr/tree?since=soon", { headers })).status, 400);
});

// ---- the board's answers ---------------------------------------------------------------

test("a wrong or missing key is refused before anything is read", async () => {
  const worker = addTask("t-key");
  const review = reviews.create(worker, "input", "Q", "Keep?", [QUESTION]);
  const answer = { action: "answer", taskId: "t-key", reviewId: review.id, option: "Keep" };
  const wrong = await board(answer, "0".repeat(64));
  assert.equal(wrong.status, 403);
  assert.match(await errorOf(wrong), /panels' key/);
  assert.equal((await board(answer, "")).status, 400, "an empty key does not parse");
  const missing = await app.request("/dispatch/herdr/answers", { method: "POST", headers, body: JSON.stringify({ answer }) });
  assert.equal(missing.status, 400, "the body does not parse without a key");
  assert.equal(registry.getReview(review.id)?.status, "pending", "nothing was settled");
});

test("an option answer through the board settles the review as the board and returns the receipt", async () => {
  const worker = addTask("t-opt");
  const review = reviews.create(worker, "input", "Q", "Keep?", [QUESTION]);
  const res = await board({ action: "answer", taskId: "t-opt", reviewId: review.id, option: "Keep" });
  assert.equal(res.status, 200, await res.clone().text());
  const receipt = HomeDispatchReceiptSchema.parse(await res.json());
  assert.deepEqual({ reviewId: receipt.reviewId, taskId: receipt.taskId, sent: receipt.sent }, { reviewId: review.id, taskId: "t-opt", sent: "Keep" });
  const settled = registry.getReview(review.id)!;
  assert.equal(settled.status, "answered");
  assert.equal(settled.resolvedBy, `home:${HERDR_BOARD_CALLER_ID}`);
});

test("a plan is approved at its current revision only, and `mctl`'s own route still refuses it", async () => {
  const worker = addTask("t-plan");
  const { review, hash } = managedPlan(worker, "t-plan");

  const viaMctl = await app.request("/dispatch/answers", {
    method: "POST", headers: cliHeaders,
    body: JSON.stringify({ sessionId: "mctl", cwd: home, fromForm: true, action: "approve_plan", taskId: "t-plan", reviewId: review.id, revisionHash: hash }),
  });
  assert.equal(viaMctl.status, 403, "a worker running mctl cannot approve");

  const stale = await board({ action: "approve_plan", taskId: "t-plan", reviewId: review.id, revisionHash: "c".repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(await errorOf(stale), "the plan changed; show the new revision before approving");
  assert.equal(registry.getReview(review.id)?.status, "pending");

  const ok = await board({ action: "approve_plan", taskId: "t-plan", reviewId: review.id, revisionHash: hash });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(HomeDispatchReceiptSchema.parse(await ok.json()).reviewId, review.id);
  assert.notEqual(registry.getReview(review.id)?.status, "pending");
});

test("an answer for a request that is not there is refused in words", async () => {
  const res = await board({ action: "answer", taskId: "t-nobody", reviewId: "no-such-review", option: "Keep" });
  assert.ok(res.status >= 400 && res.status < 500, String(res.status));
  assert.equal(typeof (await errorOf(res)), "string");
});

// ---- a request's text ------------------------------------------------------------------

test("a request's text is its review's title and body, and an unknown one is 404", async () => {
  const worker = addTask("t-text");
  const review = reviews.create(worker, "input", "Keep the cache?", "Keep it, or drop it?", [QUESTION]);
  const res = await app.request(`/dispatch/herdr/requests/${review.id}`, { headers });
  assert.equal(res.status, 200);
  assert.deepEqual(HerdrRequestTextSchema.parse(await res.json()), { title: "Keep the cache?", text: "Keep it, or drop it?" });
  const missing = await app.request("/dispatch/herdr/requests/no-such-review", { headers });
  assert.equal(missing.status, 404);
  assert.match(await errorOf(missing), /no such request/);
});

// ---- opening a session -----------------------------------------------------------------

/** The open route on its own, with the terminal backends faked, so no Herdr app is touched. */
function openApp(terminals: Parameters<typeof herdrOpenHandler>[1]) {
  const sessions = new Map([["s-1", { id: "s-1", name: "Steve", cwd: "/work/repo", task: { title: "Fix logging" } }], ["s-2", { id: "s-2", name: "Nova", cwd: null }]]);
  const deps = { registry: { getSession: (id: string) => sessions.get(id) } } as never;
  return new Hono().post("/open/:id", herdrOpenHandler(deps, terminals));
}
const post = (app: Hono, id: string) => app.request(`/open/${id}`, { method: "POST" });

test("opening a session in the Herdr app focuses its terminal", async () => {
  const focused: string[] = [];
  const res = await post(openApp({
    show: () => ({ terminal: "term-1" }),
    focus: async (session) => { focused.push(session.id); return { ok: true }; },
    open: async () => assert.fail("a session already in the app opens nothing"),
  }), "s-1");
  assert.equal(res.status, 200);
  assert.deepEqual(HerdrOpenResultSchema.parse(await res.json()), { ok: true, opened: false, terminal: "term-1" });
  assert.deepEqual(focused, ["s-1"]);
});

test("a session in another multiplexer opens a terminal running its attach command, named for its task", async () => {
  const specs: unknown[] = [];
  const res = await post(openApp({
    show: () => ({ argv: ["/bin/tmux", "attach", "-t", "s-1"] }),
    focus: async () => assert.fail("nothing to focus"),
    open: async (spec) => { specs.push(spec); return { ok: true, opened: true, terminal: "term-9" }; },
  }), "s-1");
  assert.equal(res.status, 200);
  assert.deepEqual(specs, [{ sessionId: "s-1", name: "Fix logging", cwd: "/work/repo", argv: ["/bin/tmux", "attach", "-t", "s-1"] }]);
  assert.deepEqual(await res.json(), { ok: true, opened: true, terminal: "term-9" });
});

test("opening refuses with a reason: no session, nothing to show, a focus the app could not do, an open that failed", async () => {
  const nothing = openApp({ show: () => null, focus: async () => ({ ok: true }), open: async () => ({ ok: true, opened: true, terminal: null }) });
  const missing = await post(nothing, "s-none");
  assert.equal(missing.status, 404);
  assert.equal(HerdrOpenResultSchema.parse(await missing.json()).ok, false);
  const none = await post(nothing, "s-1");
  assert.equal(none.status, 409);
  assert.match(((await none.json()) as { error: string }).error, /no terminal to show/);

  const unfocusable = await post(openApp({ show: () => ({ terminal: "t" }), focus: async () => ({ ok: false, error: "the Herdr app is not running" }), open: async () => assert.fail("unused") }), "s-1");
  assert.equal(unfocusable.status, 409);
  assert.deepEqual(await unfocusable.json(), { ok: false, error: "the Herdr app is not running" });

  const failed = await post(openApp({ show: () => ({ argv: ["x"] }), focus: async () => ({ ok: true }), open: async () => ({ ok: false, error: "the Herdr app could not open a terminal" }) }), "s-2");
  assert.equal(failed.status, 409);
  assert.deepEqual(await failed.json(), { ok: false, error: "the Herdr app could not open a terminal" });
});

// ---- registration ----------------------------------------------------------------------

test("registration says whether the panels are installed, only with Headless mode on, from the Herdr app home named by the environment", async () => {
  const appHome = join(home, "herdr-app-home");
  const previous = process.env.HERDR_APP_HOME;
  process.env.HERDR_APP_HOME = appHome; // a scratch home: the operator's is never read
  try {
    const register = async () => {
      const res = await app.request("/dispatch/sessions", {
        method: "POST", headers,
        body: JSON.stringify({
          sessionId: "home-board", harness: "claude", cwd: home, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
          interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
        }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { herdrAppBoard?: boolean }).herdrAppBoard;
    };
    assert.equal(await register(), false, "nothing installed");

    // The real installer on a copy of the shipped files, so the status reads what Setup writes.
    const { installHerdrPanels } = await import("../src/server/herdr-panels/install.ts");
    const { panelMods } = await import("../src/server/herdr-panels/mods.ts");
    const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", "herdr-app", name), "utf8");
    for (const dir of ["layouts", "mods/sheet-tabs"]) mkdirSync(join(appHome, dir), { recursive: true });
    writeFileSync(join(appHome, "layouts", "main.json"), fixture("main.layout.json"));
    writeFileSync(join(appHome, "mods", "sheet-tabs", "main.js"), fixture("sheet-tabs.main.js"));
    writeFileSync(join(appHome, "keys.json"), fixture("keys.json"));
    const installed = installHerdrPanels({ env: process.env, home: "/unused", tokenFile: join(home, "token"), boardKey: () => "k".repeat(64), panelMods });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.equal(await register(), true, "installed with Headless mode on");

  } finally {
    if (previous === undefined) delete process.env.HERDR_APP_HOME;
    else process.env.HERDR_APP_HOME = previous;
  }
});

test("the tree lists the registry's resident profiles with their roster status, and a task carries its harness", async () => {
  const { ResidentProfileRevisionSchema } = await import("../src/shared/residents.ts");
  const settings = ResidentProfileRevisionSchema.parse({ identity: { name: "Tech Lead" }, workspace: { defaultRepoRoot: "/work/mc" } });
  registry.upsertResidentProfile({ id: "p-tech-lead", name: "Tech Lead", revision: 1, archivedAt: null, createdAt: 1, updatedAt: 1, settings } as never);
  addTask("t-agent");
  const tree = await treeOf();
  const lead = tree.residents.find((resident) => resident.id === "p-tech-lead");
  assert.deepEqual(lead && { name: lead.name, status: lead.status, nextWakeAt: lead.nextWakeAt }, { name: "Tech Lead", status: "not-running", nextWakeAt: null });
  assert.equal(tree.canStartResidents, true);
  const task = tree.groups.flatMap((group) => group.tasks).find((candidate) => candidate.id === "t-agent");
  assert.equal(task?.agent, "claude");
});
