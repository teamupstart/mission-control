import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, test, type TestContext } from "node:test";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { Task } from "../src/shared/types.ts";
import { checkoutAt, sha256, type MemoryRepo } from "./helpers/memory-repo.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The lesson receipt (`docs/outcome-ledger.md#the-receipt`), end to end through the real report
// route, TaskManager completion, merge stamp and git: approval at report time, the `approval:`
// key, and publication when the carrying pull request merges, read at the merge commit for a
// merge commit, a squash and a rebase. A bare origin stands in for GitHub: a second clone makes
// the merges and pushes them, so the task's own clone must fetch to read them. Fake sessions
// only; no model tokens and no network.

const home = tempDir("mission-outcome-ledger-receipt-");
process.env.HARNESS_HOME = home;

const { closeDb, bindTaskWorkEpisode, markWorkEpisodeMerged, openDb, recordWorkEpisodeRepoPr, reserveRetroFollowup } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { OUTCOME_LEDGER_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { LessonPageSchema, TaskOutcomeResponseSchema } = await import("../src/shared/outcome-ledger.ts");
const { setLiveRetroCorrections } = await import("../src/server/outcome-ledger/evidence.ts");
const { listLessons, listTaskOutcomes } = await import("../src/server/outcome-ledger/read.ts");
const { insertReportLessons, insertRetroReport, insertTaskOutcome } = await import("../src/server/outcome-ledger/store.ts");
const { drainLessonPublication, evaluateLessonPublication, queueLessonPublication, startLessonPublication, MERGE_COMMIT_WAIT_MS } =
  await import("../src/server/outcome-ledger/publish.ts");
const { answerApproves } = await import("../src/server/outcome-ledger/receipt.ts");
const { approvalKeyOf } = await import("../src/server/outcome-ledger/git.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
  await drainLessonPublication();
  for (const table of [
    "retro_outcome_reports", "task_outcome_lessons", "task_outcomes", "session_retro_corrections", "reviews",
    "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs", "retro_followups",
  ]) {
    openDb().exec(`DELETE FROM ${table}`);
  }
});

const MEMORY = ".agents/memory";
const DAY = 24 * 60 * 60_000;
let prNumber = 0;

function setup(t: TestContext, { publisher = true } = {}) {
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, true);
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  // The daemon starts publication at boot; a test that plays a restart starts it later.
  if (publisher) t.after(startLessonPublication());
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager });
  return { registry, tasks, app };
}

type Fixture = ReturnType<typeof setup>;

/** A bare origin with one base commit on `main`, and a clone of it. */
function originAndClone(name: string): { origin: string; clone: (label: string) => MemoryRepo } {
  const root = tempDir(`ledger-receipt-${name}-`);
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { stdio: "pipe" });
  const clone = (label: string): MemoryRepo => {
    const dir = join(root, label);
    execFileSync("git", ["clone", "-q", origin, dir], { stdio: "pipe" });
    const repo = checkoutAt(dir);
    repo.git("config", "user.email", "fixture@example.invalid");
    repo.git("config", "user.name", "Fixture");
    repo.git("config", "commit.gpgsign", "false");
    return repo;
  };
  const seed = clone("seed");
  seed.git("checkout", "-q", "-B", "main");
  seed.commit("base", { "README.md": "base\n", [`${MEMORY}/old-trap.md`]: "---\napproval: rv-old\n---\n\n# Old\n" });
  seed.git("push", "-q", "origin", "main");
  return { origin, clone };
}

interface Worker {
  task: Task;
  repo: MemoryRepo;
  agentSessionId: string;
  sessionId: string;
  episodeId: string;
  branch: string;
  prUrl: string;
  /** The clone GitHub's merge button stands for. */
  github: MemoryRepo;
}

/** A running task in its own clone, on a feature branch bound to a work episode with an open pull request. */
function workerTask(f: Fixture, name: string, over: Partial<Task> = {}): Worker {
  const { clone } = originAndClone(name);
  const repo = clone("work");
  const github = clone("github");
  const branch = `feat/${name}`;
  repo.git("checkout", "-q", "-b", branch);
  const sessionId = `sdk:${name}`;
  const agentSessionId = `agent:${name}`;
  const episodeId = `ep-${name}`;
  const prUrl = `https://github.com/fixture/${name}/pull/${++prNumber}`;
  const task = mkTask({ id: name, title: `Task ${name}`, status: "running", repoRoot: repo.root, worktreePath: repo.root, sessionId, ...over });
  f.registry.upsertTask(task);
  f.registry.registerSdkSession({ id: sessionId, agent: "claude", name, cwd: repo.root, agentSessionId });
  const now = Date.now();
  bindTaskWorkEpisode({
    taskId: name, episodeId, sessionId, agentSessionId, branch, prUrl, prHeadSha: null, mergedAt: null, boundAt: now, updatedAt: now,
  });
  return { task, repo, agentSessionId, sessionId, episodeId, branch, prUrl, github };
}

