// The retro band's daemon side: which retros get a tab, the stage each is read at from the signals the
// daemon already holds (the start, the worker's state, the memory review and its answer, the retro task),
// history and its order, the tasks `+ Any task` lists, and `GET /dispatch/retros` behind Headless mode.
import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { HomeDispatchRetroBandSchema } from "../src/shared/home-dispatch-retro-band.ts";
import { HomeDispatchInboxItemSchema } from "../src/shared/home-dispatch.ts";
import type { OutcomeReason, TaskOutcomeValue } from "../src/shared/outcome-ledger.ts";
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
const dbs = await import("../src/server/db.ts");
const { closeDb, openDb, recordRetroTask, bindTaskWorkEpisode } = await import("../src/server/db.ts");
const { insertRetroReport, insertTaskOutcome } = await import("../src/server/outcome-ledger/store.ts");
const { OUTCOME_LEDGER_FLAG_ID } = await import("../src/shared/outcome-ledger.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { COMMIT_GRACE_MS, COMMIT_IDLE_MS, STALL_MS, buildRetroBand, readRetro } = await import("../src/server/home-dispatch/retro-band.ts");
const { RETRO_SESSION_INTENT_LEAD, RETRO_TASK_TITLE_PREFIX } = await import("../src/shared/retro-task.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
openDb();

const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };
const cli = { caller: { surface: "cli" as const, repoRoot: null }, sessionId: null, allRepos: true };

beforeEach(() => {
  // Each test starts with no retro recorded and no worker bound: both outlive a registry, and a leftover would be a subject.
  openDb().exec("DELETE FROM session_retro_starts; DELETE FROM task_work_episode_bindings;");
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

test("a retro review stays on the band, and marked in the inbox, after its worker's row is removed", () => {
  const s = scene();
  const w = worker(s, "/repo/gone", "Vega");
  s.registry.markRetroStarted(w.session.id);
  const retro = s.tasks.create({
    repoRoot: "/repo/gone", title: `${RETRO_TASK_TITLE_PREFIX}Vega`, kind: "ship", agent: "claude", backlog: true,
    intent: `${RETRO_SESSION_INTENT_LEAD}, and\n\nSession: Vega (${w.session.id})\n`,
  });
  const retroSession = s.registry.registerSdkSession({ id: "sdk:retro-band:gone", agent: "claude", name: "Retro", cwd: "/repo/gone", agentSessionId: "agent:retro-band:gone" });
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "running", sessionId: retroSession.id, updatedAt: Date.now() });
  recordRetroTask(w.session.id, retro.id, Date.now());
  // The work binding is what survives the worker: removing the row clears the task's own session id.
  bindTaskWorkEpisode({ taskId: w.task.id, episodeId: "episode-gone", sessionId: w.session.id, agentSessionId: w.session.agentSessionId!, branch: "work/gone", prUrl: null, prHeadSha: null, mergedAt: null, boundAt: Date.now() - 2_000, updatedAt: Date.now() });
  s.reviews.create(retroSession.id, "plan-decisions", "Retro", BODY, DECISIONS);

  (s.registry as unknown as { remove(id: string, reason: string): void }).remove(w.session.id, "retired");
  assert.equal(s.registry.getSession(w.session.id), undefined, "the worker's row is gone");

  const band = buildRetroBand(s.deps, cli, 3);
  const mine = band.retros.find((r) => r.id === w.task.id);
  assert.equal(mine?.stage, "review", "the review still has its place on the band");
  assert.equal(mine?.review?.taskId, retro.id);
  const marked = buildInbox(s.deps, { caller: cli.caller, sessionId: null, allRepos: true }, Date.now()).items.some((i) => i.pending?.retroReview === true);
  assert.equal(marked, true, "and the Answer dialog still leaves it to the band");
});

/** A worker with a linked retro task of its own, a pending-or-answered review on the retro's session, the worker's row then removed. */
function removedWorkerRetro(s: Scene) {
  const w = worker(s, "/repo/orphan", "Vega");
  s.registry.markRetroStarted(w.session.id);
  const retro = s.tasks.create({ repoRoot: "/repo/orphan", title: `${RETRO_TASK_TITLE_PREFIX}Vega`, kind: "ship", agent: "claude", backlog: true, intent: "x" });
  const retroSession = s.registry.registerSdkSession({ id: `sdk:retro-band:orphan:${retro.id}`, agent: "claude", name: "Retro", cwd: "/repo/orphan", agentSessionId: `agent:orphan:${retro.id}` });
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "running", sessionId: retroSession.id, updatedAt: Date.now() });
  recordRetroTask(w.session.id, retro.id, Date.now());
  (s.registry as unknown as { remove(id: string, reason: string): void }).remove(w.session.id, "retired");
  return { w, retro, retroSession };
}

