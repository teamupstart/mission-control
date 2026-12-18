// The retro band's daemon side: which retros get a tab, the stage each is read at from the signals the
// daemon already holds (the start, the worker's state, the memory review and its answer, the retro task),
// history and its order, the tasks `+ Any task` lists, and `GET /dispatch/retros` behind Headless mode.
import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { HomeDispatchRetroBandSchema } from "../src/shared/home-dispatch-retro-band.ts";
import { HomeDispatchInboxItemSchema } from "../src/shared/home-dispatch.ts";
import type { InspectorSummary, PlanDecision, Session } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-retro-band-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { COMMIT_GRACE_MS, STALL_MS, buildRetroBand, readRetro } = await import("../src/server/home-dispatch/retro-band.ts");
const { RETRO_SESSION_INTENT_LEAD, RETRO_TASK_TITLE_PREFIX } = await import("../src/shared/retro-task.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
openDb();

const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };
const cli = { caller: { surface: "cli" as const, repoRoot: null }, sessionId: null, allRepos: true };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
});

let serial = 0;

function scene() {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, reviews, tasks, queues: new QueueManager(registry) });
  return { registry, reviews, tasks, app, deps: { registry, workflows: undefined } };
}
type Scene = ReturnType<typeof scene>;

const patchSession = (s: Scene, id: string, over: Partial<Session>): void => {
  const sessions = (s.registry as unknown as { sessions: Map<string, Session> }).sessions;
  sessions.set(id, { ...sessions.get(id)!, ...over });
};

function inspector(): InspectorSummary {
  return {
    prKey: "owner/repo#1", url: "https://github.example/owner/repo/pull/1", mode: "live", open: 0, postedOpen: 0, round: 1,
    lastReviewedAt: 1_700_000_000_000, failed: false, reviewedHeadSha: "a".repeat(40), observedHeadSha: "a".repeat(40), cleanReviewHeadSha: "a".repeat(40),
  };
}

/** A worker with a running task bound to it, in `repo`. */
function worker(s: Scene, repo = "/repo/band", name = "Nova") {
  serial += 1;
  const session = s.registry.registerSdkSession({ id: `sdk:retro-band:${serial}`, agent: "claude", name, cwd: repo, agentSessionId: `agent:retro-band:${serial}` });
  const task = s.tasks.create({ repoRoot: repo, title: `Work ${serial}`, intent: "do it", kind: "ship", agent: "claude", backlog: true });
  s.registry.upsertTask({ ...task, status: "running", sessionId: session.id, updatedAt: Date.now() });
  return { session, task };
}

const MEMORY = (id: string): PlanDecision => ({
  id, question: `Commit ${id}?`, allowOther: true,
  options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }],
});
const BODY = "## memory-one: the first memory\nFirst memory text.\n\nEvidence: turn 4.\n\n## `memory-two`\nSecond text.";
const DECISIONS = [MEMORY("memory-one"), MEMORY("memory-two")];

/** Starts the retro for a worker and files its memory review, as a retro typed into it would. */
function retroing(s: Scene, over: { repo?: string; name?: string } = {}) {
  const w = worker(s, over.repo, over.name);
  s.registry.markRetroStarted(w.session.id);
  const startedAt = Date.now() - 1_000;
  const review = () => s.reviews.create(w.session.id, "plan-decisions", "Retro", BODY, DECISIONS);
  return { ...w, review, subject: () => ({ task: s.registry.getTask(w.task.id)!, session: s.registry.getSession(w.session.id)!, startedAt }) };
}

const read = (s: Scene, r: ReturnType<typeof retroing>, now = Date.now()) => readRetro(s.deps, r.subject(), now);

// ---- the stage, read from each signal --------------------------------------------------

test("a retro just started, with the worker not yet working, is Started", () => {
  const s = scene();
  const r = retroing(s);
  patchSession(s, r.session.id, { state: "idle" });
  assert.equal(read(s, r).stage, "started");
});

test("the worker working with no review filed is Drafting", () => {
  const s = scene();
  const r = retroing(s);
  patchSession(s, r.session.id, { state: "working" });
  assert.equal(read(s, r).stage, "drafting");
});

