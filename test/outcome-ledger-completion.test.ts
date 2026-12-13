import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import type { ServerEvent, Task } from "../src/shared/types.ts";
import { mkSession, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The outcome ledger's completion write, through the real TaskManager and both writers of
// `done`: `finishCompletion` (Mark done, MCP complete, merges, inferred completions) and the
// managed end route (`completeManagedEpisode`). Fake agents only; no model tokens.

const home = tempDir("mission-outcome-ledger-completion-");
process.env.HARNESS_HOME = home;

const db = await import("../src/server/db.ts");
const { openDb, upsertTask, getTask, bindTaskWorkEpisode, replaceSessionWorkEpisode, reserveRetroFollowup } = db;
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { observeManagedEpisode, managedEpisode } = await import("../src/server/managed-episodes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { OUTCOME_LEDGER_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { setLiveRetroCorrections } = await import("../src/server/outcome-ledger/evidence.ts");
const { recordCompletionOutcome } = await import("../src/server/outcome-ledger/record.ts");
const { listTaskOutcomes } = await import("../src/server/outcome-ledger/read.ts");
const { insertRetroReport, insertTaskOutcome, pruneSessionRetroCorrections, SESSION_RETRO_CORRECTION_MAX_AGE_MS } = await import("../src/server/outcome-ledger/store.ts");
const { reportRetroOutcome } = await import("../src/server/outcome-ledger/report.ts");
const { RETRO_NO_CHANGE_OUTCOME } = await import("../src/server/retro-tool.ts");
const { parsePrUrl } = await import("../src/server/inspector/github.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { TOUR_DEMO_LABEL } = await import("../src/server/tours.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const LEDGER_TABLES = ["retro_outcome_reports", "task_outcome_lessons", "task_outcomes", "session_retro_corrections"];
afterEach(() => {
  for (const table of LEDGER_TABLES) openDb().exec(`DELETE FROM ${table}`);
  openDb().exec("DROP TRIGGER IF EXISTS temp.outcome_ledger_fails");
});

/** Insert a row, filling every other NOT NULL column without a default with a placeholder. */
function insert(table: string, values: Record<string, string | number | null>): void {
  const columns = openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string; notnull: number; dflt_value: unknown; type: string; pk: number;
  }>;
  const row: Record<string, string | number | null> = {};
  for (const column of columns) {
    if (column.notnull && column.dflt_value === null && !(column.name in values)) {
      row[column.name] = /INT/i.test(column.type) ? 0 : `${column.name}-fixture`;
    }
  }
  Object.assign(row, values);
  const names = Object.keys(row);
  openDb().prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...names.map((name) => row[name]!));
}

function ledgerOn(t: TestContext) {
  return overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, true);
}

function setup(t: TestContext) {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  return { registry, tasks };
}

/** A running task, filed the way dispatch leaves one. */
function running(registry: InstanceType<typeof Registry>, over: Partial<Task>): Task {
  const task = mkTask({ status: "running", repoRoot: "/fake/repo", title: `Task ${over.id}`, ...over });
  registry.upsertTask(task);
  return task;
}

const rowsFor = (taskId: string) => listTaskOutcomes({ task: taskId }).outcomes;

test("a clean run's completion writes one no-lesson / clean row with its snapshot", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  running(registry, { id: "clean-1", sessionId: "s-clean", kind: "scout" });
  const done = await tasks.complete("clean-1", "shipped");
  assert.equal(done?.status, "done");
  const rows = rowsFor("clean-1");
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row!.outcome, "no-lesson");
  assert.equal(row!.reason, "clean");
  assert.deepEqual(row!.retroReasons, []);
  assert.equal(row!.completedAt, done!.completedAt);
  assert.equal(row!.settledAt, row!.recordedAt);
  assert.deepEqual(
    { taskTitle: row!.taskTitle, taskKind: row!.taskKind, repoRoot: row!.repoRoot, sessionId: row!.sessionId, origin: row!.origin, workPr: row!.workPr, lessons: row!.lessons },
    { taskTitle: "Task clean-1", taskKind: "scout", repoRoot: "/fake/repo", sessionId: "s-clean", origin: null, workPr: null, lessons: [] },
  );
});