type Answer = { selected?: string[]; other?: string | null; chat?: boolean };

/** The retro's `request_plan_decisions` review, answered by the human: one decision per slug. */
function review(id: string, sessionId: string, answers: Record<string, Answer> = {}): string {
  const slugs = Object.keys(answers);
  const decisions = slugs.map((slug) => ({
    id: slug, question: `Commit ${slug}?`, allowOther: true,
    options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }],
  }));
  const selections = slugs.map((slug) => ({ decisionId: slug, selected: answers[slug]!.selected ?? [], other: answers[slug]!.other ?? null, ...(answers[slug]!.chat ? { chat: true } : {}) }));
  openDb()
    .prepare(`INSERT INTO reviews (id, session_id, kind, title, body, status, resolved_by, created_at, resolved_at, decisions, selections)
      VALUES (?, ?, 'plan-decisions', 'Retro', '# Retro', 'answered', 'human', 1, 2, ?, ?)`)
    .run(id, sessionId, slugs.length ? JSON.stringify(decisions) : null, slugs.length ? JSON.stringify(selections) : null);
  return id;
}

const memory = (title: string, approval: string | null) =>
  `---\ncategory: tooling-trap\ntimes-confirmed: 1\n${approval === null ? "" : `approval: ${approval}\n`}---\n\n# ${title}\n`;

