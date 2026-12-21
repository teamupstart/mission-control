import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { Task } from "../src/shared/types.ts";
import { memoryRepo, sha256, type MemoryRepo } from "./helpers/memory-repo.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// `POST /mcp/retros/outcome`, the route behind `report_retro_outcome`, through the real
// TaskManager, registry and git: attribution, the review and commit checks, settling a row before
// and after completion, a post-merge follow-up settling its source row, replays and conflicts.
// Fake sessions and fixture repositories only; no model tokens.

const home = tempDir("mission-outcome-ledger-report-");
process.env.HARNESS_HOME = home;

const { closeDb, openDb, reserveRetroFollowup } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { OUTCOME_LEDGER_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { setLiveRetroCorrections } = await import("../src/server/outcome-ledger/evidence.ts");
const { listTaskOutcomes, listLessons } = await import("../src/server/outcome-ledger/read.ts");
const { insertTaskOutcome } = await import("../src/server/outcome-ledger/store.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { TOUR_DEMO_LABEL } = await import("../src/server/tours.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => {
  for (const table of ["retro_outcome_reports", "task_outcome_lessons", "task_outcomes", "session_retro_corrections", "reviews"]) {
    openDb().exec(`DELETE FROM ${table}`);
  }
});

const MEMORY = ".agents/memory";

function setup(t: TestContext, flag = true) {
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, flag);
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager });
  return { registry, tasks, app };
}

type Fixture = ReturnType<typeof setup>;

/** A running task in a fixture repository, with a live SDK session the route can attribute. */
function runningTask(f: Fixture, name: string, over: Partial<Task> = {}): { task: Task; repo: MemoryRepo; agentSessionId: string } {
  const repo = memoryRepo(`ledger-report-${name}-`);
  repo.commit("base", { "README.md": "base\n" });
  const sessionId = `sdk:${name}`;
  const task = mkTask({
    id: name, title: `Task ${name}`, status: "running", repoRoot: repo.root, worktreePath: repo.root, sessionId, ...over,
  });
  f.registry.upsertTask(task);
  f.registry.registerSdkSession({ id: sessionId, agent: "claude", name, cwd: repo.root, agentSessionId: `agent:${name}` });
  return { task, repo, agentSessionId: `agent:${name}` };
}

/**
 * A `request_plan_decisions` review row, resolved however the test needs. `approve` names the
 * memory slugs whose decisions the human answered `add`, as the retro skill files them.
 */
function review(
  id: string,
  sessionId: string,
  over: { status?: string; resolvedBy?: string | null; kind?: string; approve?: readonly string[] } = {},
): string {
  const slugs = over.approve ?? [];
  const decisions = slugs.map((slug) => ({
    id: slug, question: `Commit ${slug}?`, allowOther: true,
    options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }],
  }));
  const selections = slugs.map((slug) => ({ decisionId: slug, selected: ["add"], other: null }));
  openDb()
    .prepare(`INSERT INTO reviews (id, session_id, kind, title, body, status, resolved_by, created_at, resolved_at, decisions, selections)
      VALUES (?, ?, ?, 'Retro', '# Retro', ?, ?, 1, 2, ?, ?)`)
    .run(
      id, sessionId, over.kind ?? "plan-decisions", over.status ?? "answered", over.resolvedBy === undefined ? "human" : over.resolvedBy,
      slugs.length ? JSON.stringify(decisions) : null, slugs.length ? JSON.stringify(selections) : null,
    );
  return id;
}

async function report(f: Fixture, caller: { agentSessionId: string; repo: MemoryRepo }, body: Record<string, unknown>, cwd = caller.repo.root) {
  const res = await f.app.request("/mcp/retros/outcome", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ env: {}, sessionId: caller.agentSessionId, cwd, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const rowFor = (taskId: string) => {
  const rows = listTaskOutcomes({ task: taskId }).outcomes;
  assert.equal(rows.length, 1, `one row for ${taskId}`);
  return rows[0]!;
};

const reportCount = () => (openDb().prepare("SELECT COUNT(*) AS n FROM retro_outcome_reports").get() as { n: number }).n;

test("flag off: the route answers 404 and writes nothing", async (t) => {
  const f = setup(t, false);
  const caller = runningTask(f, "flag-off");
  const res = await report(f, caller, { result: "nothing-to-propose" });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: "This feature is disabled.", feature: "outcome-ledger" });
  assert.equal(reportCount(), 0);
});