test("the row snapshots the task's origin surface, and reads an unknown one as a dashboard task", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  for (const [id, surface] of [["origin-home", "home-session"], ["origin-mctl", "mctl"], ["origin-other", "web"]] as const) {
    running(registry, { id });
    openDb().prepare("UPDATE tasks SET origin_surface = ? WHERE id = ?").run(surface, id);
    await tasks.complete(id, "done");
  }
  assert.equal(rowsFor("origin-home")[0]?.origin, "home-session");
  assert.equal(rowsFor("origin-mctl")[0]?.origin, "mctl");
  assert.equal(rowsFor("origin-other")[0]?.origin, null);
  assert.deepEqual(listTaskOutcomes({ origin: "home-session" }).outcomes.map((row) => row.taskId), ["origin-home"]);
});

test("a human-resolved review makes the run retro-pending with corrections", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  insert("reviews", { id: "rv-human", session_id: "s-review", status: "answered", resolved_by: "human", created_at: 1 });
  running(registry, { id: "review-1", sessionId: "s-review" });
  await tasks.complete("review-1", "done");
  const [row] = rowsFor("review-1");
  assert.equal(row?.outcome, null);
  assert.equal(row?.reason, "retro-pending");
  assert.deepEqual(row?.retroReasons, ["corrections"]);
  assert.equal(row?.settledAt, null);
});

test("a Foreman-resolved review is not steering", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  insert("reviews", { id: "rv-foreman", session_id: "s-foreman", status: "answered", resolved_by: "foreman", created_at: 1 });
  running(registry, { id: "foreman-1", sessionId: "s-foreman" });
  await tasks.complete("foreman-1", "done");
  assert.equal(rowsFor("foreman-1")[0]?.reason, "clean");
});

test("a transcript correction survives a restart through its durable row", async (t) => {
  ledgerOn(t);
  const before = new Registry();
  before.recordRetroCorrections("s-transcript");
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM session_retro_corrections WHERE session_id = 's-transcript'").get()!.n, 1);
  // A fresh Registry stands in for the restarted daemon: its in-memory flag is empty.
  const { registry, tasks } = setup(t);
  assert.equal(registry.hasRetroCorrections("s-transcript"), false);
  running(registry, { id: "transcript-1", sessionId: "s-transcript" });
  await tasks.complete("transcript-1", "done");
  const [row] = rowsFor("transcript-1");
  assert.equal(row?.reason, "retro-pending");
  assert.deepEqual(row?.retroReasons, ["corrections"]);
});

test("a correction seen while the flag was off is read from the live registry flag", async (t) => {
  const setFlag = overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, false);
  const { registry, tasks } = setup(t);
  registry.recordRetroCorrections("s-live");
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM session_retro_corrections").get()!.n, 0);
  setFlag(true);
  running(registry, { id: "live-1", sessionId: "s-live" });
  await tasks.complete("live-1", "done");
  assert.deepEqual(rowsFor("live-1")[0]?.retroReasons, ["corrections"]);
});