test("a start kept for a running retro task is released when that task finishes or is deleted", () => {
  const s = scene();
  const a = removedWorkerRetro(s);
  assert.equal(dbs.loadRetroStarts().has(a.w.session.id), true, "kept while its retro task runs");
  s.registry.upsertTask({ ...s.registry.getTask(a.retro.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  assert.equal(dbs.loadRetroStarts().has(a.w.session.id), false, "released when the retro task is terminal");
  const b = removedWorkerRetro(s);
  assert.equal(dbs.loadRetroStarts().has(b.w.session.id), true);
  s.registry.removeTask(b.retro.id);
  assert.equal(dbs.loadRetroStarts().has(b.w.session.id), false, "released when the retro task is deleted");
});

test("a retro whose linked task was deleted, with its worker still present, is not a Started tab with a running clock", () => {
  const s = scene();
  const r = retroing(s);
  recordRetroTask(r.session.id, "task-that-is-gone", Date.now() - 1_000);
  const got = readRetro(s.deps, { ...r.subject(), retroTaskId: "task-that-is-gone" }, Date.now());
  assert.equal(got.stage, "done");
});

test("a finished retro task whose session row is gone still shows the memories that were approved", () => {
  const s = scene();
  const w = worker(s, "/repo/hist", "Vega");
  s.registry.markRetroStarted(w.session.id);
  const retro = s.tasks.create({ repoRoot: "/repo/hist", title: `${RETRO_TASK_TITLE_PREFIX}Vega`, kind: "ship", agent: "claude", backlog: true, intent: "x" });
  const retroSession = s.registry.registerSdkSession({ id: "sdk:retro-band:hist", agent: "claude", name: "Retro", cwd: "/repo/hist", agentSessionId: "agent:hist" });
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "running", sessionId: retroSession.id, updatedAt: Date.now() });
  bindTaskWorkEpisode({ taskId: retro.id, episodeId: "episode-hist", sessionId: retroSession.id, agentSessionId: "agent:hist", branch: "retro/hist", prUrl: null, prHeadSha: null, mergedAt: null, boundAt: Date.now() - 2_000, updatedAt: Date.now() });
  const review = s.reviews.create(retroSession.id, "plan-decisions", "Retro", BODY, DECISIONS);
  s.reviews.resolve(review.id, "answer", "answered", "human", DECISIONS.map((d) => ({ decisionId: d.id, selected: ["add"], other: null })));
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  (s.registry as unknown as { remove(id: string, reason: string): void }).remove(retroSession.id, "retired");
  const subject = { task: s.registry.getTask(w.task.id)!, session: s.registry.getSession(w.session.id)!, startedAt: Date.now() - 5_000, retroTaskId: retro.id };
  const got = readRetro(s.deps, subject, Date.now() + COMMIT_GRACE_MS * 2);
  assert.equal(got.stage, "done");
  assert.deepEqual(got.done?.memories.map((m) => m.decision), ["commit", "commit"], "the approved memories are not read as none proposed");
});

// ---- the whole answer -------------------------------------------------------------------

test("offers carry the daemon's reasons and what starting will do; the caller's repository comes first", () => {
  const s = scene();
  // Real directories, so "the caller's repository" is a path that exists and not a spelling.
  const otherRepo = realpathSync(tempDir("retro-band-other-"));
  const hereRepo = realpathSync(tempDir("retro-band-here-"));
  const a = worker(s, otherRepo, "Echo");
  const b = worker(s, hereRepo, "Nova");
  for (const w of [a, b]) patchSession(s, w.session.id, { inspector: inspector(), retro: { reasons: ["corrections", "findings"] }, state: "idle" });
  // Echo changed after Nova, so recency alone would put Echo first: only the repository rule puts Nova ahead.
  s.registry.upsertTask({ ...s.registry.getTask(a.task.id)!, updatedAt: Date.now() + 1_000 });
  const band = buildRetroBand(s.deps, { caller: { surface: "cli", repoRoot: hereRepo }, sessionId: null, allRepos: false }, 3);
  HomeDispatchRetroBandSchema.parse(band);
  assert.deepEqual(band.retros.map((r) => [r.worker, r.stage, r.because, r.startsAs]), [
    ["Nova", "offered", ["you steered it", "it resolved Inspector findings"], "typed"],
    ["Echo", "offered", ["you steered it", "it resolved Inspector findings"], "typed"],
  ].map((row) => row));
  assert.deepEqual(band.retros.map((r) => r.inThisRepo), [true, false], "the caller's own repository is flagged, and first");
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

// ---- the ledger never decides a retro that is still waiting on the person ---------------------

const ledgerOn = (on: boolean): void => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: OUTCOME_LEDGER_FLAG_ID, enabled: on }).ok, true);
};