async function report(f: Fixture, w: Pick<Worker, "agentSessionId" | "repo">, body: Record<string, unknown>) {
  const res = await f.app.request("/mcp/retros/outcome", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ env: {}, sessionId: w.agentSessionId, cwd: w.repo.root, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The feature branch on origin, merged into `main` the way GitHub would, from the other clone. */
function mergeOnOrigin(w: Pick<Worker, "repo" | "github" | "branch">, how: "merge" | "squash" | "rebase"): string {
  w.repo.git("push", "-q", "origin", w.branch);
  const gh = w.github;
  gh.git("fetch", "-q", "origin");
  gh.git("checkout", "-q", "-B", "main", "origin/main");
  if (how === "merge") {
    gh.git("merge", "-q", "--no-ff", "-m", "Merge pull request", `origin/${w.branch}`);
  } else if (how === "squash") {
    gh.git("merge", "-q", "--squash", `origin/${w.branch}`);
    gh.git("commit", "-q", "-m", "Squashed pull request");
  } else {
    // A rebase merge replays the branch onto a main that has moved: new commits, same files.
    gh.commit("unrelated change on main", { "OTHER.md": "moved on\n" });
    gh.git("checkout", "-q", "-B", "rebased", `origin/${w.branch}`);
    gh.git("rebase", "-q", "main");
    gh.git("checkout", "-q", "main");
    gh.git("merge", "-q", "--ff-only", "rebased");
  }
  gh.git("push", "-q", "origin", "main");
  return gh.git("rev-parse", "HEAD");
}

/** Merge tracking sees the merge, exactly as the poller hands it to the stamp. */
function stampMerge(w: Worker, mergedAt: number, mergeSha: string | null): void {
  assert.equal(markWorkEpisodeMerged(w.sessionId, w.episodeId, w.prUrl, mergedAt, mergeSha), true);
}

const lessonsOf = (taskId: string) => listLessons({ task: taskId }).lessons;

/** An approved memory committed, reported and completed: the in-session retro's usual path. */
async function committedLesson(f: Fixture, name: string, files?: Record<string, string | null>, answers?: Record<string, Answer>) {
  const w = workerTask(f, name);
  const reviewId = `rv-${name}`;
  const content = memory(name, reviewId);
  const commit = w.repo.commit("docs(memory): lesson", files ?? { [`${MEMORY}/${name}.md`]: content });
  review(reviewId, w.sessionId, answers ?? { [name]: { selected: ["add"] } });
  const filed = await report(f, w, { result: "committed", reviewId, commits: [commit] });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  await f.tasks.complete(name, "shipped");
  await drainLessonPublication();
  return { w, reviewId, content, commit };
}

test("approval: add, or a rewrite alone; anything else is not", () => {
  assert.equal(answerApproves({ decisionId: "a", selected: ["add"], other: null }), true);
  assert.equal(answerApproves({ decisionId: "a", selected: ["add"], other: "my words" }), true);
  assert.equal(answerApproves({ decisionId: "a", selected: [], other: "my words" }), true);
  assert.equal(answerApproves({ decisionId: "a", selected: ["skip"], other: null }), false);
  assert.equal(answerApproves({ decisionId: "a", selected: ["skip"], other: "my words" }), false);
  assert.equal(answerApproves({ decisionId: "a", selected: ["keep"], other: null }), false);
  assert.equal(answerApproves({ decisionId: "a", selected: ["add", "keep"], other: null }), false);
  assert.equal(answerApproves({ decisionId: "a", selected: [], other: "  " }), false);
  assert.equal(answerApproves({ decisionId: "a", selected: [], other: null, chat: true }), false);
});

test("the approval key is read from flat front matter only", () => {
  const key = (text: string) => approvalKeyOf(Buffer.from(text));
  assert.equal(key("---\ncategory: x\napproval: rv-1\n---\n# T\n"), "rv-1");
  assert.equal(key("---\r\napproval: \"rv-2\"\r\n---\r\n"), "rv-2");
  assert.equal(key("---\ncategory: x\n---\napproval: rv-3\n"), null, "after the front matter is body text");
  assert.equal(key("# T\napproval: rv-4\n"), null, "no front matter");
  assert.equal(key("---\napproval:\n---\n"), null, "an empty value");
});

for (const how of ["merge", "squash", "rebase"] as const) {
  test(`an approved, committed lesson is published when its pull request merges by ${how}`, async (t) => {
    const f = setup(t);
    const { w, reviewId, content, commit } = await committedLesson(f, `pub-${how}`);
    const [committed] = lessonsOf(w.task.id);
    assert.deepEqual(
      { state: committed!.state, approval: committed!.approval, prUrl: committed!.prUrl, problem: committed!.receiptProblem, committedAt: committed!.committedAt !== null },
      { state: "committed", approval: reviewId, prUrl: w.prUrl, problem: null, committedAt: true },
      "committed at attachment, with the carrying pull request already known",
    );
    const outcomeBefore = listTaskOutcomes({ task: w.task.id }).outcomes[0]!;

    const mergeSha = mergeOnOrigin(w, how);
    assert.throws(() => w.repo.git("cat-file", "-e", `${mergeSha}^{commit}`), "the task's clone does not have the merge yet");
    const mergedAt = Date.now() - 1_000;
    stampMerge(w, mergedAt, mergeSha);
    await drainLessonPublication();

    const [published] = lessonsOf(w.task.id);
    assert.deepEqual(
      { ...published!, approvedAt: 0, committedAt: 0, updatedAt: 0 },
      {
        outcomeId: outcomeBefore.id, taskId: w.task.id, repoRoot: w.repo.root, path: `${MEMORY}/pub-${how}.md`, change: "added",
        contentSha256: sha256(content), commit, reviewId, state: "published", approval: reviewId, prUrl: w.prUrl, mergeSha,
        publishedAt: mergedAt, publishedSha256: sha256(content), receiptProblem: null, approvedAt: 0, committedAt: 0, updatedAt: 0,
      },
    );
    const outcomeAfter = listTaskOutcomes({ task: w.task.id }).outcomes[0]!;
    assert.ok(outcomeAfter.updatedAt >= published!.updatedAt, "the outcome row moves with its lesson");

    // Served by both routes in the contract shape.
    const page = LessonPageSchema.parse(await (await f.app.request(`/api/lessons?task=${w.task.id}`, { headers: { host: "127.0.0.1:7317" } })).json());
    assert.equal(page.lessons[0]!.state, "published");
    const one = TaskOutcomeResponseSchema.parse(await (await f.app.request(`/api/outcomes/${outcomeBefore.id}`, { headers: { host: "127.0.0.1:7317" } })).json());
    assert.equal(one.outcome.lessons[0]!.publishedSha256, sha256(content));
  });
}

test("content edited after approval publishes with the problem recorded", async (t) => {
  const f = setup(t);
  const { w, content } = await committedLesson(f, "edited");
  const edited = `${content}\nA sentence nobody approved.\n`;
  w.repo.commit("docs(memory): edit after the retro", { [`${MEMORY}/edited.md`]: edited });
  stampMerge(w, Date.now(), mergeOnOrigin(w, "squash"));
  await drainLessonPublication();
  const [lesson] = lessonsOf(w.task.id);
  assert.deepEqual(
    [lesson!.state, lesson!.contentSha256, lesson!.publishedSha256, lesson!.receiptProblem],
    ["published", sha256(content), sha256(edited), "content changed after approval"],
  );
});

test("a removed lesson publishes when the file is gone at the merge, and settles when it is still there", async (t) => {
  const f = setup(t);
  const removal = { [`${MEMORY}/old-trap.md`]: null };
  const gone = await committedLesson(f, "removed", removal, { "old-trap": { selected: ["add"] } });
  assert.deepEqual(lessonsOf(gone.w.task.id).map((l) => [l.change, l.state, l.approval, l.receiptProblem]), [["removed", "committed", null, null]],
    "a removal has no key to check");
  const goneSha = mergeOnOrigin(gone.w, "merge");
  stampMerge(gone.w, Date.now(), goneSha);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(gone.w.task.id).map((l) => [l.state, l.mergeSha, l.publishedSha256]), [["published", goneSha, null]]);

  const back = await committedLesson(f, "restored", removal, { "old-trap": { selected: ["add"] } });
  back.w.repo.commit("restore it", { [`${MEMORY}/old-trap.md`]: "---\napproval: rv-old\n---\n\n# Old\n" });
  stampMerge(back.w, Date.now(), mergeOnOrigin(back.w, "merge"));
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(back.w.task.id).map((l) => [l.state, l.receiptProblem, l.mergeSha]), [["committed", "file still present at merge", null]]);
});