test("authentication, attribution and the bounded body", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "attribution");
  const unauthorized = await f.app.request("/mcp/retros/outcome", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ env: {}, sessionId: caller.agentSessionId, result: "nothing-to-propose" }),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((await report(f, { ...caller, agentSessionId: "agent:nobody" }, { result: "nothing-to-propose" }, "/nowhere")).status, 404);
  for (const [body, why] of [
    [{ result: "nothing-to-propose", taskId: "attribution" }, "the caller cannot name a task"],
    [{ result: "committed", reviewId: "rv", commits: ["zzzzzzz"] }, "a sha is hex"],
    [{ result: "committed", reviewId: "rv" }, "committed names its commits"],
    [{ result: "none-approved" }, "none-approved names its review"],
    [{ result: "nothing-to-propose", reviewId: "rv" }, "nothing-to-propose names no review"],
    [{ result: "dismissed", reviewId: "rv", commits: ["abcdef1"] }, "commits only for committed"],
    [{ result: "committed", reviewId: "rv", commits: ["abcdef1", "abcdef2", "abcdef3", "abcdef4"] }, "at most three commits"],
  ] as const) {
    assert.equal((await report(f, caller, body)).status, 400, why);
  }
  assert.equal(reportCount(), 0);
});

test("a committed report filed before completion waits, then the completion settles the row and writes its lessons", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "before");
  const body = "---\ncategory: tooling-trap\napproval: rv-before\n---\n\n# Before\n";
  const sha = caller.repo.commit("docs(memory): before", {
    [`${MEMORY}/before.md`]: body,
    [`${MEMORY}/MEMORY.md`]: "# Memory index\n",
  });
  const reviewId = review("rv-before", "sdk:before", { approve: ["before"] });

  const filed = await report(f, caller, { result: "committed", reviewId, commits: [sha.slice(0, 10)] });
  assert.equal(filed.status, 200);
  assert.deepEqual(filed.body, { ok: true, replayed: false, outcomeId: null, targetTaskId: "before", lessons: 1 });
  assert.deepEqual(listTaskOutcomes({ task: "before" }).outcomes, [], "no row before completion");
  assert.deepEqual(listLessons({ task: "before" }).lessons, [], "no lesson is served before its report attaches");

  const replay = await report(f, caller, { result: "committed", reviewId, commits: [sha] });
  assert.equal(replay.body.replayed, true, "the full sha replays the abbreviated claim");
  const other = await report(f, caller, { result: "none-approved", reviewId });
  assert.equal(other.status, 409, "one report per completion");

  await f.tasks.complete("before", "shipped");
  const row = rowFor("before");
  assert.equal(row.outcome, "lesson");
  assert.equal(row.reason, "committed");
  assert.equal(row.reviewId, reviewId);
  assert.deepEqual(row.retroReasons, ["corrections"], "the reasons stay the evidence's");
  assert.equal(row.settledAt, row.recordedAt);
  assert.equal(row.lessons.length, 1);
  const [lesson] = row.lessons;
  const reportedAt = (openDb().prepare("SELECT reported_at FROM retro_outcome_reports").get() as { reported_at: number }).reported_at;
  assert.deepEqual(
    { ...lesson, updatedAt: 0 },
    {
      outcomeId: row.id, taskId: "before", repoRoot: caller.repo.root, path: `${MEMORY}/before.md`, change: "added",
      contentSha256: sha256(body), commit: sha, reviewId, state: "committed", approval: reviewId, prUrl: null, mergeSha: null,
      publishedAt: null, publishedSha256: null, receiptProblem: null, approvedAt: reportedAt, committedAt: reportedAt, updatedAt: 0,
    },
  );
  const attached = openDb().prepare("SELECT outcome_id, attached_at FROM retro_outcome_reports").get() as { outcome_id: string; attached_at: number };
  assert.equal(attached.outcome_id, row.id);
  assert.ok(attached.attached_at >= reportedAt);

  const after = await report(f, caller, { result: "committed", reviewId, commits: [sha] });
  assert.deepEqual(after.body, { ok: true, replayed: true, outcomeId: row.id, targetTaskId: "before", lessons: 1 });
  assert.equal(reportCount(), 1);
});