test("a pending memory review is Needs your review, carrying the form and the task that answers it", () => {
  const s = scene();
  const r = retroing(s);
  const review = r.review();
  const got = read(s, r);
  assert.equal(got.stage, "review");
  assert.equal(got.stageAt, review.createdAt);
  assert.equal(got.review?.reviewId, review.id);
  assert.equal(got.review?.taskId, r.task.id);
  assert.equal(got.review?.form.decisions.length, 2);
  assert.equal(got.review?.form.body, BODY, "the whole review, never a summary");
});

test("an answered review with a memory to write is Committing while the worker works, and Done after", () => {
  const s = scene();
  const r = retroing(s);
  const review = r.review();
  s.reviews.resolve(review.id, "answer", "answered", "human", [
    { decisionId: "memory-one", selected: ["add"], other: null },
    { decisionId: "memory-two", selected: ["skip"], other: null },
  ]);
  patchSession(s, r.session.id, { state: "working" });
  assert.equal(read(s, r).stage, "committing");
  patchSession(s, r.session.id, { state: "idle" });
  const resolvedAt = s.registry.getReview(review.id)!.resolvedAt!;
  assert.equal(read(s, r, resolvedAt + COMMIT_GRACE_MS - 1).stage, "committing", "the worker has a moment to pick the answer up");
  const done = read(s, r, resolvedAt + COMMIT_GRACE_MS + 1);
  assert.equal(done.stage, "done");
  assert.deepEqual(done.done?.memories.map((m) => [m.id, m.title, m.decision, m.file]), [
    ["memory-one", "the first memory", "commit", ".agents/memory/memory-one.md"],
    ["memory-two", "memory-two", "skip", null],
  ]);
  assert.equal(done.done?.nothing, null);
  assert.equal(done.done?.landed?.followUp, false);
});

test("free text beats an option: a rewritten memory reads as Rewrite", () => {
  const s = scene();
  const r = retroing(s);
  const review = r.review();
  s.reviews.resolve(review.id, "answer", "answered", "human", [
    { decisionId: "memory-one", selected: [], other: "My own words" },
    { decisionId: "memory-two", selected: ["add"], other: null },
  ]);
  patchSession(s, r.session.id, { state: "idle" });
  const done = read(s, r, Date.now() + COMMIT_GRACE_MS * 2);
  assert.deepEqual(done.done?.memories.map((m) => m.decision), ["rewrite", "commit"]);
});

test("every memory skipped is Done at once, with no memory changes and the reason", () => {
  const s = scene();
  const r = retroing(s);
  const review = r.review();
  s.reviews.resolve(review.id, "answer", "answered", "human", DECISIONS.map((d) => ({ decisionId: d.id, selected: ["skip"], other: null })));
  const done = read(s, r);
  assert.equal(done.stage, "done");
  assert.equal(done.done?.landed, null);
  assert.match(done.done?.nothing ?? "", /you skipped every memory/);
});

test("a dismissed review is Done with nothing written, and says it was dismissed", () => {
  const s = scene();
  const r = retroing(s);
  const review = r.review();
  s.reviews.resolve(review.id, "dismiss", null);
  const done = read(s, r);
  assert.equal(done.stage, "done");
  assert.deepEqual(done.done?.memories.map((m) => m.decision), ["skip", "skip"]);
  assert.match(done.done?.nothing ?? "", /you dismissed the review/);
});

test("an idle worker that filed no review for a while has ended without proposing, and a retro task that ended says so", () => {
  const s = scene();
  const r = retroing(s);
  patchSession(s, r.session.id, { state: "idle" });
  const startedAt = 1_000;
  const quiet = readRetro(s.deps, { ...r.subject(), startedAt }, startedAt + STALL_MS + 1);
  assert.equal(quiet.stage, "done");
  assert.match(quiet.done?.nothing ?? "", /ended without proposing memories/);
  assert.equal(readRetro(s.deps, { ...r.subject(), startedAt }, startedAt + STALL_MS - 1).stage, "started");
});