/** A sweep that finds nothing to do: the lesson left publication for good. */
async function assertNotSwept(taskId: string, othersWaiting = 0): Promise<void> {
  const before = lessonsOf(taskId)[0]!;
  assert.deepEqual(await evaluateLessonPublication(), { published: 0, settled: 0, waiting: othersWaiting }, "a later sweep does not evaluate it");
  assert.deepEqual(lessonsOf(taskId)[0], before, "and changes nothing");
}

test("an added lesson whose file is gone at the merge settles as file absent at merge, and leaves the sweep", async (t) => {
  const f = setup(t);
  const { w } = await committedLesson(f, "absent");
  w.repo.commit("drop the memory before merging", { [`${MEMORY}/absent.md`]: null });
  // A merge commit: a squash of an addition and its removal would have nothing to commit.
  stampMerge(w, Date.now(), mergeOnOrigin(w, "merge"));
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(w.task.id).map((l) => [l.state, l.receiptProblem, l.prUrl, l.mergeSha, l.publishedAt, l.publishedSha256]),
    [["committed", "file absent at merge", w.prUrl, null, null, null]],
  );
  await assertNotSwept(w.task.id);
});

test("an updated lesson whose file is over 256 KiB at the merge settles as file too large at merge, and leaves the sweep", async (t) => {
  const f = setup(t);
  const { w } = await committedLesson(f, "too-large");
  w.repo.commit("grow the memory past the limit", { [`${MEMORY}/too-large.md`]: Buffer.alloc(256 * 1024 + 1, 0x61) });
  stampMerge(w, Date.now(), mergeOnOrigin(w, "merge"));
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(w.task.id).map((l) => [l.state, l.receiptProblem, l.mergeSha, l.publishedSha256]),
    [["committed", "file too large at merge", null, null]],
  );
  await assertNotSwept(w.task.id);
});

test("a recorded merge sha the repository does not have, even after a fetch, waits, then after a week records merge commit unknown", async (t) => {
  const f = setup(t);
  // A sha that is well formed but that no fetch of origin will ever bring in.
  const missing = "f".repeat(40);
  const fresh = await committedLesson(f, "no-commit-fresh");
  stampMerge(fresh.w, Date.now(), missing);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(fresh.w.task.id).map((l) => [l.state, l.receiptProblem]), [["committed", null]], "waiting inside the window");
  assert.equal((await evaluateLessonPublication()).waiting, 1, "the sweep still evaluates it, and it still waits");

  const stale = await committedLesson(f, "no-commit-stale");
  stampMerge(stale.w, Date.now() - MERGE_COMMIT_WAIT_MS - DAY, missing);
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(stale.w.task.id).map((l) => [l.state, l.receiptProblem, l.mergeSha]),
    [["committed", "merge commit unknown", null]],
  );
  // The fresh lesson is still waiting; the stale one is no longer evaluated at all.
  await assertNotSwept(stale.w.task.id, 1);
});

/**
 * A merge commit the task's clone holds, but whose memory file git cannot read. The merge lands
 * a new version of the file, which the task's clone fetches as a partial clone without blobs.
 * Origin then disappears, so the lazy blob fetch fails: the commit is there and `ls-tree` lists
 * the file, but reading it errors.
 */
