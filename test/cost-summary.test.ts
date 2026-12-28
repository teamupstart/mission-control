/**
 * What is at stake: the raw charges are deleted after 180 days, and from then on the summary is
 * the only record of what the work cost. A figure it gets wrong cannot be worked out again.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import { withoutCostSummary } from "./helpers/without-cost-summary.ts";

const home = tempDir("mission-cost-summary-");
process.env.MISSION_HOME = home;
process.env.TZ = "America/New_York";

const live = await import("../src/server/db.ts");
const { fleetSessionFigures } = await import("./helpers/fleet-ledger.ts");
const { automationRoles } = await import("../src/server/fleet-usage-totals.ts");
const { drainCostSummaries, refreshSlice } = await import("../src/server/cost-summary/refresher.ts");
const { pruneSummarizedUsage } = await import("../src/server/cost-summary/retention.ts");
const { sizeSettledPrs } = await import("../src/server/cost-summary/pr-lines.ts");
const { costSummaryStatus } = await import("../src/server/cost-summary/status.ts");
const {
  addTask, DAILY, assertSummaryMatchesLedger, bind, charge, followPr, insertRow, mergePr, paid, prKey, prUrl, settle,
} = await import("./helpers/cost-fixture.ts");

const DAY = 86_400_000;
const NOON = Date.parse("2026-06-10T12:00:00-04:00");
let db: DatabaseSync;

function freshDatabase(): void {
  live.closeDb();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(home, `harness.db${suffix}`), { force: true });
  db = live.openDb();
}
beforeEach(freshDatabase);
after(() => {
  live.closeDb();
  rmSync(home, { recursive: true, force: true });
});

function rows(sql: string, ...params: (string | number)[]) {
  return db.prepare(sql).all(...params).map((row) => ({ ...row }));
}

function context(role: string, run: string, rest: Record<string, string | number>): void {
  insertRow(db, "spend_context", { role, run_id: run, link: "exact", ...rest });
}

// ---- Totals ------------------------------------------------------------------------------

test("the summary equals the ledger, and the fleet total, however charges arrive", async () => {
  const usage = (noteKey: string, windowEndNs: string, ts: number, usd: number) => {
    const cell = { noteKey, sessionId: null, agent: "claude", modelId: "claude-opus-5-6", querySource: "main", windowEndNs, ts };
    live.upsertUsageCell(cell, "costUsd", usd);
    live.upsertUsageCell(cell, "input", 7);
  };
  usage("a", "1", NOON, 1.25);
  usage("a", "2", NOON + 1, 0.1 + 0.2);
  await settle(db);
  assertSummaryMatchesLedger(db);

  usage("a", "1", NOON, 2);              // replaced
  usage("a", "2", NOON + DAY, 0.4);      // moved to the next day
  usage("b", "3", NOON - 3 * DAY, 5);    // late
  charge(db, { conversation: "c", usd: null, ts: NOON });
  charge(db, { conversation: "d", usd: null, ts: NOON, cost_basis: "quota-only" });
  // A headless run, and the session copy of the same spend, which arrives on both sides of it.
  charge(db, { conversation: "twin", usd: 9, ts: NOON });
  await settle(db);
  const model = { input: 1, output: 1, reasoningOutput: 0, cacheRead: 0, cacheWrite: 0, basis: "reported" as const, pricingVersion: "" };
  live.recordAutomationUsage({ role: "foreman:verify", agent: "claude", runId: "twin", ts: NOON, models: [
    { ...model, modelId: "claude-opus-5-6", costUsd: 8 }, { ...model, modelId: "claude-haiku-5-5", costUsd: 1 },
  ] });
  charge(db, { conversation: "twin", usd: 9, ts: NOON });
  await settle(db);
  assertSummaryMatchesLedger(db);

  db.exec("UPDATE usage_ledger SET cost_usd = 3, cost_known = 1, cost_basis = 'reported' WHERE note_key = 'c'"); // repriced
  await settle(db);
  assertSummaryMatchesLedger(db);

  const midnight = Date.parse("2026-06-10T00:00:00-04:00");
  const fleet = fleetSessionFigures(midnight, midnight);
  const since = rows(`SELECT SUM(CASE WHEN runs = 0 AND source NOT LIKE '%:%' THEN cost_nanos END) / 1e9 AS sessions,
    SUM(CASE WHEN source LIKE '%:%' THEN cost_nanos END) / 1e9 AS headless, SUM(runs) AS runs FROM cost_daily WHERE day >= '2026-06-10'`)[0]!;
  assert.equal(since.sessions, fleet.estimatedCostToday);
  assert.deepEqual(automationRoles(db, midnight).map(({ costUsd, runs }) => [costUsd, runs]), [[since.headless, since.runs]]);
  assert.equal(since.headless, 9);
  assert.equal(since.runs, 1, "a run that used two models is one run");
});

test("a charge just before midnight stays on its local day, even after the time zone changes", async () => {
  const lateEvening = Date.parse("2026-06-10T23:30:00-04:00");
  charge(db, { conversation: "a", usd: 1, ts: lateEvening });
  await settle(db);
  assert.deepEqual(rows("SELECT day FROM cost_daily"), [{ day: "2026-06-10" }]);
  live.closeDb();
  process.env.TZ = "Asia/Tokyo";
  try {
    db = live.openDb();
    db.exec("UPDATE usage_ledger SET cost_usd = 2");
    await settle(db);
    assert.deepEqual(rows("SELECT day, cost_nanos FROM cost_daily"), [{ day: "2026-06-10", cost_nanos: 2e9 }]);
  } finally {
    process.env.TZ = "America/New_York";
  }
});

test("recorded and estimated effort stay in separate rows", async () => {
  charge(db, { conversation: "a", usd: 1, ts: NOON, effort: "high", effort_source: "recorded" });
  charge(db, { conversation: "a", usd: 2, ts: NOON, effort: "high", effort_source: "estimated" });
  await settle(db);
  assert.deepEqual(rows(`SELECT effort, effort_source, cost_nanos FROM ${DAILY} ORDER BY cost_nanos`), [
    { effort: "high", effort_source: "recorded", cost_nanos: 1e9 }, { effort: "high", effort_source: "estimated", cost_nanos: 2e9 },
  ]);
});

test("a repeat changes nothing, and every commit moves the generation on", async () => {
  charge(db, { conversation: "a", usd: 1, ts: NOON });
  await settle(db);
  const generation = costSummaryStatus(db).generation;
  assert.ok(generation > 0);
  assert.equal(refreshSlice(db), false);
  assert.equal(costSummaryStatus(db).generation, generation, "an idle pass tells readers nothing changed");
  const before = rows("SELECT * FROM cost_daily");
  db.exec("INSERT INTO cost_dirty SELECT 'day', cost_day, note_key FROM usage_ledger");
  await settle(db);
  assert.deepEqual(rows("SELECT * FROM cost_daily"), before);
  assert.ok(costSummaryStatus(db).generation > generation);
});

test("finding the next mark, or what is linked to it, never reads everything that is waiting or linked", async () => {
  addTask(db, "t");
  bind(db, "t", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "a", usd: 1, ts: NOON });
  const used = new Set<string>();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    used.add(sql);
    return prepare(sql);
  };
  await settle(db);
  db.prepare = prepare;
  const lookups = [...used].filter((sql) => /^\s*SELECT kind, day, key FROM cost_dirty|FROM cost_links/.test(sql));
  assert.ok(lookups.length >= 6);
  for (const sql of lookups) {
    const plan = rows(`EXPLAIN QUERY PLAN ${sql}`).map((row) => String(row.detail));
    assert.deepEqual(plan.filter((step) => /^SCAN (cost_|l\b)/.test(step)), [], sql);
    if (sql.includes("FROM cost_dirty")) assert.deepEqual(plan.filter((step) => step.includes("TEMP B-TREE")), [], sql);
  }
});

// ---- Allocation --------------------------------------------------------------------------

test("one pull request pays for its task's coding, its reviews and Foreman's checks", async () => {
  addTask(db, "t");
  bind(db, "t", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "a", usd: 4, ts: NOON });
  charge(db, { role: "inspector:review", run: "r1", usd: 2, ts: NOON });
  context("inspector:review", "r1", { pr_url: prUrl(1) });
  charge(db, { role: "foreman:verify", run: "f1", usd: 1, ts: NOON });
  context("foreman:verify", "f1", { task_id: "t", conversation_key: "a" });
  charge(db, { role: "job:goal", run: "g1", usd: 0.5, ts: NOON });
  await settle(db);
  mergePr(db, 1, NOON + DAY);
  await settle(db);
  assert.deepEqual(paid(db), [
    { pr: "", part: "overhead", link: "", usd: 0.5 },
    { pr: prKey(1), part: "coding", link: "exact", usd: 4 },
    { pr: prKey(1), part: "foreman", link: "exact", usd: 1 },
    { pr: prKey(1), part: "reviews", link: "exact", usd: 2 },
  ]);
  assert.deepEqual(rows("SELECT state, settled_day, repository FROM cost_prs"),
    [{ state: "merged", settled_day: "2026-06-11", repository: "acme/widgets" }]);
  assert.deepEqual(rows("SELECT repository FROM cost_tasks"), [{ repository: "acme/widgets" }]);
});

test("a task's cost goes to its merged pull requests, else its open ones, else its closed ones", async () => {
  addTask(db, "t");
  bind(db, "t", "a", 1);
  bind(db, "t", "b", 2, 2);
  bind(db, "t", "c", 3, 3);
  for (const number of [1, 2, 3]) followPr(db, number);
  charge(db, { conversation: "a", usd: 6, ts: NOON });
  const payers = async () => {
    await settle(db);
    return paid(db).map(({ pr, usd }) => [pr, usd]);
  };
  assert.deepEqual(await payers(), [[prKey(1), 2], [prKey(2), 2], [prKey(3), 2]], "all are open");
  db.exec("UPDATE inspector_prs SET state = 'closed', observed_state = 'CLOSED' WHERE number = 1");
  assert.deepEqual(await payers(), [[prKey(2), 3], [prKey(3), 3]], "an open one outranks a closed one");
  mergePr(db, 2, NOON);
  assert.deepEqual(await payers(), [[prKey(2), 6]], "a merged one outranks an open one");
  mergePr(db, 3, NOON);
  assert.deepEqual(await payers(), [[prKey(2), 3], [prKey(3), 3]], "a second merge shares the cost");
  freshDatabase();
  addTask(db, "t");
  bind(db, "t", "a", 1);
  followPr(db, 1, { state: "closed", observed_state: "CLOSED" });
  charge(db, { conversation: "a", usd: 6, ts: NOON });
  assert.deepEqual(await payers(), [[prKey(1), 6]], "closed work was still paid for");
});

test("a merge seen through one task moves the cost of another task that shares the pull request", async () => {
  for (const id of ["one", "two"]) addTask(db, id);
  bind(db, "one", "a", 1);
  bind(db, "two", "b", 1);
  bind(db, "two", "c", 2, 2);
  charge(db, { conversation: "b", usd: 6, ts: NOON });
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, usd }) => [pr, usd]), [[prKey(1), 3], [prKey(2), 3]], "both are open");
  db.prepare("UPDATE historical_task_work_episode_bindings SET merged_at = ? WHERE task_id = 'one'").run(NOON);
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, usd }) => [pr, usd]), [[prKey(1), 6]]);
});

test("a plan's cost, with the reviews of its own pull request, goes to the work that merged under it", async () => {
  addTask(db, "plan", { kind: "plan" });
  bind(db, "plan", "p", 1);
  followPr(db, 1);
  charge(db, { conversation: "p", usd: 6, ts: NOON });
  charge(db, { role: "inspector:review", run: "r1", usd: 2, ts: NOON });
  context("inspector:review", "r1", { pr_url: prUrl(1) });
  const planning = async () => {
    await settle(db);
    return paid(db).filter(({ part }) => part === "planning").map(({ pr, usd }) => [pr, usd]);
  };
  assert.deepEqual(await planning(), [["", 8]], "nothing has merged, so nobody pays yet");
  mergePr(db, 1, NOON);
  assert.deepEqual(await planning(), [[prKey(1), 8]], "its own pull request is the fallback");

  for (const [index, id] of ["one", "two"].entries()) {
    addTask(db, id, { dependencies: JSON.stringify([{ taskId: "plan", type: "task" }]) });
    bind(db, id, id, index + 2);
    followPr(db, index + 2);
    charge(db, { conversation: id, usd: 1, ts: NOON });
  }
  assert.deepEqual(await planning(), [[prKey(1), 8]], "open work under the plan does not pay for it");
  mergePr(db, 2, NOON);
  assert.deepEqual(await planning(), [[prKey(2), 8]]);
  mergePr(db, 3, NOON);
  assert.deepEqual(await planning(), [[prKey(2), 4], [prKey(3), 4]]);
  assert.deepEqual(rows("SELECT task_id, SUM(share) AS total FROM cost_allocations GROUP BY task_id"),
    [{ task_id: "one", total: 1 }, { task_id: "plan", total: 1 }, { task_id: "two", total: 1 }]);
});

test("a charge that arrives before its task is known is moved once the conversation is bound", async () => {
  charge(db, { conversation: "a", usd: 4, ts: NOON });
  charge(db, { role: "foreman:verify", run: "f", usd: 1, ts: NOON });
  context("foreman:verify", "f", { conversation_key: "a" });
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, link }) => [pr, link]), [["", ""], ["", "exact"]]);
  addTask(db, "t");
  bind(db, "t", "a", 1);
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, part, usd }) => [pr, part, usd]), [[prKey(1), "coding", 4], [prKey(1), "foreman", 1]]);
});

test("a conversation with no task reaches the pull request it opened, exactly or by its session", async () => {
  followPr(db, 1, { note_key: "a" });
  followPr(db, 2, { session_id: "terminal" });
  charge(db, { conversation: "a", usd: 1, ts: NOON });
  charge(db, { conversation: "b", usd: 2, ts: NOON, session_id: "terminal" });
  await settle(db);
  assert.deepEqual(paid(db), [
    { pr: prKey(1), part: "coding", link: "exact", usd: 1 }, { pr: prKey(2), part: "coding", link: "matched", usd: 2 },
  ]);
});

test("a conversation given a second task the same day charges each task for its own time", async () => {
  const hour = 3_600_000;
  addTask(db, "a");
  addTask(db, "b");
  bind(db, "a", "shared", 1, NOON - 4 * hour);
  charge(db, { conversation: "shared", usd: 5, ts: NOON - 5 * hour }); // Before either: the first task's.
  charge(db, { conversation: "shared", usd: 10, ts: NOON - 3 * hour });
  charge(db, { role: "foreman:verify", run: "morning", usd: 1, ts: NOON - 2 * hour });
  context("foreman:verify", "morning", { conversation_key: "shared" });
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, part, usd }) => [pr, part, usd]), [[prKey(1), "coding", 15], [prKey(1), "foreman", 1]]);

  // The day is worked out again when the second task arrives, and the morning stays where it was.
  charge(db, { conversation: "shared", usd: 2, ts: NOON });
  charge(db, { conversation: "shared", usd: 3, ts: NOON + hour });
  bind(db, "b", "shared", 2, NOON);
  await settle(db);
  assertSummaryMatchesLedger(db);
  assert.deepEqual(rows("SELECT DISTINCT day FROM cost_daily"), [{ day: "2026-06-10" }]);
  assert.deepEqual(paid(db), [
    { pr: prKey(1), part: "coding", link: "exact", usd: 15 },
    { pr: prKey(1), part: "foreman", link: "exact", usd: 1 },
    { pr: prKey(2), part: "coding", link: "exact", usd: 5 },
  ]);

  // A charge whose time moves past the change of task, within the day, moves with it.
  db.prepare("UPDATE usage_ledger SET ts = ? WHERE cost_usd = 10").run(NOON + 2 * hour);
  await settle(db);
  assertSummaryMatchesLedger(db);
  assert.deepEqual(paid(db).filter(({ part }) => part === "coding").map(({ pr, usd }) => [pr, usd]), [[prKey(1), 5], [prKey(2), 15]]);
});

test("a conversation with no task that opens two pull requests in a day pays for each from the work before it", async () => {
  followPr(db, 1, { note_key: "a", adopted_at: NOON });
  followPr(db, 2, { note_key: "a", adopted_at: NOON + 1_000 });
  for (const [offset, usd] of [[-500, 1], [0, 2], [500, 4], [1_000, 8], [5_000, 16]] as const) {
    charge(db, { conversation: "a", usd, ts: NOON + offset });
  }
  await settle(db);
  assert.deepEqual(paid(db).map(({ pr, link, usd }) => [pr, link, usd]), [[prKey(1), "matched", 3], [prKey(2), "matched", 28]]);
});

test("deleting a task keeps its cost, and moving it to another stream moves its cost", async () => {
  for (const id of ["s1", "s2"]) {
    insertRow(db, "work_streams", { id, name: `Stream ${id}`, name_key: id, color: "#e0714a", status: "open", created_at: 1, updated_at: 1 });
  }
  addTask(db, "t", { work_stream_id: "s1" });
  bind(db, "t", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "a", usd: 4, ts: NOON });
  await settle(db);
  const days = rows("SELECT * FROM cost_daily");
  db.exec("UPDATE tasks SET work_stream_id = 's2', title = 'Renamed' WHERE id = 't'");
  await settle(db);
  assert.deepEqual(rows("SELECT work_stream_id, title FROM cost_tasks"), [{ work_stream_id: "s2", title: "Renamed" }]);
  assert.deepEqual(rows("SELECT * FROM cost_daily"), days, "a move rewrites no day");

  // Linked, changed and deleted before the summary had a chance to look.
  bind(db, "t", "b", 2, 2);
  charge(db, { conversation: "b", usd: 2, ts: NOON });
  assert.equal(live.deleteTask("t"), true);
  charge(db, { conversation: "a", usd: 1, ts: NOON + DAY });
  await settle(db);
  assert.equal(paid(db).reduce((sum, row) => sum + row.usd, 0), 7);
  assert.deepEqual(paid(db).map(({ pr, usd }) => [pr, usd]), [[prKey(1), 3.5], [prKey(2), 3.5]]);
  assert.deepEqual(rows("SELECT key, name FROM cost_names ORDER BY key"),
    [{ key: "s1", name: "Stream s1" }, { key: "s2", name: "Stream s2" }]);
});

test("a deleted plan is still the plan of the work it led to", async () => {
  addTask(db, "plan", { kind: "plan" });
  bind(db, "plan", "p");
  addTask(db, "phase", { dependencies: JSON.stringify([{ taskId: "plan", type: "task" }]) });
  bind(db, "phase", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "p", usd: 3, ts: NOON });
  await settle(db);
  live.deleteTask("plan");
  db.exec("UPDATE tasks SET dependencies = '[]' WHERE id = 'phase'");
  mergePr(db, 1, NOON);
  await settle(db);
  assert.deepEqual(paid(db), [{ pr: prKey(1), part: "planning", link: "exact", usd: 3 }]);
});

// ---- Pruning and outlasting the source ----------------------------------------------------

const OLD = NOON - 200 * DAY;
const CUTOFF = NOON - 180 * DAY;

test("pruning keeps every figure, removes only whole days, and leaves sealed days alone", async () => {
  for (const ts of [OLD, OLD + DAY, NOON]) charge(db, { conversation: "a", usd: 1, ts });
  charge(db, { conversation: "a", usd: 1, ts: CUTOFF - 60_000 }); // Older than the cutoff, on its day.
  await settle(db);
  const before = rows("SELECT * FROM cost_daily ORDER BY day, source, seq");
  assert.equal(await pruneSummarizedUsage(CUTOFF), 2);
  await settle(db);
  assert.deepEqual(rows("SELECT * FROM cost_daily ORDER BY day, source, seq"), before);
  assert.equal(costSummaryStatus(db).sealedBefore, "2025-12-12");

  addTask(db, "t");
  bind(db, "t", "a", 1);
  assert.equal(await pruneSummarizedUsage(CUTOFF), 0);
  assert.equal(rows("SELECT SUM(cost_nanos) AS n FROM cost_daily")[0]!.n, 4e9);
});

test("nothing is pruned, or sealed, until the summary has caught up", async () => {
  charge(db, { conversation: "a", usd: 1, ts: OLD });
  const refused = async () => {
    // The daemon is stopping, so the pass this prune waits for ends before its work does.
    const interrupted = drainCostSummaries(db, () => true);
    assert.equal(await pruneSummarizedUsage(CUTOFF), 0);
    await interrupted;
    assert.equal(rows("SELECT 1 FROM usage_ledger").length, 1);
    assert.equal(costSummaryStatus(db).sealedBefore, null);
  };
  await refused();
  await settle(db);
  db.exec("UPDATE cost_state SET history_through = 1, shares_cursor = 0");
  await refused();

  db.exec("INSERT INTO cost_dirty VALUES ('day', '2025-11-22', 'a')");
  db.exec("CREATE TRIGGER stuck BEFORE INSERT ON cost_daily BEGIN SELECT RAISE(ABORT, 'stuck'); END");
  await assert.rejects(pruneSummarizedUsage(CUTOFF), /stuck/);
  assert.equal(rows("SELECT 1 FROM usage_ledger").length, 1);
  assert.equal(rows("SELECT 1 FROM cost_dirty").length, 1, "the failed day is still marked");
  db.exec("DROP TRIGGER stuck");
  assert.equal(await pruneSummarizedUsage(CUTOFF), 1);
});

test("every filter, name and mark outlives the raw charges, the workflow and the task", async () => {
  addTask(db, "t", { kind: "ship" });
  bind(db, "t", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "a", usd: 4, ts: OLD, effort: "high", effort_source: "estimated" });
  charge(db, { role: "workflow:persona", run: "j1", usd: 1, ts: OLD, agent: "codex", model_id: "gpt-5.6-sol" });
  context("workflow:persona", "j1", { conversation_key: "a", workflow_id: "w", workflow_name: "Ship it", workflow_run_id: "wr",
    round: 2, judge_key: "skeptic", judge_name: "Skeptic", verdict: "fail", link: "matched" });
  charge(db, { role: "inspector:review", run: "i1", usd: 3, ts: OLD });
  followPr(db, 2);
  for (const number of [1, 2]) {
    insertRow(db, "spend_shares", { role: "inspector:review", run_id: "i1", kind: "pr", key: prKey(number), share: 0.5 });
  }
  await settle(db);
  assertSummaryMatchesLedger(db);
  const answers = () => ({
    paid: paid(db),
    rows: rows(`SELECT day, source, part, provider, model, effort, effort_source, workflow_id, workflow_run_id, judge_key, round,
      link, runs, passes, fails, input FROM ${DAILY} ORDER BY day, source, seq`),
    names: rows("SELECT kind, key, name FROM cost_names"),
    task: rows("SELECT * FROM cost_tasks"),
  });
  const before = answers();
  assert.deepEqual(before.paid, [
    { pr: prKey(1), part: "coding", link: "exact", usd: 4 },
    { pr: prKey(1), part: "reviews", link: "matched", usd: 1 },
    { pr: prKey(1), part: "reviews", link: "shared", usd: 1.5 },
    { pr: prKey(2), part: "reviews", link: "shared", usd: 1.5 },
  ]);
  assert.deepEqual(before.names, [{ kind: "judge", key: "skeptic", name: "Skeptic" }, { kind: "workflow", key: "w", name: "Ship it" }]);

  assert.equal(await pruneSummarizedUsage(CUTOFF), 3);
  live.deleteTask("t");
  db.exec("DELETE FROM inspector_prs; DELETE FROM workflow_runs");
  await settle(db);
  assert.deepEqual(rows("SELECT 1 FROM usage_ledger UNION SELECT 1 FROM spend_context UNION SELECT 1 FROM spend_shares"), []);
  assert.deepEqual(answers(), before);
});

// ---- Pull request sizes -------------------------------------------------------------------

test("a settled pull request is sized once, and an unknown size is not a small one", async () => {
  followPr(db, 1);
  followPr(db, 2);
  followPr(db, 3);
  mergePr(db, 1, NOON);
  mergePr(db, 2, NOON);
  await settle(db);
  const asked: number[] = [];
  let now = NOON;
  let offline = true;
  const read = async (_owner: string, _repo: string, number: number) => {
    asked.push(number);
    if (offline) return { ok: false, error: "offline" };
    return { ok: true, value: { state: "MERGED" as const, title: "Done", settledAt: NOON - DAY, files: [
      { path: "src/a.ts", added: 10, removed: 5 }, { path: "docs/a.md", added: 3, removed: 0 }, { path: "package-lock.json", added: 900, removed: 1 },
    ] } };
  };
  const sweep = () => sizeSettledPrs(() => true, read, () => now);
  await sweep();
  assert.equal(asked.length, 1, "one failure ends the sweep");
  assert.deepEqual(rows("SELECT code_lines, size_failures FROM cost_prs ORDER BY size_failures DESC LIMIT 1"), [{ code_lines: null, size_failures: 1 }]);
  await sweep();
  assert.notEqual(asked[1], asked[0], "it waits before asking about the same one");
  offline = false;
  now += DAY;
  await sweep();
  await sweep();
  assert.deepEqual(asked.slice(2).sort(), [1, 2], "the open one is not asked about, and nothing is asked twice");
  assert.deepEqual(rows("SELECT code_lines, documentation_lines, ignored_lines, settled_day FROM cost_prs WHERE number = 1"),
    [{ code_lines: 15, documentation_lines: 3, ignored_lines: 901, settled_day: "2026-06-09" }]);
  assert.deepEqual(costSummaryStatus(db).sizes, { known: 2, waiting: 0 });
});

// ---- History ------------------------------------------------------------------------------

/** Three months of charges written by the version before this one. */
function pastDatabase(): void {
  addTask(db, "t");
  bind(db, "t", "a", 1);
  followPr(db, 1, { adopted_at: OLD });
  followPr(db, 2, { adopted_at: OLD, state: "closed", observed_state: "MERGED", merged_at: NOON + 10, observed_at: NOON + 10 });
  followPr(db, 3, { adopted_at: OLD, state: "closed", observed_state: "CLOSED", observed_at: NOON - 10 });
  followPr(db, 4, { adopted_at: NOON + 10 });
  insertRow(db, "sdk_sessions", { id: "sdk", agent: "claude", agent_session_id: "a", cwd: "/", model: "claude-opus-5-6", effort: "max",
    status: "ended", created_at: 1, updated_at: 1 });
  for (let day = 0; day < 90; day++) {
    charge(db, { conversation: "a", usd: 1, ts: NOON - day * DAY });
    charge(db, { conversation: "a", usd: 1, ts: NOON - day * DAY, model_id: "claude-haiku-5-5" });
    charge(db, { conversation: `other-${day}`, usd: 1, ts: NOON - day * DAY - 60_000 });
    charge(db, { role: "foreman:verify", run: `f${day}`, usd: 1, ts: NOON - day * DAY + 60_000 });
  }
  charge(db, { role: "inspector:review", run: "i", usd: 3, ts: NOON });
  charge(db, { role: "foreman:verify", run: "alone", usd: 1, ts: NOON + 12 * 3_600_000 });
  charge(db, { role: "inspector:review", run: "early", usd: 1, ts: OLD - DAY });
  withoutCostSummary(db);
  live.closeDb();
}