test("resolved Inspector findings on the episode's pull requests make the run retro-pending with findings", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const prUrl = "https://github.com/example/demo/pull/41";
  const secondary = "https://github.com/example/other/pull/7";
  const now = Date.now();
  running(registry, { id: "findings-1", sessionId: "s-findings" });
  bindTaskWorkEpisode({ taskId: "findings-1", episodeId: "ep-findings", sessionId: "s-findings", agentSessionId: "native-findings",
    branch: "b", prUrl, prHeadSha: null, mergedAt: null, boundAt: now, updatedAt: now });
  insert("work_episode_prs", { episode_id: "ep-findings", repo_root: "/fake/other", session_id: "s-findings", task_id: "findings-1",
    pr_url: secondary, updated_at: now });
  for (const [url, comments] of [[prUrl, 1], [secondary, 2]] as const) {
    const key = parsePrUrl(url)!.key;
    insert("inspector_prs", { key, url, adopted_at: now, updated_at: now, merge_commit_sha: url === prUrl ? "abc123" : null });
    for (let i = 0; i < comments; i++) insert("inspector_comments", { id: `${key}-c${i}`, fingerprint: `fp-${i}`, pr_key: key, status: "resolved" });
  }
  await tasks.complete("findings-1", "done");
  const [row] = rowsFor("findings-1");
  assert.equal(row?.reason, "retro-pending");
  assert.deepEqual(row?.retroReasons, ["findings"]);
  assert.equal(row?.episodeId, "ep-findings");
  assert.deepEqual(row?.workPr, { url: prUrl, mergedAt: null, mergeSha: "abc123" });
});

/** An Inspector ledger row for `url` with `resolved` resolved findings. */
function inspected(url: string, resolved: number): void {
  const now = Date.now();
  const key = parsePrUrl(url)!.key;
  insert("inspector_prs", { key, url, adopted_at: now, updated_at: now });
  for (let i = 0; i < resolved; i++) insert("inspector_comments", { id: `${key}-r${i}`, fingerprint: `fp-r${i}`, pr_key: key, status: "resolved" });
}

test("with no current episode binding, findings are summed over the primary pull request and every secondary one", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const primary = "https://github.com/example/demo/pull/51";
  const secondary = "https://github.com/example/other/pull/52";
  const now = Date.now();
  running(registry, { id: "unbound-1", sessionId: "s-unbound" });
  // No current binding: the primary pull request is the task's merged historical one.
  insert("historical_task_work_episode_bindings", { task_id: "unbound-1", episode_id: "ep-old", session_id: "s-unbound",
    agent_session_id: "native-unbound", pr_url: primary, merged_at: now - 1000, bound_at: now - 5000, updated_at: now - 1000 });
  insert("work_episode_prs", { episode_id: "ep-old", repo_root: "/fake/other", session_id: "s-unbound", task_id: "unbound-1",
    pr_url: secondary, updated_at: now });
  inspected(primary, 1);
  await tasks.complete("unbound-1", "done");
  const [row] = rowsFor("unbound-1");
  assert.equal(db.taskWorkEpisodeForTask("unbound-1"), null);
  assert.equal(row?.episodeId, null);
  assert.equal(row?.reason, "retro-pending");
  assert.deepEqual(row?.retroReasons, ["findings"]);
  assert.deepEqual(row?.workPr, { url: primary, mergedAt: now - 1000, mergeSha: null });
});

test("with no current episode binding, a secondary pull request's findings alone count", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const secondary = "https://github.com/example/other/pull/53";
  running(registry, { id: "unbound-2", sessionId: "s-unbound-2" });
  insert("work_episode_prs", { episode_id: "ep-any", repo_root: "/fake/other", session_id: "s-unbound-2", task_id: "unbound-2",
    pr_url: secondary, updated_at: Date.now() });
  inspected(secondary, 2);
  await tasks.complete("unbound-2", "done");
  const [row] = rowsFor("unbound-2");
  assert.equal(row?.reason, "retro-pending");
  assert.deepEqual(row?.retroReasons, ["findings"]);
  assert.equal(row?.workPr, null);
});