async function unreadableMerge(f: Fixture, name: string): Promise<{ w: Worker; mergeSha: string }> {
  const { w } = await committedLesson(f, name);
  const origin = w.repo.git("remote", "get-url", "origin");
  execFileSync("git", ["-C", origin, "config", "uploadpack.allowFilter", "true"], { stdio: "pipe" });
  w.repo.git("push", "-q", "origin", w.branch);
  const gh = w.github;
  gh.git("fetch", "-q", "origin");
  gh.git("checkout", "-q", "-B", "main", "origin/main");
  gh.git("merge", "-q", "--no-ff", "-m", "Merge pull request", `origin/${w.branch}`);
  gh.commit("edit the memory on main", { [`${MEMORY}/${name}.md`]: `${memory(name, `rv-${name}`)}\nEdited on main.\n` });
  gh.git("push", "-q", "origin", "main");
  const mergeSha = gh.git("rev-parse", "HEAD");
  for (const [key, value] of [["core.repositoryformatversion", "1"], ["extensions.partialClone", "origin"],
    ["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"]] as const) {
    w.repo.git("config", key, value);
  }
  w.repo.git("fetch", "-q", "--filter=blob:none", "origin");
  renameSync(origin, `${origin}-gone`);
  assert.doesNotThrow(() => w.repo.git("cat-file", "-e", `${mergeSha}^{commit}`), "the clone holds the merge commit");
  assert.throws(() => w.repo.git("cat-file", "-s", `${mergeSha}:${MEMORY}/${name}.md`), "but cannot read the file at it");
  return { w, mergeSha };
}

test("a merge commit git cannot read is logged and waits, then after a week records merge commit unknown", async (t) => {
  const f = setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const fresh = await unreadableMerge(f, "unreadable-fresh");
  stampMerge(fresh.w, Date.now(), fresh.mergeSha);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(fresh.w.task.id).map((l) => [l.state, l.receiptProblem]), [["committed", null]], "waiting inside the window");
  const logged = warn.mock.calls.map((call) => call.arguments.join(" "));
  assert.ok(logged.some((line) => line.includes("could not read") && line.includes("unreadable-fresh.md") && line.includes(fresh.mergeSha)),
    `the read error is logged: ${JSON.stringify(logged)}`);

  const stale = await unreadableMerge(f, "unreadable-stale");
  stampMerge(stale.w, Date.now() - MERGE_COMMIT_WAIT_MS - DAY, stale.mergeSha);
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(stale.w.task.id).map((l) => [l.state, l.receiptProblem, l.mergeSha, l.publishedAt]),
    [["committed", "merge commit unknown", null, null]],
  );
  // The fresh lesson is still waiting; the stale one is no longer evaluated at all.
  await assertNotSwept(stale.w.task.id, 1);
});

/**
 * `count` committed lessons, oldest first, each carried by its own merged pull request with no
 * merge commit known: each one waits. The last is the newest and merged over a week ago, so
 * evaluating it settles it as `merge commit unknown`. Seeded in the database alone: waiting
 * needs no git.
 */
function seedWaitingLessons(prefix: string, count: number): { late: { taskId: string; prUrl: string } } {
  let late = { taskId: "", prUrl: "" };
  for (let i = 0; i < count; i += 1) {
    const isLate = i === count - 1;
    const taskId = `${prefix}-${i}`;
    const episodeId = `ep-${taskId}`;
    const prUrl = `https://github.com/fixture/${prefix}/pull/${i + 1}`;
    const outcomeId = `o-${taskId}`;
    insertTaskOutcome({
      id: outcomeId, taskId, completedAt: 1_000 + i, episodeId, sessionId: `s-${taskId}`, repoRoot: "/fake/rotation",
      taskTitle: taskId, taskKind: "ship", origin: null, outcome: "lesson", reason: "committed", retroReasons: [],
      reviewId: "rv-rotation", retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 1_000 + i,
    });
    const report = {
      id: `r-${taskId}`, taskId, episodeKey: episodeId, sessionId: `s-${taskId}`, reporterTaskId: taskId, reviewId: "rv-rotation",
      result: "committed" as const, commits: [{ repoRoot: "/fake/rotation", sha: "c".repeat(40) }],
      lessons: [{
        repoRoot: "/fake/rotation", path: `${MEMORY}/${taskId}.md`, change: "added" as const, contentSha256: "0".repeat(64),
        commit: "c".repeat(40), approval: "rv-rotation", state: "committed" as const, receiptProblem: null, carrierEpisodeId: episodeId,
      }],
      outcomeId, reportedAt: 1_000 + i, attachedAt: 1_000 + i, updatedAt: 1_000 + i,
    };
    insertRetroReport(report);
    insertReportLessons(outcomeId, report, 1_000 + i);
    const mergedAt = isLate ? Date.now() - MERGE_COMMIT_WAIT_MS - DAY : Date.now();
    bindTaskWorkEpisode({
      taskId, episodeId, sessionId: `s-${taskId}`, agentSessionId: "agent", branch: "feat/rotation", prUrl, prHeadSha: null,
      mergedAt, boundAt: 1, updatedAt: 1,
    });
    if (isLate) late = { taskId, prUrl };
  }
  return { late };
}