test("after completion, each result settles the pending or clean row at once", async (t) => {
  const f = setup(t);
  const cases = [
    { name: "after-none", result: "none-approved", status: "answered", outcome: "no-lesson", reason: "none-approved" },
    { name: "after-dismissed", result: "dismissed", status: "dismissed", outcome: "dismissed", reason: "dismissed" },
    { name: "after-nothing", result: "nothing-to-propose", status: null, outcome: "no-lesson", reason: "nothing-to-propose" },
  ] as const;
  for (const c of cases) {
    const caller = runningTask(f, c.name);
    const reviewId = c.status ? review(`rv-${c.name}`, `sdk:${c.name}`, { status: c.status }) : undefined;
    await f.tasks.complete(c.name, "shipped");
    const before = rowFor(c.name);
    assert.equal(before.reason, reviewId ? "retro-pending" : "clean", c.name);
    const res = await report(f, caller, { result: c.result, ...(reviewId ? { reviewId } : {}) });
    assert.equal(res.status, 200, c.name);
    assert.equal(res.body.outcomeId, before.id, c.name);
    const settled = rowFor(c.name);
    assert.deepEqual(
      { outcome: settled.outcome, reason: settled.reason, reviewId: settled.reviewId, lessons: settled.lessons },
      { outcome: c.outcome, reason: c.reason, reviewId: reviewId ?? null, lessons: [] },
      c.name,
    );
    assert.ok(settled.settledAt !== null && settled.updatedAt >= before.updatedAt, c.name);
    const again = await report(f, caller, { result: c.result, ...(reviewId ? { reviewId } : {}) });
    assert.equal(again.body.replayed, true, c.name);
    if (c.result !== "nothing-to-propose") {
      assert.equal((await report(f, caller, { result: "nothing-to-propose" })).status, 409, `${c.name}: a different second report`);
    }
  }
});

test("a committed report after completion writes its lessons under the existing row", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "after-commit");
  const reviewId = review("rv-after-commit", "sdk:after-commit");
  await f.tasks.complete("after-commit", "shipped");
  const sha = caller.repo.commit("docs(memory): late", { [`${MEMORY}/late.md`]: "late\n" });
  const res = await report(f, caller, { result: "committed", reviewId, commits: [sha] });
  assert.equal(res.status, 200);
  const row = rowFor("after-commit");
  assert.equal(row.outcome, "lesson");
  assert.deepEqual(row.lessons.map((l) => [l.path, l.change, l.contentSha256, l.commit]), [[`${MEMORY}/late.md`, "added", sha256("late\n"), sha]]);
  assert.deepEqual(listLessons({ task: "after-commit" }).lessons.map((l) => l.outcomeId), [row.id]);
});

test("refusals leave nothing written", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "refusals");
  const memory = caller.repo.commit("docs(memory): ok", { [`${MEMORY}/ok.md`]: "ok\n" });
  const noMemory = caller.repo.commit("chore: not memory", { "src.txt": "x\n" });
  const big = caller.repo.commit("docs(memory): big", { [`${MEMORY}/big.md`]: Buffer.alloc(256 * 1024 + 1, 0x62) });
  caller.repo.git("checkout", "-q", "-b", "side");
  const unreachable = caller.repo.commit("docs(memory): side", { [`${MEMORY}/side.md`]: "side\n" });
  caller.repo.git("checkout", "-q", "main");

  review("rv-foreign", "sdk:someone-else");
  review("rv-foreman", "sdk:refusals", { resolvedBy: "foreman" });
  review("rv-pending", "sdk:refusals", { status: "pending", resolvedBy: null });
  review("rv-input", "sdk:refusals", { kind: "input" });
  const good = review("rv-good", "sdk:refusals");
  const dismissed = review("rv-dismissed", "sdk:refusals", { status: "dismissed" });

  const refusals: Array<[Record<string, unknown>, RegExp]> = [
    [{ result: "none-approved", reviewId: "rv-missing" }, /not a review this session filed/],
    [{ result: "none-approved", reviewId: "rv-foreign" }, /not a review this session filed/],
    [{ result: "none-approved", reviewId: "rv-foreman" }, /not answered by a human/],
    [{ result: "none-approved", reviewId: "rv-pending" }, /not been answered yet/],
    [{ result: "none-approved", reviewId: "rv-input" }, /not a request_plan_decisions form/],
    [{ result: "dismissed", reviewId: good }, /answered, not dismissed/],
    [{ result: "none-approved", reviewId: dismissed }, /dismissed, not answered/],
    [{ result: "committed", reviewId: good, commits: ["abcdef0123"] }, /not a commit in this task's checkouts/],
    [{ result: "committed", reviewId: good, commits: [unreachable] }, /not reachable from HEAD/],
    [{ result: "committed", reviewId: good, commits: [noMemory] }, /change no memory file/],
    [{ result: "committed", reviewId: good, commits: [big] }, /larger than the 256 KiB/],
  ];
  for (const [body, error] of refusals) {
    const res = await report(f, caller, body);
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.match(String(res.body.error), error, JSON.stringify(body));
  }
  assert.equal(reportCount(), 0);
  // The good one still lands afterwards.
  assert.equal((await report(f, caller, { result: "committed", reviewId: good, commits: [memory] })).status, 200);
});