test("with a current binding, a secondary pull request from another episode does not count", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const current = "https://github.com/example/demo/pull/54";
  const stale = "https://github.com/example/other/pull/55";
  const now = Date.now();
  running(registry, { id: "bound-other", sessionId: "s-bound-other" });
  bindTaskWorkEpisode({ taskId: "bound-other", episodeId: "ep-current", sessionId: "s-bound-other", agentSessionId: "native-bound-other",
    branch: "b", prUrl: current, prHeadSha: null, mergedAt: null, boundAt: now, updatedAt: now });
  insert("work_episode_prs", { episode_id: "ep-previous", repo_root: "/fake/other", session_id: "s-bound-other", task_id: "bound-other",
    pr_url: stale, updated_at: now });
  inspected(current, 0);
  inspected(stale, 3);
  await tasks.complete("bound-other", "done");
  const [row] = rowsFor("bound-other");
  assert.equal(row?.episodeId, "ep-current");
  assert.equal(row?.reason, "clean");
  assert.deepEqual(row?.retroReasons, []);
});

test("both reasons come in retroSummary()'s order", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const prUrl = "https://github.com/example/demo/pull/42";
  const now = Date.now();
  registry.recordRetroCorrections("s-both");
  running(registry, { id: "both-1", sessionId: "s-both" });
  bindTaskWorkEpisode({ taskId: "both-1", episodeId: "ep-both", sessionId: "s-both", agentSessionId: "native-both",
    branch: "b", prUrl, prHeadSha: null, mergedAt: null, boundAt: now, updatedAt: now });
  const key = parsePrUrl(prUrl)!.key;
  insert("inspector_prs", { key, url: prUrl, adopted_at: now, updated_at: now });
  insert("inspector_comments", { id: `${key}-c`, pr_key: key, status: "resolved" });
  await tasks.complete("both-1", "done");
  assert.deepEqual(rowsFor("both-1")[0]?.retroReasons, ["corrections", "findings"]);
});

test("residents, post-merge retro follow-ups and tour demo tasks write nothing", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  running(registry, { id: "tour-1", labels: [TOUR_DEMO_LABEL] });
  running(registry, { id: "followup-1" });
  reserveRetroFollowup({ sourceTaskId: "source-1", sourceEpisodeId: "ep-source", sourceSessionId: "s-source", retroTaskId: "followup-1", now: Date.now() });
  for (const id of ["tour-1", "followup-1"]) {
    assert.equal((await tasks.complete(id, "done"))?.status, "done", id);
    assert.deepEqual(rowsFor(id), [], id);
  }
  // A resident's completion through the same shared write.
  const resident = mkTask({ id: "resident-1", kind: "resident", status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  openDb().exec("SAVEPOINT test_resident");
  recordCompletionOutcome(resident, { ...resident, status: "running", completedAt: null });
  openDb().exec("RELEASE test_resident");
  assert.deepEqual(rowsFor("resident-1"), []);
});

test("a reopened task's second completion gets its own row; a replayed completion gets none", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  running(registry, { id: "reopen-1" });
  const first = await tasks.complete("reopen-1", "first");
  // Mark done again on a task already done: not a transition, so no row.
  await tasks.complete("reopen-1", "again");
  assert.equal(rowsFor("reopen-1").length, 1);
  // The same completion written twice (both writers of `done` in one transaction): one row.
  const doneTask = getTask("reopen-1")!;
  const replay = () => {
    openDb().exec("SAVEPOINT test_replay");
    recordCompletionOutcome({ ...doneTask, completedAt: first!.completedAt }, { ...doneTask, status: "running" });
    openDb().exec("RELEASE test_replay");
  };
  replay();
  replay();
  assert.equal(rowsFor("reopen-1").length, 1);
  // Reopen, then complete again.
  registry.upsertTask({ ...getTask("reopen-1")!, status: "running", completedAt: null, outcome: null });
  await new Promise((resolve) => setTimeout(resolve, 2));
  const second = await tasks.complete("reopen-1", "second");
  const rows = rowsFor("reopen-1");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.completedAt), [second!.completedAt, first!.completedAt]);
});