const SUMMARY = `SELECT day, source, task_id, pr_key, part, model, effort, effort_source, link, cost_nanos, runs, charges
  FROM ${DAILY} ORDER BY day, source, seq`;

test("an upgrade fills in the past, and opening the database again changes nothing", async () => {
  pastDatabase();
  db = live.openDb();
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, live.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual(rows("SELECT 1 FROM cost_daily"), [], "the upgrade itself leaves the work for later");
  assert.equal(costSummaryStatus(db).history.done, false);
  await settle(db);
  assertSummaryMatchesLedger(db);
  assert.deepEqual(costSummaryStatus(db).history, { done: true, progress: 1 });
  assert.deepEqual(rows(`SELECT model, effort, effort_source FROM ${DAILY} WHERE source = 'a' AND day = '2026-06-10' ORDER BY model`), [
    { model: "claude-haiku-5-5", effort: "", effort_source: "" }, { model: "claude-opus-5-6", effort: "max", effort_source: "estimated" },
  ], "the effort is only used for the model it was set on");
  assert.deepEqual(rows("SELECT key, share FROM spend_shares WHERE role = 'inspector:review' ORDER BY key"),
    [{ key: prKey(1), share: 0.5 }, { key: prKey(2), share: 0.5 }], "only the ones open at that moment");
  assert.deepEqual(rows("SELECT key, share FROM spend_shares WHERE run_id = 'f0' ORDER BY key"),
    [{ key: "a", share: 0.5 }, { key: "other-0", share: 0.5 }]);
  assert.deepEqual(rows("SELECT 1 FROM spend_shares WHERE run_id IN ('alone', 'early')"), [], "a run with no candidate stays unlinked");
  const summary = rows(SUMMARY);
  live.closeDb();
  db = live.openDb();
  await settle(db);
  assert.deepEqual(rows(SUMMARY), summary);
});