test("a retro task filed for an exited worker is the vehicle: its session's review is the one, and its pull request is where it lands", () => {
  const s = scene();
  const w = worker(s, "/repo/exited", "Vega");
  s.registry.markRetroStarted(w.session.id);
  const retro = s.tasks.create({
    repoRoot: "/repo/exited", title: `${RETRO_TASK_TITLE_PREFIX}Vega`, kind: "ship", agent: "claude", backlog: true,
    intent: `${RETRO_SESSION_INTENT_LEAD}, and\n\nSession: Vega (${w.session.id})\n`,
  });
  const retroSession = s.registry.registerSdkSession({ id: "sdk:retro-band:task", agent: "claude", name: "Retro", cwd: "/repo/exited", agentSessionId: "agent:retro-band:task" });
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "running", sessionId: retroSession.id, createdAt: Date.now(), updatedAt: Date.now() });
  const subject = { task: s.registry.getTask(w.task.id)!, session: s.registry.getSession(w.session.id)!, startedAt: Date.now() - 5_000 };
  assert.equal(readRetro(s.deps, subject, Date.now()).stage, "started", "the retro task has not filed anything");

  const review = s.reviews.create(retroSession.id, "plan-decisions", "Retro", BODY, DECISIONS);
  const waiting = readRetro(s.deps, subject, Date.now());
  assert.equal(waiting.stage, "review");
  assert.equal(waiting.review?.taskId, retro.id, "answered against the retro task that owns the session");

  s.reviews.resolve(review.id, "answer", "answered", "human", DECISIONS.map((d) => ({ decisionId: d.id, selected: ["add"], other: null })));
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  patchSession(s, retroSession.id, { prUrl: "https://github.example/o/r/pull/77", gitBranch: "retro/vega" });
  const done = readRetro(s.deps, subject, Date.now());
  assert.equal(done.stage, "done");
  assert.deepEqual(done.done?.landed, { branch: "retro/vega", pullRequest: { number: 77, url: "https://github.example/o/r/pull/77" }, followUp: true });
});

// ---- the whole answer -------------------------------------------------------------------

test("offers carry the daemon's reasons and what starting will do; the caller's repository comes first", () => {
  const s = scene();
  const a = worker(s, "/repo/other", "Echo");
  const b = worker(s, "/repo/here", "Nova");
  for (const w of [a, b]) patchSession(s, w.session.id, { inspector: inspector(), retro: { reasons: ["corrections", "findings"] }, state: "idle" });
  const band = buildRetroBand(s.deps, { caller: { surface: "cli", repoRoot: "/repo/here" }, sessionId: null, allRepos: false }, 3);
  HomeDispatchRetroBandSchema.parse(band);
  assert.deepEqual(band.retros.map((r) => [r.worker, r.stage, r.because, r.startsAs]), [
    ["Nova", "offered", ["you steered it", "it resolved Inspector findings"], "typed"],
    ["Echo", "offered", ["you steered it", "it resolved Inspector findings"], "typed"],
  ].map((row) => row));
  assert.deepEqual(band.retros.map((r) => r.inThisRepo), [false, false], "a path that is not a repository is nobody's own");
  patchSession(s, a.session.id, { state: "exited" });
  assert.equal(buildRetroBand(s.deps, cli, 3).retros.find((r) => r.worker === "Echo")?.startsAs, "session", "an exited worker gets a new retro session");
});

test("a started retro is no longer offered, and finished ones are history: the newest N, never more", () => {
  const s = scene();
  const finished = [1, 2, 3, 4].map((n) => {
    const r = retroing(s, { name: `Done${n}` });
    const review = r.review();
    s.reviews.resolve(review.id, "dismiss", null);
    return r;
  });
  const live = retroing(s, { name: "Live" });
  live.review();
  const offered = worker(s, "/repo/offered", "Offered");
  patchSession(s, offered.session.id, { inspector: inspector(), retro: { reasons: ["corrections"] } });
  patchSession(s, finished[0]!.session.id, { inspector: inspector(), retro: { reasons: ["corrections"] } });

  const band = buildRetroBand(s.deps, cli, 3);
  assert.deepEqual(band.retros.map((r) => [r.worker, r.stage]).sort(), [["Live", "review"], ["Offered", "offered"]]);
  assert.equal(band.history.length, 3);
  assert.ok(band.history.every((r) => r.stage === "done"));
  assert.equal(buildRetroBand(s.deps, cli, 0).history.length, 0);
  assert.equal(buildRetroBand(s.deps, cli, 20).history.length, 4);
});