test("a ledger failure is rolled back alone: the task is still done and nothing is recorded", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  openDb().exec(`CREATE TEMP TRIGGER outcome_ledger_fails BEFORE INSERT ON main.task_outcomes
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`);
  running(registry, { id: "fails-1", sessionId: "s-fails" });
  const done = await tasks.complete("fails-1", "done anyway");
  assert.equal(done?.status, "done");
  assert.equal(getTask("fails-1")?.status, "done");
  assert.equal(registry.getTask("fails-1")?.status, "done");
  assert.deepEqual(rowsFor("fails-1"), []);
  assert.ok(errors.some((args) => String(args[0]).startsWith("[outcome-ledger]") && args.includes("fails-1")));
  assert.equal(openDb().isTransaction, false);
});

test("flag off writes nothing, and flag on leaves the plain branch's task and event unchanged", async (t) => {
  const setFlag = overrideFeatureFlag(t, OUTCOME_LEDGER_FLAG_ID, false);
  const { registry, tasks } = setup(t);
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  const completeAndCapture = async (id: string) => {
    running(registry, { id, title: "Same shape" });
    events.length = 0;
    const done = await tasks.complete(id, "done");
    const upserts = events.filter((event) => event.type === "task_upsert" && event.task.id === id);
    const normalize = (task: Task) => ({ ...task, id: "x", completedAt: 0, updatedAt: 0 });
    return { persisted: normalize(getTask(id)!), returned: normalize(done!), upserts: upserts.map((event) => normalize((event as Extract<ServerEvent, { type: "task_upsert" }>).task)) };
  };
  const off = await completeAndCapture("plain-off");
  assert.deepEqual(rowsFor("plain-off"), []);
  setFlag(true);
  const on = await completeAndCapture("plain-on");
  assert.equal(rowsFor("plain-on").length, 1);
  assert.deepEqual(on, off);
  assert.equal(off.upserts.length, 1);
});

test("the insert skips only a duplicate completion; any other constraint failure throws", () => {
  const row = {
    id: "dup-1", taskId: "dup-task", completedAt: 77, episodeId: null, sessionId: null, repoRoot: "/fake/repo",
    taskTitle: "Dup", taskKind: "ship" as const, origin: null, outcome: "no-lesson" as const, reason: "clean" as const,
    retroReasons: [], reviewId: null, retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 77,
  };
  assert.equal(insertTaskOutcome(row), true);
  assert.equal(insertTaskOutcome({ ...row, id: "dup-2" }), false);
  // A value the table's CHECKs refuse is an error, not a silently skipped row.
  assert.throws(() => insertTaskOutcome({ ...row, id: "bad-origin", completedAt: 78, origin: "web" as never }), /CHECK/);
  assert.throws(() => insertTaskOutcome({ ...row, id: "bad-pair", completedAt: 79, outcome: null }), /CHECK/);
  assert.deepEqual(rowsFor("dup-task").map((r) => r.id), ["dup-1"]);
});

test("startup prune drops correction signals older than 180 days and keeps newer ones", () => {
  const now = Date.now();
  insert("session_retro_corrections", { session_id: "old", observed_at: now - SESSION_RETRO_CORRECTION_MAX_AGE_MS - 1 });
  insert("session_retro_corrections", { session_id: "new", observed_at: now - 1000 });
  assert.equal(pruneSessionRetroCorrections(now), 1);
  const left = openDb().prepare("SELECT session_id FROM session_retro_corrections").all().map((row) => row.session_id);
  assert.deepEqual(left, ["new"]);
});

// --- The second writer of `done`: the managed end route ---

const resumeHeaders = { host: "127.0.0.1:7317", "content-type": "application/json" };

function managedTask(name: string, kind: Task["kind"]) {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const cwd = tempDir("outcome-episode-");
  const prUrl = `https://github.com/example/demo/pull/${name.length + 100}`;
  const session = mkSession({ id: name, cwd, agentSessionId: name + "-native", prUrl, prState: "open" });
  const task = mkTask({ id: name + "-task", sessionId: name, kind, status: "running", provider: null, worktreePath: null, repoRoot: cwd });
  const now = Date.now();
  const binding = { episodeId: name + "-episode", sessionId: name, agentSessionId: session.agentSessionId!,
    branch: null, prUrl, prHeadSha: null, mergedAt: null, updatedAt: now };
  upsertTask(task);
  replaceSessionWorkEpisode({ ...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null });
  bindTaskWorkEpisode({ ...binding, taskId: task.id, boundAt: now });
  const episode = observeManagedEpisode(session, task)!;
  return { session, task, episode };
}