test("the sweep rotates: lessons that keep waiting cannot hold its batch", async (t) => {
  setup(t, { publisher: false });
  // Fifty older lessons fill the first batch and keep waiting; the newest is the fifty-first.
  const { late } = seedWaitingLessons("rotation", 51);
  assert.deepEqual(await evaluateLessonPublication(), { published: 0, settled: 0, waiting: 50 }, "the first sweep reads the fifty oldest");
  assert.deepEqual(lessonsOf(late.taskId).map((l) => [l.state, l.receiptProblem]), [["committed", null]], "not reached yet");
  // The fifty just left waiting go to the back, so the next sweep reaches the newest first.
  assert.deepEqual(await evaluateLessonPublication(), { published: 0, settled: 1, waiting: 49 });
  assert.deepEqual(lessonsOf(late.taskId).map((l) => [l.state, l.receiptProblem]), [["committed", "merge commit unknown"]]);
});

test("a merge stamp queued beside a pending sweep is evaluated in full, not cut off by the sweep's limit", async (t) => {
  setup(t, { publisher: false });
  const { late } = seedWaitingLessons("beside", 51);
  // Queued together, as a merge stamp landing while a sweep is pending would be.
  queueLessonPublication({ sweep: true });
  queueLessonPublication({ prUrl: late.prUrl });
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(late.taskId).map((l) => [l.state, l.receiptProblem]), [["committed", "merge commit unknown"]],
    "the targeted lesson, fifty-first in age, was read");
});

test("a lesson in an attached repository is published by that repository's work_episode_prs pull request", async (t) => {
  const f = setup(t);
  const { clone } = originAndClone("attached-repo");
  const attached = clone("work");
  const attachedGithub = clone("github");
  const w = workerTask(f, "attached-primary");
  attached.git("checkout", "-q", "-b", w.branch);
  const task = { ...f.registry.getTask(w.task.id)!, extraRepos: [{
    repoRoot: attached.root, worktreePath: attached.root, branch: w.branch, provider: null, worktreeLeaseId: null, baseSha: null,
    prUrl: null, prState: null, mergedAt: null,
  }] };
  f.registry.upsertTask(task);
  const attachedPrUrl = `https://github.com/fixture/attached-repo/pull/${++prNumber}`;
  assert.equal(recordWorkEpisodeRepoPr({
    episodeId: w.episodeId, repoRoot: attached.root, sessionId: w.sessionId, taskId: w.task.id, prUrl: attachedPrUrl, prState: "open", prHeadSha: null,
  }, Date.now()), true);

  const reviewId = review("rv-attached", w.sessionId, { "attached-lesson": { selected: ["add"] } });
  const content = memory("attached-lesson", reviewId);
  // Committed in the attached repository's worktree, which is where a lesson about it belongs.
  const commit = attached.commit("docs(memory): about the attached repo", { [`${MEMORY}/attached-lesson.md`]: content });
  const filed = await report(f, { agentSessionId: w.agentSessionId, repo: attached }, { result: "committed", reviewId, commits: [commit] });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  await f.tasks.complete(w.task.id, "shipped");
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(w.task.id).map((l) => [l.repoRoot, l.state, l.prUrl]),
    [[attached.root, "committed", attachedPrUrl]],
    "pinned to the attached repository's pull request, not the primary's",
  );

  // The primary's merge does not carry it.
  stampMerge(w, Date.now(), mergeOnOrigin(w, "merge"));
  await drainLessonPublication();
  assert.equal(lessonsOf(w.task.id)[0]!.state, "committed");

  const mergeSha = mergeOnOrigin({ repo: attached, github: attachedGithub, branch: w.branch }, "squash");
  const mergedAt = Date.now() - 500;
  assert.equal(markWorkEpisodeMerged(w.sessionId, w.episodeId, attachedPrUrl, mergedAt, mergeSha), true);
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(w.task.id).map((l) => [l.state, l.prUrl, l.mergeSha, l.publishedAt, l.publishedSha256, l.receiptProblem]),
    [["published", attachedPrUrl, mergeSha, mergedAt, sha256(content), null]],
  );
});