test("`+ Any task` lists finished tasks nobody was offered or started, says why one cannot be picked, and leaves retro tasks out", () => {
  const s = scene();
  const plain = worker(s, "/repo/plain", "Plain");
  s.registry.upsertTask({ ...s.registry.getTask(plain.task.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  const sessionless = s.tasks.create({ repoRoot: "/repo/none", title: "No worker", intent: "x", kind: "ship", agent: "claude", backlog: true });
  s.registry.upsertTask({ ...s.registry.getTask(sessionless.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  const retroTask = s.tasks.create({
    repoRoot: "/repo/plain", title: `${RETRO_TASK_TITLE_PREFIX}Plain`, kind: "ship", agent: "claude", backlog: true,
    intent: `${RETRO_SESSION_INTENT_LEAD}, and\n\nSession: Plain (${plain.session.id})\n`,
  });
  s.registry.upsertTask({ ...s.registry.getTask(retroTask.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  const others = buildRetroBand(s.deps, cli, 3).others;
  const byTitle = Object.fromEntries(others.map((o) => [o.title, o]));
  assert.ok(byTitle[plain.task.title]);
  assert.equal(byTitle[plain.task.title]!.unavailable, null);
  assert.match(byTitle["No worker"]?.unavailable ?? "", /no worker session/);
  assert.equal(byTitle[`${RETRO_TASK_TITLE_PREFIX}Plain`], undefined, "a retro task is not a task to retro");
});

test("the inbox marks a retro's memory review, and leaves any other form unmarked", () => {
  const s = scene();
  const r = retroing(s);
  r.review();
  const other = worker(s, "/repo/other-form", "Other");
  s.reviews.create(other.session.id, "plan-decisions", "Decide", "Body", [
    { id: "a", question: "Pick", options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] },
    { id: "b", question: "Pick", options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] },
  ]);
  const items = buildInbox(s.deps, cli).items;
  const marked = items.find((i) => i.taskId === r.task.id)?.pending;
  assert.equal(marked?.retroReview, true);
  assert.ok(marked?.form, "the form still travels, for the dashboard-style answer");
  HomeDispatchInboxItemSchema.parse(items.find((i) => i.taskId === r.task.id));
  assert.equal(items.find((i) => i.taskId === other.task.id)?.pending?.retroReview, undefined);
  // An older mod's parse of the item, from before the marker existed.
  const older = HomeDispatchInboxItemSchema.parse(items.find((i) => i.taskId === r.task.id));
  assert.equal(older.taskId, r.task.id);
});

test("the route answers the band behind Headless mode, refuses a caller with no session, and 404s with the flag off", async () => {
  const s = scene();
  const r = retroing(s);
  r.review();
  const cliHeaders = { ...headers, "x-harness-surface": "cli" };
  const res = await s.app.request(`/dispatch/retros?repo=${encodeURIComponent(home)}&history=2`, { headers: cliHeaders });
  assert.equal(res.status, 200);
  const body = HomeDispatchRetroBandSchema.parse(await res.json());
  assert.equal(body.retros.find((retro) => retro.id === r.task.id)?.stage, "review");
  assert.equal((await s.app.request(`/dispatch/retros?repo=${encodeURIComponent(home)}&history=21`, { headers: cliHeaders })).status, 400);
  assert.equal((await s.app.request("/dispatch/retros", { headers })).status, 400, "a mod caller names its session");
  assert.equal((await s.app.request("/dispatch/retros", { headers: cliHeaders })).status, 400, "the command line names its repository");

  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  const off = await s.app.request(`/dispatch/retros?repo=${encodeURIComponent(home)}`, { headers: cliHeaders });
  assert.equal(off.status, 404);
  assert.equal(((await off.json()) as { feature?: string }).feature, "headless-mode");
});