let rowSerial = 0;
/** One ledger row for a task, settled `at` with this reason: the shape the work task's own completion writes, or a retro's report. */
function ledgerRow(task: { id: string; title: string; sessionId: string | null }, reason: OutcomeReason, outcome: TaskOutcomeValue | null, over: { at?: number; reviewId?: string | null; retroTaskId?: string | null } = {}): void {
  rowSerial += 1;
  const at = over.at ?? Date.now();
  insertTaskOutcome({
    id: `outcome-${rowSerial}`, taskId: task.id, completedAt: at, episodeId: null, sessionId: task.sessionId, repoRoot: "/repo/band",
    taskTitle: task.title, taskKind: "ship", origin: null, outcome, reason, retroReasons: [], reviewId: over.reviewId ?? null,
    retroTaskId: over.retroTaskId ?? null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: at,
  });
}

test("a pending review stays Needs your review when the work task's own completion row settles with no lesson", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const r = retroing(s);
    const review = r.review();
    ledgerRow({ ...r.task, sessionId: r.session.id }, "clean", "no-lesson");
    const got = read(s, r);
    assert.equal(got.stage, "review", "the immediate clean-completion row is not this retro's outcome");
    assert.equal(got.review?.reviewId, review.id);
  } finally {
    ledgerOn(false);
  }
});

test("without a review, only a retro's own settlement ends the retro; a clean completion row does not", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const r = retroing(s);
    patchSession(s, r.session.id, { state: "working" });
    ledgerRow({ ...r.task, sessionId: r.session.id }, "clean", "no-lesson");
    assert.equal(read(s, r).stage, "drafting", "a completion with nothing to learn says nothing of the retro");

    const quiet = retroing(s);
    ledgerRow({ ...quiet.task, sessionId: quiet.session.id }, "nothing-to-propose", "no-lesson");
    const done = read(s, quiet);
    assert.equal(done.stage, "done");
    assert.match(done.done?.nothing ?? "", /found nothing worth keeping/);
  } finally {
    ledgerOn(false);
  }
});

test("a settlement that names another review, or came before the retro started, is not this retro's", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const r = retroing(s);
    const review = r.review();
    s.reviews.resolve(review.id, "answer", "answered", "human", DECISIONS.map((d) => ({ decisionId: d.id, selected: ["skip"], other: null })));
    ledgerRow({ ...r.task, sessionId: r.session.id }, "committed", "lesson", { reviewId: "someone-elses-review" });
    ledgerRow({ ...r.task, sessionId: r.session.id }, "none-approved", "no-lesson", { at: 1 });
    const got = read(s, r);
    assert.equal(got.stage, "done", "the review itself says every memory was skipped");
    assert.match(got.done?.nothing ?? "", /you skipped every memory/, "neither row was read as this retro's outcome");
  } finally {
    ledgerOn(false);
  }
});