test("a managed episode ended through the end route writes one row", async (t) => {
  ledgerOn(t);
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false }); });
  const { session, task, episode } = managedTask("managed-end", "ship");
  const registry = new Registry();
  const tasks = new TaskManager(registry, {});
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const response = await app.request(`/api/managed-episodes/${episode.id}/end`, {
    method: "POST", headers: resumeHeaders,
    body: JSON.stringify({ expectedSessionId: session.id, expectedTaskId: task.id, expectedDisposition: "Ended without shipping" }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(managedEpisode(episode.id)?.disposition, "Ended without shipping");
  const done = getTask(task.id)!;
  assert.equal(done.status, "done");
  const rows = rowsFor(task.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.completedAt, done.completedAt);
  assert.equal(rows[0]!.reason, "clean");
  assert.equal(rows[0]!.episodeId, episode.id);
});

test("a completion that closes its episode's session in the same transaction writes exactly one row", async (t) => {
  ledgerOn(t);
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false }); });
  const { session, task, episode } = managedTask("closes-episode", "ship");
  const registry = new Registry();
  registry.upsertTask(task);
  const tasks = new TaskManager(registry, {});
  t.after(() => tasks.stopMissionSessionClosures());
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  // A concluded mission run's completion: `finishCompletion` also ends the episode's session
  // (`endManagedEpisodeInTransaction`) inside its own transaction.
  const runCompletion = (tasks as unknown as { runCompletion: (id: string, input: object) => Promise<Task | null> }).runCompletion.bind(tasks);
  const done = await runCompletion(task.id, {
    outcome: "run concluded", satisfyDependents: false, requireStopped: false, confirmIncompleteScout: false,
    inferredFrom: null, closeSessionId: session.id,
  });
  assert.equal(done?.status, "done");
  assert.ok(managedEpisode(episode.id)?.disposition);
  const rows = rowsFor(task.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.completedAt, getTask(task.id)!.completedAt);
});

// --- Retro reports reaching the completion (phase 2) ---

/** A report filed while the task ran, as `report.ts` stores it: lesson fields already computed. */
function waitingReport(taskId: string, episodeKey: string, over: Partial<Parameters<typeof insertRetroReport>[0]> = {}) {
  insertRetroReport({
    id: `report-${taskId}-${episodeKey}`, taskId, episodeKey, sessionId: `s-${taskId}`, reporterTaskId: taskId,
    reviewId: `rv-${taskId}`, result: "committed", commits: [{ repoRoot: "/fake/repo", sha: "a".repeat(40) }],
    lessons: [{ repoRoot: "/fake/repo", path: ".agents/memory/waiting.md", change: "added", contentSha256: "b".repeat(64), commit: "a".repeat(40) }],
    outcomeId: null, reportedAt: 1_000, attachedAt: null, updatedAt: 1_000, ...over,
  });
}

test("a managed episode ended through the end route attaches the report waiting for it", async (t) => {
  ledgerOn(t);
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: false }); });
  const { session, task, episode } = managedTask("managed-report", "ship");
  waitingReport(task.id, episode.id);
  const registry = new Registry();
  const tasks = new TaskManager(registry, {});
  t.after(setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId)));
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const response = await app.request(`/api/managed-episodes/${episode.id}/end`, {
    method: "POST", headers: resumeHeaders,
    body: JSON.stringify({ expectedSessionId: session.id, expectedTaskId: task.id, expectedDisposition: "Ended without shipping" }),
  });
  assert.equal(response.status, 200, await response.text());
  const [row] = rowsFor(task.id);
  assert.deepEqual({ outcome: row!.outcome, reason: row!.reason, reviewId: row!.reviewId }, { outcome: "lesson", reason: "committed", reviewId: `rv-${task.id}` });
  assert.deepEqual(row!.lessons.map((l) => [l.outcomeId, l.path, l.state, l.approvedAt, l.committedAt]), [[row!.id, ".agents/memory/waiting.md", "committed", 1_000, 1_000]]);
  const stored = openDb().prepare("SELECT outcome_id FROM retro_outcome_reports").get() as { outcome_id: string };
  assert.equal(stored.outcome_id, row!.id);
});