test("a past charge takes its effort from a task its conversation has since left", async () => {
  addTask(db, "t", { model: "claude-opus-5-6", effort: "high" });
  bind(db, "t", "left");
  charge(db, { conversation: "left", usd: 1, ts: NOON });
  withoutCostSummary(db);
  live.closeDb();
  db = live.openDb();
  await settle(db);
  assert.deepEqual(rows(`SELECT effort, effort_source FROM ${DAILY}`), [{ effort: "high", effort_source: "estimated" }]);
});

test("a charge made today is summarized before the past has filled in", () => {
  pastDatabase();
  db = live.openDb();
  charge(db, { conversation: "today", usd: 2, ts: Date.now() });
  let slices = 0;
  while (rows("SELECT 1 FROM cost_daily WHERE source = 'today'").length === 0 && ++slices < 1_000) refreshSlice(db, 0);
  assert.equal(rows("SELECT SUM(cost_nanos) AS n FROM cost_daily WHERE source = 'today'")[0]!.n, 2e9);
  assert.equal(costSummaryStatus(db).history.done, false);
});

test("an existing database gets this build's triggers, and one that has them is left alone", async () => {
  const installed = () => rows("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'cost\\_%' ESCAPE '\\' ORDER BY name");
  const reopen = () => {
    live.closeDb();
    db = live.openDb();
  };
  const current = installed();
  assert.ok(current.length > 10);
  // An older build's trigger that watched fewer columns, one lost with a rebuilt table, and one since retired.
  db.exec(`DROP TRIGGER cost_tasks_changed; DROP TRIGGER cost_inspector_prs_changed;
    CREATE TRIGGER cost_tasks_changed AFTER UPDATE OF title ON tasks BEGIN SELECT 1; END;
    CREATE TRIGGER cost_retired AFTER INSERT ON tasks BEGIN SELECT 1; END`);
  reopen();
  assert.deepEqual(installed(), current);
  const version = () => db.prepare("PRAGMA schema_version").get()!.schema_version;
  const before = version();
  reopen();
  assert.equal(version(), before, "opening it again writes no schema");
  addTask(db, "t");
  await settle(db);
  assert.deepEqual(rows("SELECT task_id FROM cost_tasks"), [{ task_id: "t" }]);
});

test("history that is interrupted continues where it stopped, to the same answer", async () => {
  pastDatabase();
  db = live.openDb();
  let restarts = 0;
  while (refreshSlice(db, 0)) {
    if (++restarts % 25) continue;
    live.closeDb();
    db = live.openDb();
  }
  assert.ok(restarts > 50);
  assertSummaryMatchesLedger(db);
  const resumed = rows(SUMMARY);
  freshDatabase();
  pastDatabase();
  db = live.openDb();
  await settle(db);
  assert.deepEqual(resumed, rows(SUMMARY));
});