test("a retro task's own report settles the retro task's row, and the worker's clean row does not", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const w = worker(s, "/repo/exited", "Vega");
    s.registry.markRetroStarted(w.session.id);
    const retro = s.tasks.create({ repoRoot: "/repo/exited", title: "Look back", kind: "ship", agent: "claude", backlog: true, intent: "No marker the daemon could match on." });
    recordRetroTask(w.session.id, retro.id, Date.now() - 1_000);
    const retroSession = s.registry.registerSdkSession({ id: "sdk:retro-band:ledger", agent: "claude", name: "Retro", cwd: "/repo/exited", agentSessionId: "agent:retro-band:ledger" });
    s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "done", sessionId: retroSession.id, completedAt: Date.now(), updatedAt: Date.now() });
    const subject = { task: s.registry.getTask(w.task.id)!, session: s.registry.getSession(w.session.id)!, startedAt: Date.now() - 5_000, retroTaskId: retro.id };
    ledgerRow({ ...w.task, sessionId: w.session.id }, "clean", "no-lesson");
    assert.equal(readRetro(s.deps, subject, Date.now()).done?.nothing, "the retro ended without proposing memories", "the retro task ended, and the clean row said nothing more");
    ledgerRow({ ...retro, sessionId: retroSession.id }, "nothing-to-propose", "no-lesson");
    assert.match(readRetro(s.deps, subject, Date.now()).done?.nothing ?? "", /found nothing worth keeping/, "the retro task's own row decides it");
  } finally {
    ledgerOn(false);
  }
});

// ---- how a retro task is found ---------------------------------------------------------

/** An answered review whose memories are all "add", on a worker that stays alive, with the ledger on. */
function answeredAdd(s: Scene) {
  const r = retroing(s);
  const review = r.review();
  s.reviews.resolve(review.id, "answer", "answered", "human", DECISIONS.map((d) => ({ decisionId: d.id, selected: ["add"], other: null })));
  return { r, review };
}

test("with the ledger on, a retro that has not reported stays Committing while the worker is recently idle, then reads as not confirmed", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const { r, review } = answeredAdd(s);
    patchSession(s, r.session.id, { state: "idle" });
    const resolvedAt = s.registry.getReview(review.id)!.resolvedAt!;
    patchSession(s, r.session.id, { state: "idle", lastActivity: resolvedAt });
    assert.equal(read(s, r, resolvedAt + COMMIT_GRACE_MS * 10).stage, "committing", "no report yet, and the retro has not ended");
    const stale = read(s, r, resolvedAt + COMMIT_IDLE_MS + 1);
    assert.equal(stale.stage, "done", "idle past the bound with nothing reported");
    assert.match(stale.done?.nothing ?? "", /ended before the memories were recorded as written/);
  } finally {
    ledgerOn(false);
  }
});

test("an unreported typed retro: a work task that finished before the answer does not end it, one that finished after does", () => {
  ledgerOn(true);
  try {
    const finish = (s: Scene, taskId: string, completedAt: number) => s.registry.upsertTask({ ...s.registry.getTask(taskId)!, status: "done", completedAt, updatedAt: completedAt });
    const readAt = (s: Scene, r: ReturnType<typeof retroing>, resolvedAt: number, offset: number) =>
      readRetro(s.deps, { ...r.subject(), task: s.registry.getTask(r.task.id)! }, resolvedAt + offset);

    const before = scene();
    const a = answeredAdd(before);
    const resolvedA = before.registry.getReview(a.review.id)!.resolvedAt!;
    finish(before, a.r.task.id, resolvedA - 60_000);
    patchSession(before, a.r.session.id, { state: "idle", lastActivity: resolvedA });
    assert.equal(readAt(before, a.r, resolvedA, 20_000).stage, "committing", "finished before the answer, idle at +20s");
    patchSession(before, a.r.session.id, { state: "awaiting_input", lastActivity: resolvedA });
    assert.equal(readAt(before, a.r, resolvedA, 20_000).stage, "committing", "waiting on a permission prompt at +20s");
    patchSession(before, a.r.session.id, { state: "idle", lastActivity: resolvedA });
    assert.equal(readAt(before, a.r, resolvedA, COMMIT_IDLE_MS + 1).stage, "done", "idle past ten minutes");

    const after = scene();
    const b = answeredAdd(after);
    const resolvedB = after.registry.getReview(b.review.id)!.resolvedAt!;
    patchSession(after, b.r.session.id, { state: "idle", lastActivity: resolvedB });
    finish(after, b.r.task.id, resolvedB + 5_000);
    const ended = readAt(after, b.r, resolvedB, 20_000);
    assert.equal(ended.stage, "done", "the work task ended after the answer");
    assert.equal(ended.done?.landed, null);
    patchSession(after, b.r.session.id, { state: "awaiting_input" });
    assert.equal(readAt(after, b.r, resolvedB, 20_000).stage, "committing", "even then, a worker waiting on a prompt is not abandoned");
  } finally {
    ledgerOn(false);
  }
});