test("a review answered or dismissed in the headless pane by the person is accepted; a plain home answer is not", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "pane-answer");
  const memory = caller.repo.commit("docs(memory): ok", { [`${MEMORY}/ok.md`]: "ok\n" });
  const answered = review("rv-pane", "sdk:pane-answer", { resolvedBy: "home-approval:home-1", approve: ["ok"] });
  const plainHome = review("rv-plain-home", "sdk:pane-answer", { resolvedBy: "home:home-1" });
  const refused = await report(f, caller, { result: "none-approved", reviewId: plainHome });
  assert.equal(refused.status, 409);
  assert.match(String(refused.body.error), /not answered by a human/);
  assert.equal((await report(f, caller, { result: "committed", reviewId: answered, commits: [memory] })).status, 200);
  const other = runningTask(f, "pane-dismiss");
  const dismissed = review("rv-pane-dismissed", "sdk:pane-dismiss", { status: "dismissed", resolvedBy: "home-approval:home-1" });
  assert.equal((await report(f, other, { result: "dismissed", reviewId: dismissed })).status, 200);
});

test("residents and tour demo tasks are refused; a done task with no row is refused", async (t) => {
  const f = setup(t);
  const resident = runningTask(f, "resident", { kind: "resident" });
  assert.match(String((await report(f, resident, { result: "nothing-to-propose" })).body.error), /resident/);
  const tour = runningTask(f, "tour", { labels: [TOUR_DEMO_LABEL] });
  assert.match(String((await report(f, tour, { result: "nothing-to-propose" })).body.error), /tour/);

  // Completed while the flag was off: no row exists for the report to settle.
  const late = runningTask(f, "flag-was-off");
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, false);
  await f.tasks.complete("flag-was-off", "shipped");
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, true);
  const res = await report(f, late, { result: "nothing-to-propose" });
  assert.equal(res.status, 409);
  assert.match(String(res.body.error), /while the outcome ledger was off/);
  assert.equal(reportCount(), 0);
});

