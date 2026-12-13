import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import { tempDir } from "./temp-root.mjs";

// `GET /api/outcomes`, `GET /api/outcomes/:id` and `GET /api/lessons`: the flag gate, the
// contract shapes (every body parses with its shared schema), each filter, the cursor, limits,
// 400s and an unknown id. Rows are written straight into the ledger tables so every shape can
// be exercised, including lesson rows, which only a later phase writes.

const home = tempDir("mission-outcome-ledger-http-");
process.env.HARNESS_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { insertTaskOutcome, publishLesson } = await import("../src/server/outcome-ledger/store.ts");
const { listTaskOutcomes, getTaskOutcome, listLessons, outcomeLedgerEnabled } = await import("../src/server/outcome-ledger/read.ts");
const contract = await import("../src/shared/outcome-ledger.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => {
  // Lessons first: their foreign key names the outcome rows.
  openDb().exec("DELETE FROM task_outcome_lessons");
  openDb().exec("DELETE FROM task_outcomes");
});

const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(path, { headers: { host: "127.0.0.1:7317" } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

type Seed = Partial<Parameters<typeof insertTaskOutcome>[0]> & { id: string; completedAt: number };
function seed(row: Seed): void {
  insertTaskOutcome({
    taskId: `task-${row.id}`, episodeId: null, sessionId: null, repoRoot: "/fake/repo-a", taskTitle: `Title ${row.id}`,
    taskKind: "ship", origin: null, outcome: "no-lesson", reason: "clean", retroReasons: [], reviewId: null, retroTaskId: null,
    workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: row.completedAt, ...row,
  });
}

function seedLesson(outcomeId: string, path: string, values: { state?: string; updatedAt: number; repoRoot?: string }): void {
  openDb().prepare(`INSERT INTO task_outcome_lessons (outcome_id, repo_root, path, change, content_sha256, commit_sha, review_id, state, recorded_at, updated_at)
    VALUES (?, ?, ?, 'added', ?, ?, 'review-fake', ?, ?, ?)`)
    .run(outcomeId, values.repoRoot ?? "/fake/repo-a", path, "2".repeat(64), "3".repeat(40), values.state ?? "committed", values.updatedAt, values.updatedAt);
}

function ledgerOn(t: TestContext) {
  return overrideFeatureFlag(t, contract.OUTCOME_LEDGER_FLAG_ID, true);
}

test("with the flag off, every route is 404 with the feature named, and the read module says so", async (t) => {
  overrideFeatureFlag(t, contract.OUTCOME_LEDGER_FLAG_ID, false);
  seed({ id: "off", completedAt: 1 });
  assert.equal(outcomeLedgerEnabled(), false);
  for (const path of ["/api/outcomes", "/api/outcomes/off", "/api/lessons"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(res.body, { error: "This feature is disabled.", feature: "outcome-ledger" }, path);
  }
});

test("each route answers its contract shape, and the routes and the read module agree", async (t) => {
  ledgerOn(t);
  assert.equal(outcomeLedgerEnabled(), true);
  seed({ id: "lesson-row", completedAt: 200, outcome: "lesson", reason: "committed", retroReasons: ["corrections"], reviewId: "review-fake",
    origin: "home-session", sessionId: "session-fake", episodeId: "episode-fake",
    workPrUrl: "https://github.com/example/example/pull/1", workMergedAt: 250, workMergeSha: "1".repeat(40) });
  seed({ id: "pending-row", completedAt: 100, outcome: null, reason: "retro-pending", retroReasons: ["corrections", "findings"] });
  seedLesson("lesson-row", ".agents/memory/upload-test-needs-a-build.md", { updatedAt: 300 });

  const page = await get("/api/outcomes");
  assert.equal(page.status, 200);
  const parsed = contract.TaskOutcomePageSchema.parse(page.body);
  assert.deepEqual(parsed, listTaskOutcomes());
  assert.deepEqual(parsed.outcomes.map((o) => o.id), ["lesson-row", "pending-row"]);
  assert.equal(parsed.nextCursor, null);
  const [lesson, pending] = parsed.outcomes;
  assert.deepEqual(lesson!.workPr, { url: "https://github.com/example/example/pull/1", mergedAt: 250, mergeSha: "1".repeat(40) });
  assert.equal(lesson!.origin, "home-session");
  assert.equal(lesson!.lessons.length, 1);
  assert.equal(lesson!.lessons[0]!.taskId, "task-lesson-row");
  assert.deepEqual(pending!.retroReasons, ["corrections", "findings"]);
  assert.equal(pending!.outcome, null);
  assert.deepEqual(pending!.lessons, []);

  const one = await get("/api/outcomes/pending-row");
  assert.equal(one.status, 200);
  assert.deepEqual(contract.TaskOutcomeResponseSchema.parse(one.body), { outcome: getTaskOutcome("pending-row") });

  const lessons = await get("/api/lessons");
  assert.equal(lessons.status, 200);
  const lessonPage = contract.LessonPageSchema.parse(lessons.body);
  assert.deepEqual(lessonPage, listLessons());
  assert.deepEqual(lessonPage.lessons.map((l) => [l.outcomeId, l.path, l.state]), [["lesson-row", ".agents/memory/upload-test-needs-a-build.md", "committed"]]);
});

test("the routes are read-only: every write method is refused and changes nothing", async (t) => {
  ledgerOn(t);
  seed({ id: "kept", completedAt: 5 });
  seedLesson("kept", ".agents/memory/kept.md", { updatedAt: 6 });
  const before = { outcomes: listTaskOutcomes(), lessons: listLessons() };
  for (const path of ["/api/outcomes", "/api/outcomes/kept", "/api/lessons"]) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await app.request(path, {
        method, headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify({ outcome: "lesson", reason: "committed" }),
      });
      assert.ok(res.status === 404 || res.status === 405, `${method} ${path} answered ${res.status}`);
    }
  }
  assert.deepEqual({ outcomes: listTaskOutcomes(), lessons: listLessons() }, before);
});

test("an unknown outcome id is 404 no such outcome", async (t) => {
  ledgerOn(t);
  assert.deepEqual(await get("/api/outcomes/nope"), { status: 404, body: { error: "no such outcome" } });
});

test("outcome filters: repo, task, outcome, pending, origin and updatedAfter", async (t) => {
  ledgerOn(t);
  seed({ id: "a", completedAt: 10, repoRoot: "/fake/repo-a", origin: "home-session" });
  seed({ id: "b", completedAt: 20, repoRoot: "/fake/repo-b", origin: "mctl", outcome: "dismissed", reason: "dismissed" });
  seed({ id: "c", completedAt: 30, repoRoot: "/fake/repo-a", outcome: null, reason: "retro-pending", retroReasons: ["findings"] });
  const ids = async (query: string) => {
    const res = await get(`/api/outcomes${query}`);
    assert.equal(res.status, 200, query);
    return contract.TaskOutcomePageSchema.parse(res.body).outcomes.map((o) => o.id);
  };
  assert.deepEqual(await ids(""), ["c", "b", "a"]);
  assert.deepEqual(await ids("?repo=%2Ffake%2Frepo-a"), ["c", "a"]);
  assert.deepEqual(await ids("?repo=%2Ffake%2Frepo"), []); // exact match, not a prefix
  assert.deepEqual(await ids("?task=task-b"), ["b"]);
  assert.deepEqual(await ids("?outcome=dismissed"), ["b"]);
  assert.deepEqual(await ids("?outcome=no-lesson"), ["a"]);
  assert.deepEqual(await ids("?pending=true"), ["c"]);
  assert.deepEqual(await ids("?pending=false"), ["b", "a"]);
  assert.deepEqual(await ids("?origin=home-session"), ["a"]);
  assert.deepEqual(await ids("?origin=mctl"), ["b"]);
  assert.deepEqual(await ids("?origin=dashboard"), ["c"]);
  assert.deepEqual(await ids("?updatedAfter=20"), ["c"]); // strictly after
  assert.deepEqual(await ids("?updatedAfter=19"), ["c", "b"]);
  assert.deepEqual(await ids("?repo=%2Ffake%2Frepo-a&pending=false"), ["a"]);
});

test("outcome paging: newest first, ties broken by id, an opaque cursor bound to its filters", async (t) => {
  ledgerOn(t);
  for (const [id, at] of [["p1", 10], ["p2", 20], ["p3", 20], ["p4", 30], ["p5", 40]] as const) seed({ id, completedAt: at });
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const res = await get(`/api/outcomes?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(res.status, 200);
    const page = contract.TaskOutcomePageSchema.parse(res.body);
    assert.ok(page.outcomes.length <= 2);
    seen.push(...page.outcomes.map((o) => o.id));
    cursor = page.nextCursor;
    pages++;
  } while (cursor);
  assert.deepEqual(seen, ["p5", "p4", "p3", "p2", "p1"]);
  assert.equal(pages, 3);

  const first = contract.TaskOutcomePageSchema.parse((await get("/api/outcomes?limit=2")).body);
  // The page size is not a filter: the cursor still works with another limit.
  const wider = await get(`/api/outcomes?limit=10&cursor=${encodeURIComponent(first.nextCursor!)}`);
  assert.deepEqual(contract.TaskOutcomePageSchema.parse(wider.body).outcomes.map((o) => o.id), ["p3", "p2", "p1"]);
  // A cursor from other filters, or one that is not a cursor, is refused.
  const other = await get(`/api/outcomes?limit=2&outcome=no-lesson&cursor=${encodeURIComponent(first.nextCursor!)}`);
  assert.equal(other.status, 400);
  assert.match(String(other.body.error), /different filters/);
  const forged = await get("/api/outcomes?cursor=not-a-cursor");
  assert.equal(forged.status, 400);
  // The read module refuses it the same way.
  assert.throws(() => listTaskOutcomes({ outcome: "lesson", cursor: first.nextCursor! }), /different filters/);
});

test("limits: 50 by default, at most 200, at least 1", async (t) => {
  ledgerOn(t);
  const d = openDb();
  d.exec("BEGIN");
  for (let i = 0; i < 205; i++) seed({ id: `bulk-${String(i).padStart(3, "0")}`, completedAt: 1000 + i });
  d.exec("COMMIT");
  const page = (query: string) => get(`/api/outcomes${query}`).then((res) => contract.TaskOutcomePageSchema.parse(res.body));
  assert.equal((await page("")).outcomes.length, 50);
  assert.equal((await page("?limit=200")).outcomes.length, 200);
  for (const bad of ["?limit=201", "?limit=0", "?limit=-1", "?limit=ten"]) {
    const res = await get(`/api/outcomes${bad}`);
    assert.equal(res.status, 400, bad);
    assert.equal(typeof res.body.error, "string");
  }
});

test("an invalid query is 400 with the schema's message", async (t) => {
  ledgerOn(t);
  for (const path of [
    "/api/outcomes?outcome=maybe", "/api/outcomes?pending=yes", "/api/outcomes?origin=web",
    "/api/outcomes?updatedAfter=soon", "/api/outcomes?unknown=1",
    "/api/lessons?state=merged", "/api/lessons?outcome=lesson", "/api/lessons?limit=500",
  ]) {
    const res = await get(path);
    assert.equal(res.status, 400, path);
    assert.ok(String(res.body.error).length > 0, path);
  }
});

test("lesson filters and paging: repo, task, state, updatedAfter, newest updatedAt first", async (t) => {
  ledgerOn(t);
  seed({ id: "o1", completedAt: 1, outcome: "lesson", reason: "committed", reviewId: "review-fake" });
  seed({ id: "o2", completedAt: 2, outcome: "lesson", reason: "committed", reviewId: "review-fake", repoRoot: "/fake/repo-b" });
  seedLesson("o1", ".agents/memory/a.md", { updatedAt: 10, state: "committed" });
  seedLesson("o1", ".agents/memory/b.md", { updatedAt: 30, state: "published" });
  seedLesson("o2", ".agents/memory/c.md", { updatedAt: 20, state: "approved", repoRoot: "/fake/repo-b" });
  seedLesson("o2", ".agents/memory/d.md", { updatedAt: 20, state: "committed", repoRoot: "/fake/repo-b" });
  const paths = async (query: string) => {
    const res = await get(`/api/lessons${query}`);
    assert.equal(res.status, 200, query);
    return contract.LessonPageSchema.parse(res.body).lessons.map((l) => l.path.replace(".agents/memory/", ""));
  };
  assert.deepEqual(await paths(""), ["b.md", "d.md", "c.md", "a.md"]);
  assert.deepEqual(await paths("?repo=%2Ffake%2Frepo-b"), ["d.md", "c.md"]);
  assert.deepEqual(await paths("?task=task-o1"), ["b.md", "a.md"]);
  assert.deepEqual(await paths("?state=committed"), ["d.md", "a.md"]);
  assert.deepEqual(await paths("?updatedAfter=20"), ["b.md"]);

  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const res = await get(`/api/lessons?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const page = contract.LessonPageSchema.parse(res.body);
    seen.push(...page.lessons.map((l) => l.path.replace(".agents/memory/", "")));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ["b.md", "d.md", "c.md", "a.md"]);
  // An outcome cursor is not a lesson cursor.
  seed({ id: "o3", completedAt: 3 });
  const outcomeCursor = contract.TaskOutcomePageSchema.parse((await get("/api/outcomes?limit=1")).body).nextCursor!;
  assert.equal((await get(`/api/lessons?cursor=${encodeURIComponent(outcomeCursor)}`)).status, 400);
});

test("a published lesson's body parses with the shared schema, through both routes", async (t) => {
  ledgerOn(t);
  seed({ id: "published-row", completedAt: 50, outcome: "lesson", reason: "committed", reviewId: "review-fake" });
  seedLesson("published-row", ".agents/memory/landed.md", { updatedAt: 60 });
  const mergeSha = "1".repeat(40);
  assert.equal(publishLesson(
    { outcomeId: "published-row", repoRoot: "/fake/repo-a", path: ".agents/memory/landed.md" },
    { prUrl: "https://github.com/example/example/pull/9", mergeSha, publishedAt: 70, publishedSha256: "2".repeat(64), receiptProblem: null, at: 80 },
  ), true);
  const page = contract.LessonPageSchema.parse((await get("/api/lessons?state=published")).body);
  assert.deepEqual(
    page.lessons.map((l) => [l.path, l.state, l.prUrl, l.mergeSha, l.publishedAt, l.publishedSha256, l.updatedAt]),
    [[".agents/memory/landed.md", "published", "https://github.com/example/example/pull/9", mergeSha, 70, "2".repeat(64), 80]],
  );
  const one = contract.TaskOutcomeResponseSchema.parse((await get("/api/outcomes/published-row")).body);
  assert.deepEqual(one.outcome.lessons, page.lessons);
  assert.equal(one.outcome.updatedAt, 80, "the outcome row moves with its lesson");
});

test("the contract's schemas carry exactly the fields plan section 6 names, and its example parses", () => {
  const keys = (schema: { shape: object }) => Object.keys(schema.shape);
  assert.deepEqual(keys(contract.TaskOutcomeSchema), [
    "id", "taskId", "taskTitle", "taskKind", "origin", "repoRoot", "sessionId", "episodeId", "completedAt", "outcome",
    "reason", "retroReasons", "reviewId", "retroTaskId", "workPr", "lessons", "recordedAt", "settledAt", "updatedAt",
  ]);
  assert.deepEqual(keys(contract.LessonRecordSchema), [
    "outcomeId", "taskId", "repoRoot", "path", "change", "contentSha256", "commit", "reviewId", "state", "approval",
    "prUrl", "mergeSha", "publishedAt", "publishedSha256", "receiptProblem", "approvedAt", "committedAt", "updatedAt",
  ]);
  assert.deepEqual(keys(contract.TaskOutcomeWorkPrSchema), ["url", "mergedAt", "mergeSha"]);
  assert.deepEqual(keys(contract.TaskOutcomeQuerySchema), ["repo", "task", "outcome", "pending", "origin", "updatedAfter", "cursor", "limit"]);
  assert.deepEqual(keys(contract.LessonQuerySchema), ["repo", "task", "state", "updatedAfter", "cursor", "limit"]);
  assert.deepEqual(keys(contract.TaskOutcomePageSchema), ["outcomes", "nextCursor"]);
  assert.deepEqual(keys(contract.TaskOutcomeResponseSchema), ["outcome"]);
  assert.deepEqual(keys(contract.LessonPageSchema), ["lessons", "nextCursor"]);
  // Plan 6.6's example, fake values, parses with the shipped page schema.
  const sha = (digit: string, length: number) => digit.repeat(length);
  contract.TaskOutcomePageSchema.parse({
    outcomes: [{
      id: "0b7d6c1e-0000-4000-8000-000000000001", taskId: "task-fake-1", taskTitle: "Fix the flaky upload test", taskKind: "ship",
      origin: "home-session", repoRoot: "/fake/repos/example", sessionId: "session-fake-1", episodeId: "episode-fake-1",
      completedAt: 1765300000000, outcome: "lesson", reason: "committed", retroReasons: ["corrections"], reviewId: "review-fake-1",
      retroTaskId: null, workPr: { url: "https://github.com/example/example/pull/1", mergedAt: 1765300000000, mergeSha: sha("1", 40) },
      lessons: [{
        outcomeId: "0b7d6c1e-0000-4000-8000-000000000001", taskId: "task-fake-1", repoRoot: "/fake/repos/example",
        path: ".agents/memory/upload-test-needs-a-build.md", change: "added", contentSha256: sha("2", 64), commit: sha("3", 40),
        reviewId: "review-fake-1", state: "published", approval: "review-fake-1", prUrl: "https://github.com/example/example/pull/1",
        mergeSha: sha("1", 40), publishedAt: 1765300000000, publishedSha256: sha("2", 64), receiptProblem: null,
        approvedAt: 1765290000000, committedAt: 1765290000000, updatedAt: 1765300000000,
      }],
      recordedAt: 1765300000000, settledAt: 1765300000000, updatedAt: 1765300000000,
    }],
    nextCursor: null,
  });
});

test("the contract's enums are the values plan section 6.1 fixes", () => {
  assert.deepEqual(contract.TASK_OUTCOMES, ["lesson", "no-lesson", "dismissed"]);
  assert.deepEqual(contract.OUTCOME_REASONS, ["clean", "retro-pending", "nothing-to-propose", "none-approved", "dismissed", "committed", "no-change"]);
  assert.deepEqual(contract.RETRO_REASONS, ["corrections", "findings"]);
  assert.deepEqual(contract.LESSON_CHANGES, ["added", "updated", "removed"]);
  assert.deepEqual(contract.LESSON_STATES, ["approved", "committed", "published"]);
  assert.equal(contract.OUTCOME_LEDGER_FLAG_ID, "outcome-ledger");
});