test("a reopened task's second completion leaves the first row's report and lessons, and takes a report of its own", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  insert("reviews", { id: "rv-reopen-2", session_id: "s-reopen-2", kind: "plan-decisions", status: "answered", resolved_by: "human", created_at: 1 });
  running(registry, { id: "reopen-2", sessionId: "s-reopen-2" });
  waitingReport("reopen-2", "none");
  await tasks.complete("reopen-2", "first");
  const [first] = rowsFor("reopen-2");
  assert.equal(first!.outcome, "lesson");
  assert.equal(first!.lessons.length, 1);

  registry.upsertTask({ ...getTask("reopen-2")!, status: "running", completedAt: null, outcome: null });
  await new Promise((resolve) => setTimeout(resolve, 2));
  await tasks.complete("reopen-2", "second");
  const [second, firstAgain] = rowsFor("reopen-2");
  assert.equal(second!.reason, "retro-pending", "no waiting report, so the second row is classified from evidence");
  assert.deepEqual(second!.lessons, []);
  assert.deepEqual(firstAgain, first, "the first row keeps its report and lessons");

  const settled = await reportRetroOutcome({
    sessionId: "s-reopen-2", cwd: null, task: getTask("reopen-2")!, result: "none-approved", reviewId: "rv-reopen-2", commits: [],
  });
  assert.deepEqual(settled, { ok: true, replayed: false, outcomeId: second!.id, targetTaskId: "reopen-2", lessons: 0 });
  assert.equal(rowsFor("reopen-2")[0]!.reason, "none-approved");
  assert.deepEqual(rowsFor("reopen-2")[1], first);
});

test("a report left under an episode that rolled over is still taken by the task's completion", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  running(registry, { id: "rollover-1" });
  // Filed under episode A; the task was then rebound, so it completes with no episode A binding.
  waitingReport("rollover-1", "ep-before-rollover");
  await tasks.complete("rollover-1", "done");
  const [row] = rowsFor("rollover-1");
  assert.equal(row!.outcome, "lesson");
  assert.equal(row!.lessons.length, 1);
  const stored = openDb().prepare("SELECT outcome_id FROM retro_outcome_reports").get() as { outcome_id: string | null };
  assert.equal(stored.outcome_id, row!.id);
});

test("a report for the completion's own episode wins over one left under an earlier episode", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  running(registry, { id: "rollover-2" });
  waitingReport("rollover-2", "ep-old", { id: "report-old", result: "none-approved", commits: [], lessons: [], reportedAt: 9_000, updatedAt: 9_000 });
  waitingReport("rollover-2", "none", { id: "report-current", reportedAt: 1_000 });
  await tasks.complete("rollover-2", "done");
  const [row] = rowsFor("rollover-2");
  assert.equal(row!.reason, "committed", "the exact episode match, though older");
  const attached = openDb().prepare("SELECT id FROM retro_outcome_reports WHERE outcome_id IS NOT NULL").all() as Array<{ id: string }>;
  assert.deepEqual(attached.map((r) => r.id), ["report-current"]);
  const retired = openDb().prepare("SELECT id FROM retro_outcome_reports WHERE retired_at IS NOT NULL").all() as Array<{ id: string }>;
  assert.deepEqual(retired.map((r) => r.id), ["report-old"], "the completion closes the cycle the other report was filed in");

  // Reopen and complete again with no new report: the retired report settles nothing.
  registry.upsertTask({ ...getTask("rollover-2")!, status: "running", completedAt: null, outcome: null });
  await new Promise((resolve) => setTimeout(resolve, 2));
  await tasks.complete("rollover-2", "again");
  const [second] = rowsFor("rollover-2");
  assert.equal(second!.reason, "clean", "classified from evidence, not from the earlier cycle's report");
  assert.deepEqual(second!.lessons, []);

  // A new report for the same episode key is not blocked by the retired one, and settles its own row.
  registry.upsertTask({ ...getTask("rollover-2")!, status: "running", completedAt: null, outcome: null });
  waitingReport("rollover-2", "ep-old", { id: "report-third", result: "nothing-to-propose", reviewId: null, commits: [], lessons: [] });
  await new Promise((resolve) => setTimeout(resolve, 2));
  await tasks.complete("rollover-2", "third");
  assert.equal(rowsFor("rollover-2")[0]!.reason, "nothing-to-propose");
});