test("a lesson the human did not approve refuses its report; nothing is written", async (t) => {
  const f = setup(t);
  const cases: Array<[string, Record<string, string | null>, Record<string, Answer>, RegExp]> = [
    ["skipped", { [`${MEMORY}/skipped.md`]: memory("skipped", "rv-skipped") }, { skipped: { selected: ["skip"] } }, /skipped\.md: the human did not approve.*"skip"/],
    ["deleted", { [`${MEMORY}/old-trap.md`]: null }, { "old-trap": { selected: ["keep"] } }, /old-trap\.md: the human did not approve.*"keep"/],
    ["chatted", { [`${MEMORY}/chatted.md`]: memory("chatted", "rv-chatted") }, { chatted: { chat: true } }, /moved to the conversation/],
  ];
  for (const [name, files, answers, error] of cases) {
    const w = workerTask(f, name);
    const commit = w.repo.commit("docs(memory): unapproved", files);
    const reviewId = review(`rv-${name}`, w.sessionId, answers);
    const res = await report(f, w, { result: "committed", reviewId, commits: [commit] });
    assert.equal(res.status, 409, name);
    assert.match(String(res.body.error), error, name);
  }
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM retro_outcome_reports").get() as { n: number }).n, 0);
});

test("a rewrite approves; no decision, a missing key and a wrong key hold the lesson at approved for good", async (t) => {
  const f = setup(t);
  const rewrite = await committedLesson(f, "rewrite", undefined, { rewrite: { other: "Their wording" } });
  assert.deepEqual(lessonsOf(rewrite.w.task.id).map((l) => [l.state, l.receiptProblem]), [["committed", null]]);

  const held: Array<[string, Record<string, Answer> | undefined, (reviewId: string) => string, string]> = [
    ["no-decision", {}, (id) => memory("no-decision", id), "no decision for this lesson"],
    ["missing-key", undefined, () => memory("missing-key", null), "missing approval key"],
    ["wrong-key", undefined, () => memory("wrong-key", "rv-someone-else"), "approval key names another review"],
  ];
  for (const [name, answers, content, problem] of held) {
    const { w } = await committedLesson(f, name, { [`${MEMORY}/${name}.md`]: content(`rv-${name}`) }, answers);
    const [lesson] = lessonsOf(w.task.id);
    assert.deepEqual([lesson!.state, lesson!.receiptProblem, lesson!.committedAt], ["approved", problem, null], name);
    stampMerge(w, Date.now(), mergeOnOrigin(w, "merge"));
    await drainLessonPublication();
    assert.equal(lessonsOf(w.task.id)[0]!.state, "approved", `${name}: published only from committed`);
  }
});

test("a pull request closed unmerged leaves its lesson committed", async (t) => {
  const f = setup(t);
  const { w } = await committedLesson(f, "abandoned");
  await evaluateLessonPublication();
  const [lesson] = lessonsOf(w.task.id);
  assert.deepEqual([lesson!.state, lesson!.prUrl, lesson!.mergeSha, lesson!.publishedAt], ["committed", w.prUrl, null, null]);
});

test("a restart: a fresh ledger's sweep publishes a merge recorded before it started", async (t) => {
  const f = setup(t, { publisher: false });
  const { w } = await committedLesson(f, "restart");
  const mergeSha = mergeOnOrigin(w, "merge");
  // Recorded while nothing was listening, the way a merge lands while the daemon is down.
  stampMerge(w, Date.now(), mergeSha);
  await drainLessonPublication();
  assert.equal(lessonsOf(w.task.id)[0]!.state, "committed");
  t.after(startLessonPublication());
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(w.task.id).map((l) => [l.state, l.mergeSha]), [["published", mergeSha]]);
});

test("a merge whose commit stays unknown waits, then after a week records it and is no longer swept", async (t) => {
  const f = setup(t);
  const fresh = await committedLesson(f, "unknown-fresh");
  stampMerge(fresh.w, Date.now(), null);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(fresh.w.task.id).map((l) => [l.state, l.receiptProblem]), [["committed", null]], "waiting, no problem yet");

  const stale = await committedLesson(f, "unknown-stale");
  const mergeSha = mergeOnOrigin(stale.w, "merge");
  stampMerge(stale.w, Date.now() - MERGE_COMMIT_WAIT_MS - DAY, null);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(stale.w.task.id).map((l) => [l.state, l.receiptProblem]), [["committed", "merge commit unknown"]]);
  // Learning the sha later changes nothing: the lesson left the sweep.
  stampMerge(stale.w, Date.now(), mergeSha);
  await drainLessonPublication();
  await evaluateLessonPublication();
  assert.equal(lessonsOf(stale.w.task.id)[0]!.state, "committed");
});