test("a post-merge follow-up settles its source task's row, with its own commit and task id", async (t) => {
  const f = setup(t);
  const source = mkTask({ id: "followup-source", title: "Source", status: "done", completedAt: 5_000, repoRoot: "/fake/source" });
  f.registry.upsertTask(source);
  insertTaskOutcome({
    id: "row-source", taskId: source.id, completedAt: 5_000, episodeId: "ep-source", sessionId: "sdk:source", repoRoot: source.repoRoot,
    taskTitle: source.title, taskKind: "ship", origin: null, outcome: null, reason: "retro-pending", retroReasons: ["corrections"],
    reviewId: null, retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 5_000,
  });
  const followup = runningTask(f, "followup-retro");
  reserveRetroFollowup({ sourceTaskId: source.id, sourceEpisodeId: "ep-source", sourceSessionId: "sdk:source", retroTaskId: "followup-retro", now: Date.now() });
  const reviewId = review("rv-followup", "sdk:followup-retro");
  const sha = followup.repo.commit("docs(memory): from the follow-up", { [`${MEMORY}/followup.md`]: "f\n" });

  const res = await report(f, followup, { result: "committed", reviewId, commits: [sha] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, replayed: false, outcomeId: "row-source", targetTaskId: source.id, lessons: 1 });
  const row = rowFor(source.id);
  assert.deepEqual(
    { outcome: row.outcome, reason: row.reason, reviewId: row.reviewId, retroTaskId: row.retroTaskId },
    { outcome: "lesson", reason: "committed", reviewId, retroTaskId: "followup-retro" },
  );
  assert.deepEqual(row.lessons.map((l) => [l.repoRoot, l.path, l.commit]), [[followup.repo.root, `${MEMORY}/followup.md`, sha]]);
  const stored = openDb().prepare("SELECT task_id, episode_key, reporter_task_id FROM retro_outcome_reports").get();
  assert.deepEqual({ ...stored }, { task_id: source.id, episode_key: "ep-source", reporter_task_id: "followup-retro" });
  assert.deepEqual(listTaskOutcomes({ task: "followup-retro" }).outcomes, [], "the follow-up has no row of its own");
});

test("a done task's report settles only its current completion, never an older row", async (t) => {
  const f = setup(t);
  const caller = runningTask(f, "current-only");
  await f.tasks.complete("current-only", "first");
  const first = rowFor("current-only");
  // Reopened, then completed again while the ledger was off: the current completion has no row.
  f.registry.upsertTask({ ...f.registry.getTask("current-only")!, status: "running", completedAt: null, outcome: null });
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, false);
  await new Promise((resolve) => setTimeout(resolve, 2));
  await f.tasks.complete("current-only", "second");
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, true);
  const res = await report(f, caller, { result: "nothing-to-propose" });
  assert.equal(res.status, 409);
  assert.match(String(res.body.error), /while the outcome ledger was off/);
  assert.deepEqual(rowFor("current-only"), first, "the earlier completion's row is untouched");
  assert.equal(reportCount(), 0);
});

test("a post-merge follow-up settles its source episode's row even while the source is running again", async (t) => {
  const f = setup(t);
  const source = mkTask({ id: "reopened-source", title: "Source", status: "running", completedAt: null, repoRoot: "/fake/source" });
  f.registry.upsertTask(source);
  insertTaskOutcome({
    id: "row-reopened", taskId: source.id, completedAt: 5_000, episodeId: "ep-merged", sessionId: null, repoRoot: source.repoRoot,
    taskTitle: source.title, taskKind: "ship", origin: null, outcome: null, reason: "retro-pending", retroReasons: ["corrections"],
    reviewId: null, retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 5_000,
  });
  const followup = runningTask(f, "reopened-retro");
  reserveRetroFollowup({ sourceTaskId: source.id, sourceEpisodeId: "ep-merged", sourceSessionId: "s", retroTaskId: "reopened-retro", now: Date.now() });
  const reviewId = review("rv-reopened", "sdk:reopened-retro");
  const res = await report(f, followup, { result: "none-approved", reviewId });
  assert.equal(res.status, 200);
  assert.equal(res.body.outcomeId, "row-reopened", "attached at once, not left waiting for a later completion");
  assert.equal(rowFor(source.id).reason, "none-approved");
  const waiting = (openDb().prepare("SELECT COUNT(*) AS n FROM retro_outcome_reports WHERE outcome_id IS NULL").get() as { n: number }).n;
  assert.equal(waiting, 0);
});

test("a follow-up whose source's merged completion was not recorded is refused", async (t) => {
  const f = setup(t);
  f.registry.upsertTask(mkTask({ id: "unrecorded-source", status: "done", completedAt: 5_000, repoRoot: "/fake/source" }));
  const followup = runningTask(f, "unrecorded-retro");
  reserveRetroFollowup({ sourceTaskId: "unrecorded-source", sourceEpisodeId: "ep-x", sourceSessionId: "s", retroTaskId: "unrecorded-retro", now: Date.now() });
  const res = await report(f, followup, { result: "nothing-to-propose" });
  assert.equal(res.status, 409);
  assert.match(String(res.body.error), /merged completion was not recorded/);
});