test("a report the retro filed that waits for its task's completion confirms the memories, and names the files", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const { r, review } = answeredAdd(s);
    patchSession(s, r.session.id, { state: "idle", prUrl: "https://github.example/o/r/pull/12" });
    insertRetroReport({
      id: "report-waiting", taskId: r.task.id, episodeKey: "episode-waiting", sessionId: r.session.id, reporterTaskId: r.task.id,
      reviewId: review.id, result: "committed", commits: [{ repoRoot: "/repo/band", sha: "a".repeat(40) }],
      lessons: [{ repoRoot: "/repo/band", path: ".agents/memory/memory-one.md", change: "added", contentSha256: "b".repeat(64), commit: "a".repeat(40) }],
      outcomeId: null, reportedAt: Date.now(), attachedAt: null, updatedAt: Date.now(),
    });
    const later = s.registry.getReview(review.id)!.resolvedAt! + COMMIT_GRACE_MS + 1;
    const done = read(s, r, later);
    assert.equal(done.stage, "done");
    assert.equal(done.done?.nothing, null);
    assert.equal(done.done?.memories[0]?.file, ".agents/memory/memory-one.md");
    assert.equal(done.done?.landed?.pullRequest?.number, 12);
  } finally {
    ledgerOn(false);
  }
});

test("with the ledger on, a retro that ended without reporting shows its memories as not confirmed, never as no change", () => {
  ledgerOn(true);
  try {
    const s = scene();
    const { r } = answeredAdd(s);
    patchSession(s, r.session.id, { state: "exited" });
    const done = read(s, r);
    assert.equal(done.stage, "done");
    assert.equal(done.done?.landed, null);
    assert.deepEqual(done.done?.memories.map((m) => m.file), [null, null], "no file is claimed that nothing recorded");
    assert.match(done.done?.nothing ?? "", /ended before the memories were recorded as written/);
  } finally {
    ledgerOn(false);
  }
});

test("the task a session had when its retro started is the subject, not a task filed for it since", () => {
  const s = scene();
  const r = retroing(s);
  const later = s.tasks.create({ repoRoot: "/repo/band", title: "Filed after the retro", intent: "later", kind: "ship", agent: "claude", backlog: true });
  s.registry.upsertTask({ ...s.registry.getTask(later.id)!, status: "running", sessionId: r.session.id, createdAt: Date.now() + 60_000, updatedAt: Date.now() + 60_000 });
  // Both tasks name the session now, as a finished task and the one that took the worker over do.
  s.registry.upsertTask({ ...s.registry.getTask(r.task.id)!, sessionId: r.session.id });
  const band = buildRetroBand(s.deps, cli, 3);
  const mine = band.retros.find((retro) => retro.id === r.task.id);
  assert.ok(mine, "the retro is about the task the session was working");
  assert.notEqual(mine.stage, "offered", "it is the started retro, not an offer");
});