test("a lesson recorded before approval keys still publishes, saying so", async (t) => {
  const f = setup(t);
  const w = workerTask(f, "phase-two");
  const content = memory("phase-two", null);
  const commit = w.repo.commit("docs(memory): before receipts", { [`${MEMORY}/phase-two.md`]: content });
  // A report stored by the previous build: lessons without receipt fields, attached as it attached them.
  insertTaskOutcome({
    id: "row-phase-two", taskId: w.task.id, completedAt: 7_000, episodeId: w.episodeId, sessionId: w.sessionId, repoRoot: w.repo.root,
    taskTitle: w.task.title, taskKind: "ship", origin: null, outcome: "lesson", reason: "committed", retroReasons: ["corrections"],
    reviewId: "rv-phase-two", retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 7_000,
  });
  const legacy = {
    id: "report-phase-two", taskId: w.task.id, episodeKey: w.episodeId, sessionId: w.sessionId, reporterTaskId: w.task.id,
    reviewId: "rv-phase-two", result: "committed" as const, commits: [{ repoRoot: w.repo.root, sha: commit }],
    lessons: [{ repoRoot: w.repo.root, path: `${MEMORY}/phase-two.md`, change: "added" as const, contentSha256: sha256(content), commit }],
    outcomeId: "row-phase-two", reportedAt: 7_000, attachedAt: 7_000, updatedAt: 7_000,
  };
  insertRetroReport(legacy);
  insertReportLessons("row-phase-two", legacy, 7_000);
  assert.deepEqual(lessonsOf(w.task.id).map((l) => [l.state, l.approval, l.receiptProblem]), [["committed", null, "recorded before approval keys"]]);

  const mergeSha = mergeOnOrigin(w, "squash");
  stampMerge(w, Date.now(), mergeSha);
  await drainLessonPublication();
  assert.deepEqual(
    lessonsOf(w.task.id).map((l) => [l.state, l.prUrl, l.mergeSha, l.publishedSha256, l.receiptProblem]),
    [["published", w.prUrl, mergeSha, sha256(content), "recorded before approval keys"]],
  );
});

test("a post-merge follow-up's lessons are published by the follow-up's own pull request", async (t) => {
  const f = setup(t);
  const source = workerTask(f, "fu-source");
  await f.tasks.complete(source.task.id, "shipped");
  const sourceRow = listTaskOutcomes({ task: source.task.id }).outcomes[0]!;
  // The source's work merged; its completion row waits for the follow-up's retro.
  openDb().prepare("UPDATE task_outcomes SET outcome = NULL, reason = 'retro-pending', settled_at = NULL WHERE id = ?").run(sourceRow.id);
  stampMerge(source, Date.now(), mergeOnOrigin(source, "merge"));

  const followup = workerTask(f, "fu-retro");
  reserveRetroFollowup({ sourceTaskId: source.task.id, sourceEpisodeId: source.episodeId, sourceSessionId: source.sessionId, retroTaskId: followup.task.id, now: Date.now() });
  const reviewId = review("rv-fu", followup.sessionId, { "fu-lesson": { selected: ["add"] } });
  const content = memory("fu-lesson", reviewId);
  const commit = followup.repo.commit("docs(memory): from the follow-up", { [`${MEMORY}/fu-lesson.md`]: content });
  const res = await report(f, followup, { result: "committed", reviewId, commits: [commit] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await drainLessonPublication();
  const [lesson] = lessonsOf(source.task.id);
  assert.deepEqual([lesson!.state, lesson!.prUrl], ["committed", followup.prUrl], "the source's merged pull request does not carry it");

  const mergeSha = mergeOnOrigin(followup, "squash");
  stampMerge(followup, Date.now(), mergeSha);
  await drainLessonPublication();
  assert.deepEqual(lessonsOf(source.task.id).map((l) => [l.state, l.prUrl, l.mergeSha, l.publishedSha256]),
    [["published", followup.prUrl, mergeSha, sha256(content)]]);
});

test("with the flag off, a merge publishes nothing", async (t) => {
  const f = setup(t);
  const { w } = await committedLesson(f, "flag-off");
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, false);
  stampMerge(w, Date.now(), mergeOnOrigin(w, "merge"));
  await drainLessonPublication();
  overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, true);
  assert.equal(lessonsOf(w.task.id)[0]!.state, "committed");
  // The next sweep, with the flag back on, catches up.
  await evaluateLessonPublication();
  assert.equal(lessonsOf(w.task.id)[0]!.state, "published");
});