/** A done source task with a `retro-pending` row, and its post-merge follow-up, running. */
function followupFixture(registry: InstanceType<typeof Registry>, name: string) {
  const source = mkTask({ id: `${name}-source`, status: "done", completedAt: 5_000, repoRoot: "/fake/repo" });
  registry.upsertTask(source);
  insertTaskOutcome({
    id: `${name}-row`, taskId: source.id, completedAt: 5_000, episodeId: `${name}-ep`, sessionId: null, repoRoot: "/fake/repo",
    taskTitle: "Source", taskKind: "ship", origin: null, outcome: null, reason: "retro-pending", retroReasons: ["corrections"],
    reviewId: null, retroTaskId: null, workPrUrl: null, workMergedAt: null, workMergeSha: null, recordedAt: 5_000,
  });
  running(registry, { id: `${name}-retro` });
  reserveRetroFollowup({ sourceTaskId: source.id, sourceEpisodeId: `${name}-ep`, sourceSessionId: "s-source", retroTaskId: `${name}-retro`, now: Date.now() });
  return { sourceId: source.id, retroId: `${name}-retro` };
}

test("a follow-up that completes with no change and no report settles its source row as no-change", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const { sourceId, retroId } = followupFixture(registry, "nochange");
  await tasks.complete(retroId, RETRO_NO_CHANGE_OUTCOME);
  const [row] = rowsFor(sourceId);
  assert.deepEqual(
    { outcome: row!.outcome, reason: row!.reason, reviewId: row!.reviewId, retroTaskId: row!.retroTaskId, settled: row!.settledAt !== null },
    { outcome: "no-lesson", reason: "no-change", reviewId: null, retroTaskId: retroId, settled: true },
  );
  assert.deepEqual(rowsFor(retroId), [], "the follow-up still has no row of its own");
});

test("a follow-up's no-change completion leaves a reported source row, and any other outcome leaves it pending", async (t) => {
  ledgerOn(t);
  const { registry, tasks } = setup(t);
  const reported = followupFixture(registry, "reported");
  // The follow-up reported first, as the skill says, then completed with no change.
  waitingReport(reported.sourceId, "reported-ep", {
    reporterTaskId: reported.retroId, result: "none-approved", commits: [], lessons: [], outcomeId: "reported-row", attachedAt: 2_000,
  });
  openDb().prepare("UPDATE task_outcomes SET outcome = 'no-lesson', reason = 'none-approved', settled_at = 2000 WHERE id = 'reported-row'").run();
  await tasks.complete(reported.retroId, RETRO_NO_CHANGE_OUTCOME);
  assert.equal(rowsFor(reported.sourceId)[0]!.reason, "none-approved");

  const other = followupFixture(registry, "other");
  await tasks.complete(other.retroId, "opened a memory pull request");
  assert.equal(rowsFor(other.sourceId)[0]!.reason, "retro-pending");
});