test("a retro task is linked to its start by id, however long its dispatch took and whatever its intent says", () => {
  const s = scene();
  const w = worker(s, "/repo/slow", "Slow");
  const retro = s.tasks.create({ repoRoot: "/repo/slow", title: "Look back", kind: "ship", agent: "claude", backlog: true, intent: "Nothing a parser could read." });
  // The route records the start after a slow dispatch returned: later than the task by far more than a second.
  const createdAt = Date.now() - 20_000;
  s.registry.upsertTask({ ...s.registry.getTask(retro.id)!, status: "running", createdAt, updatedAt: createdAt });
  recordRetroTask(w.session.id, retro.id, createdAt);
  s.registry.markRetroStarted(w.session.id);
  const band = buildRetroBand(s.deps, cli, 3);
  const row = [...band.retros, ...band.history].find((candidate) => candidate.id === w.task.id);
  assert.equal(row?.stage, "started", "the retro is under way, not Done at once");
  assert.equal(band.others.some((task) => task.taskId === retro.id), false, "and the retro task is not a task to retro");
});

test("a retro task filed in the backlog is an offer to start it, not a retro under way with a running clock", () => {
  const s = scene();
  const w = worker(s, "/repo/backlog", "Parked");
  const retro = s.tasks.create({ repoRoot: "/repo/backlog", title: "Look back", kind: "ship", agent: "claude", backlog: true, intent: "x" });
  recordRetroTask(w.session.id, retro.id, Date.now());
  s.registry.markRetroStarted(w.session.id);
  const band = buildRetroBand(s.deps, cli, 3, Date.now() + 10 * 60_000);
  const row = band.retros.find((candidate) => candidate.id === w.task.id);
  assert.equal(row?.stage, "offered", "ten minutes on, still waiting in the backlog");
  assert.equal(row?.startsAs, "backlog");
  assert.match(row?.because.join(" ") ?? "", /backlog/);
});

// ---- the stall clock --------------------------------------------------------------------

test("only an idle worker's quiet time counts: a worker waiting on a prompt is not finished, and the clock starts when it went idle", () => {
  const s = scene();
  const r = retroing(s);
  const startedAt = 1_000;
  const later = startedAt + STALL_MS * 3;
  patchSession(s, r.session.id, { state: "awaiting_input" });
  assert.equal(readRetro(s.deps, { ...r.subject(), startedAt }, later).stage, "started", "waiting on a permission prompt is waiting on someone");
  patchSession(s, r.session.id, { state: "idle", lastActivity: later - 1_000 });
  assert.equal(readRetro(s.deps, { ...r.subject(), startedAt }, later).stage, "started", "it went idle a second ago, not at the start");
  patchSession(s, r.session.id, { state: "idle", lastActivity: later - STALL_MS - 1 });
  assert.equal(readRetro(s.deps, { ...r.subject(), startedAt }, later).stage, "done", "quiet for longer than the stall");
});

test("an offered retro says what Start does when the worker cannot be typed into", () => {
  const s = scene();
  const w = worker(s, "/repo/sess", "Gone");
  patchSession(s, w.session.id, { inspector: inspector(), retro: { reasons: ["corrections"] }, state: "exited" });
  assert.equal(buildRetroBand(s.deps, cli, 3).retros.find((r) => r.worker === "Gone")?.startsAs, "session");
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
  const unfinished = worker(s, "/repo/plain", "Busy");
  const others = buildRetroBand(s.deps, cli, 3).others;
  assert.equal(others.some((o) => o.title === unfinished.task.title), false, "a task still running is not finished work to retro");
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
  // An older mod's parse of the item: the schema as it stood before the marker, derived by taking the marker out of
  // the current one. It must still accept a payload that carries the marker, and must drop it without failing.
  const pendingBefore = HomeDispatchInboxItemSchema.shape.pending.unwrap().omit({ retroReview: true });
  assert.equal("retroReview" in pendingBefore.shape, false, "the older schema has no such field");
  const older = HomeDispatchInboxItemSchema.extend({ pending: pendingBefore.optional() }).parse(items.find((i) => i.taskId === r.task.id));
  assert.equal(older.taskId, r.task.id);
  assert.equal(older.pending !== undefined && "retroReview" in older.pending, false, "the older parse drops what it does not know");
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
