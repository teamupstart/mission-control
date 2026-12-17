import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, test, type TestContext } from "node:test";
import { Hono } from "hono";
import type { AchievementBatchView, AchievementsView } from "../src/shared/achievements.ts";
import type { Alert } from "../src/shared/alerts.ts";
import type { AwayBuffer } from "../src/shared/away-buffer.ts";
import type { ReviewItem, ServerEvent, Session, Task } from "../src/shared/types.ts";
import { mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";

// Phase 3's live-only achievements against a real state database: the concurrency fold and
// Command deck, the tour window, the hook points' moments, Standing orders' autopilot marker,
// Lesson learned, and the per-pull-request CI and Inspector observations.

const home = tempDir("mission-achievements-live-");
process.env.HARNESS_HOME = home;
// A binary that exists, so resolving it is never what fails a launch here.
process.env.MISSION_CLAUDE_BIN = "/bin/echo";

const { closeDb, openDb, markWorkEpisodeMerged } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { startAchievementTracker } = await import("../src/server/achievements/tracker.ts");
const { noteAchievementSignal, onAchievementSignal } = await import("../src/server/achievements/signals.ts");
const { applyTourSignal, resetTourWindowForTests, tourWindowOpen } = await import("../src/server/achievements/tour-window.ts");
const { achievementOperatorRequest } = await import("../src/server/achievements/requests.ts");
const { concurrencyUnlocks, approvesARetroMemory } = await import("../src/server/achievements/sources/live.ts");
const { prCraftUnlocks, readPrObservation } = await import("../src/server/achievements/pr-observations.ts");
const { ACHIEVEMENTS_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { allLlmRunners } = await import("../src/server/llm/index.ts");
const { readCatalog } = await import("../src/server/skills/catalog.ts");
const { emptyBuffer, foldAlerts } = await import("../src/shared/away-buffer.ts");
const { ACHIEVEMENT_TOUR_EXPIRY_MS } = await import("../src/shared/achievement-tours.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
type Tracker = ReturnType<typeof startAchievementTracker>;
type SignalOf = Parameters<typeof noteAchievementSignal>[0];

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
});

const FIXTURE_TABLES = [
  "achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta", "achievement_pr_observations",
  "tasks", "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs", "work_episode_sibling_prs",
];

const trackers: Tracker[] = [];
afterEach(() => {
  for (const tracker of trackers.splice(0)) tracker.stop();
  for (const table of FIXTURE_TABLES) openDb().exec(`DELETE FROM ${table}`);
  resetTourWindowForTests();
  setUiConfig({ achievementsEnabled: true });
});

/** Insert a row, filling every other NOT NULL column without a default with a placeholder. */
function insert(table: string, values: Record<string, string | number | null>): void {
  const columns = openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string; notnull: number; dflt_value: unknown; type: string;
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

const unlocked = () => new Set((openDb().prepare("SELECT key FROM achievement_unlocks").all() as Array<{ key: string }>).map((row) => row.key));
const meta = (key: string) => (openDb().prepare("SELECT value FROM achievement_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;

/** A tracker over a fake registry whose events the test fires and whose sessions it holds. */
function harness(t: TestContext, options: { sessions?: Session[]; tasks?: Map<string, ReturnType<typeof mkTask>> } = {}) {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const listeners = new Set<(event: ServerEvent) => void>();
  const announced: Array<{ view: AchievementsView; batch: AchievementBatchView | null }> = [];
  const sink = {
    subscribe(listener: (event: ServerEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    emitAchievements(view: AchievementsView, batch: AchievementBatchView | null) { announced.push({ view, batch }); },
    sessionList: () => options.sessions ?? [],
    getTask: (id: string) => options.tasks?.get(id),
  };
  const fire = (event: ServerEvent) => { for (const listener of new Set(listeners)) listener(event); };
  let clock = 1_000_000;
  const tracker = startAchievementTracker({ registry: sink, debounceMs: 60_000, env: {}, now: () => ++clock });
  trackers.push(tracker);
  tracker.flush();
  return { tracker, fire, announced };
}

const working = (id: string, over: Partial<Session> = {}) => mkSession({ id, state: "working", ...over });

// ---- concurrency ----

test("the concurrency fold: two working sessions earn nothing, three earn Three at once", () => {
  const none = () => false;
  assert.deepEqual(concurrencyUnlocks([working("a"), working("b"), mkSession({ id: "c", state: "idle" })], none), []);
  assert.deepEqual(concurrencyUnlocks([working("a"), working("b"), working("c")], none), ["three-at-once"]);
});

test("ten working sessions earn Ten at once, and Command deck only with a control grant and a running resident", () => {
  const none = () => false;
  const ten = Array.from({ length: 10 }, (_, i) => working(`w${i}`));
  assert.deepEqual(concurrencyUnlocks(ten, none), ["three-at-once", "ten-at-once"]);
  const grant = mkSession({ id: "g", state: "idle", sessionControlEnabled: true });
  const resident = mkSession({ id: "r", state: "idle", task: mkTaskSummary({ id: "res", kind: "resident" }) });
  assert.deepEqual(concurrencyUnlocks([...ten, grant], none), ["three-at-once", "ten-at-once"], "a grant without a resident");
  assert.deepEqual(concurrencyUnlocks([...ten, resident], none), ["three-at-once", "ten-at-once"], "a resident without a grant");
  assert.deepEqual(concurrencyUnlocks([...ten, grant, resident], none), ["three-at-once", "ten-at-once", "command-deck"]);
  // Copilot is not a resident the person runs, nor work of theirs: it counts toward nothing.
  const copilot = mkSession({ id: "c", state: "working", task: mkTaskSummary({ id: "copilot", kind: "resident" }) });
  const isCopilot = (session: { id: string }) => session.id === "c";
  assert.deepEqual(concurrencyUnlocks([...ten, grant, copilot], none, isCopilot), ["three-at-once", "ten-at-once"]);
  assert.deepEqual(concurrencyUnlocks([...ten.slice(0, 9), copilot], none, isCopilot), ["three-at-once"]);
  const exitedResident = { ...resident, state: "exited" as const };
  assert.deepEqual(concurrencyUnlocks([...ten.slice(0, 9), grant, exitedResident], none), ["three-at-once"],
    "nine working, and a resident that has left");
});

test("a tour's own sessions never count toward concurrency", (t) => {
  const tourTask = mkTask({ id: "tour-task", labels: ["tour-demo"] });
  const tour = (id: string) => working(id, { task: mkTaskSummary({ id: "tour-task" }) });
  const { tracker, fire } = harness(t, { sessions: [working("a"), working("b")], tasks: new Map([["tour-task", tourTask]]) });
  fire({ type: "session_upsert", session: tour("t1") });
  fire({ type: "session_upsert", session: tour("t2") });
  tracker.flush();
  assert.equal(unlocked().has("three-at-once"), false, "two real sessions and two tour sessions");
  fire({ type: "session_upsert", session: working("c") });
  tracker.flush();
  assert.equal(unlocked().has("three-at-once"), true);
});

test("the fold follows the registry: seeded sessions, upserts and removals, unlocked at the moment three are working", (t) => {
  const { tracker, fire } = harness(t, { sessions: [working("a")] });
  fire({ type: "session_upsert", session: working("b") });
  fire({ type: "session_remove", id: "a" });
  fire({ type: "session_upsert", session: working("c") });
  tracker.flush();
  assert.equal(unlocked().has("three-at-once"), false, "a left before c arrived: never three at once");
  fire({ type: "session_upsert", session: working("d") });
  tracker.flush();
  assert.equal(unlocked().has("three-at-once"), true);
});

// ---- the tour window ----

test("the tour window drops hands-on keys, keeps a real task's outcome, and lets Tour guide through", (t) => {
  const { tracker } = harness(t);
  applyTourSignal({ tourId: "see-work", runId: "run-aaaaaaaa", state: "started" });
  assert.equal(tourWindowOpen(), true);
  tracker.unlock(["unstuck", "line-by-line", "three-at-once"], { source: "live" });
  // A real task's merge while the tour runs: an outcome, read from the records.
  insert("tasks", { id: "real", title: "r", intent: "r", kind: "ship", agent: "claude", status: "running", repo_root: "/repo", created_at: 1, updated_at: 1 });
  insert("task_work_episode_bindings", { task_id: "real", episode_id: "e", session_id: "s", agent_session_id: "s", pr_url: "https://github.com/acme/app/pull/1", merged_at: null, bound_at: 1, updated_at: 1 });
  markWorkEpisodeMerged("s", "e", "https://github.com/acme/app/pull/1", 5_000);
  applyTourSignal({ tourId: "see-work", runId: "run-aaaaaaaa", state: "finished" });
  noteAchievementSignal({ type: "achieved", key: "tour-guide" });
  tracker.flush();
  const keys = unlocked();
  assert.equal(keys.has("unstuck"), false);
  assert.equal(keys.has("line-by-line"), false);
  assert.equal(keys.has("three-at-once"), true, "not hands-on");
  assert.equal(keys.has("first-ship"), true, "the operator's real work still counts");
  assert.equal(keys.has("tour-guide"), true);
  tracker.unlock(["unstuck"], { source: "live" });
  tracker.flush();
  assert.equal(unlocked().has("unstuck"), true, "after the window closes, hands-on counts again");
});

test("a repeated started refreshes a run, and a run with no signal expires on its own", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { announced } = harness(t);
  applyTourSignal({ tourId: "library", runId: "run-bbbbbbbb", state: "started" });
  t.mock.timers.tick(ACHIEVEMENT_TOUR_EXPIRY_MS - 1_000);
  applyTourSignal({ tourId: "library", runId: "run-bbbbbbbb", state: "started" });
  t.mock.timers.tick(ACHIEVEMENT_TOUR_EXPIRY_MS - 1_000);
  assert.equal(tourWindowOpen(), true, "the heartbeat kept it open past the first expiry");
  t.mock.timers.tick(2_000);
  assert.equal(tourWindowOpen(), false, "no signal for the whole expiry closes it");
  assert.deepEqual(announced.map((entry) => [entry.view.tourActive, entry.batch]), [[true, null], [false, null]],
    "opened once, closed once by its expiry; the refresh announced nothing");
  applyTourSignal({ tourId: "library", runId: "run-bbbbbbbb", state: "started" });
  assert.equal(tourWindowOpen(), true, "a started after expiry reopens it");
});

test("two runs: the window stays open until the last one leaves, for different and for the same tour", (t) => {
  for (const [a, b] of [["see-work", "library"], ["see-work", "see-work"]] as const) {
    resetTourWindowForTests();
    const { tracker, announced } = harness(t);
    applyTourSignal({ tourId: a, runId: `run-a-${b}-1`, state: "started" });
    applyTourSignal({ tourId: b, runId: `run-b-${b}-1`, state: "started" });
    applyTourSignal({ tourId: a, runId: `run-a-${b}-1`, state: "finished" });
    assert.equal(tourWindowOpen(), true, `${a}/${b}: one run left`);
    tracker.unlock(["equipped"], { source: "live" });
    tracker.flush();
    assert.equal(unlocked().has("equipped"), false, "still dropped while the other run is active");
    applyTourSignal({ tourId: b, runId: `run-b-${b}-1`, state: "exited" });
    assert.equal(tourWindowOpen(), false);
    assert.deepEqual(announced.map((entry) => entry.view.tourActive), [true, false],
      "announced when the first run started and when the last left, never between");
    tracker.stop();
  }
});

test("the window's close is announced on finished, on exited and on expiry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { announced } = harness(t);
  for (const ending of ["finished", "exited", "expiry"] as const) {
    applyTourSignal({ tourId: "setup", runId: `run-${ending}-x`, state: "started" });
    if (ending === "expiry") t.mock.timers.tick(ACHIEVEMENT_TOUR_EXPIRY_MS);
    else applyTourSignal({ tourId: "setup", runId: `run-${ending}-x`, state: ending });
  }
  assert.deepEqual(announced.map((entry) => entry.view.tourActive), [true, false, true, false, true, false]);
  assert.ok(announced.every((entry) => entry.batch === null));
});

test("the tour route: finishing unlocks Tour guide, exiting does not, and only the operator may call it", async (t) => {
  const { tracker } = harness(t);
  const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
  const post = (body: unknown, headers: Record<string, string> = {}) => app.request("/api/achievements/tour", {
    method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post({ tourId: "library", runId: "run-route-1", state: "started" })).status, 204);
  assert.equal(tourWindowOpen(), true);
  assert.equal((await post({ tourId: "library", runId: "run-route-1", state: "exited" })).status, 204);
  tracker.flush();
  assert.equal(unlocked().has("tour-guide"), false, "Exit is not finishing");
  assert.equal((await post({ tourId: "library", runId: "run-route-2", state: "finished" }, { "x-harness-token": "agent" })).status, 404);
  assert.equal((await post({ tourId: "library", runId: "bad id!", state: "finished" })).status, 400);
  assert.equal((await post({ tourId: "library", runId: "run-route-2", state: "finished" })).status, 204);
  tracker.flush();
  assert.equal(unlocked().has("tour-guide"), true);
});

// ---- the hook points' moments ----

test("every signalled moment unlocks its achievement through the tracker", (t) => {
  const { tracker } = harness(t);
  const keys = ["shelved-for-later", "unstuck", "call-sign", "line-by-line", "second-opinion", "away-and-back", "equipped"] as const;
  for (const key of keys) noteAchievementSignal({ type: "achieved", key });
  tracker.flush();
  for (const key of keys) assert.equal(unlocked().has(key), true, key);
});

test("Shelved for later: a backlog task signals it only once its launch hands it to an agent; a failed launch, a create-and-dispatch and a tour's task never do", async () => {
  const repo = join(home, "shelved-repo");
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  const registry = new Registry();
  const heard: SignalOf[] = [];
  const stop = onAchievementSignal((signal) => heard.push(signal));
  // The embedded (SDK) arm, with the supervisor faked: `fail` makes the launch itself throw
  // after the task was claimed, which is a dispatch that never reached an agent.
  let fail = false;
  const supervisor = {
    async start(input: { agent: "claude" | "codex" | "pi"; name: string; cwd: string }) {
      if (fail) throw new Error("the agent did not start");
      return registry.registerSdkSession({ id: `sdk:${input.name}`, agent: input.agent, name: input.name, cwd: input.cwd });
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  };
  const dispatcher = new Dispatcher(registry, async () => {}, {
    resolveRuntime: () => "sdk",
    ...MISSION_TEST_MCP_DEPS,
    supervisor: supervisor as never,
    assignCallSign: () => "Nova",
    inject: async () => assert.fail("an embedded dispatch never types at a pane"),
  });
  const backlogTask = (id: string, over: Partial<Task> = {}) => registry.upsertTask(mkTask({
    id, status: "backlog", repoRoot: repo, title: id, intent: `launch ${id}`, agent: "claude", kind: "ship", ...over,
  }));
  try {
    // A missing Persona refuses the launch before anything is provisioned.
    backlogTask("refused", { personaId: "missing" });
    await dispatcher.dispatch("refused");
    // The launch fails after the task was claimed, inside the agent's start.
    fail = true;
    backlogTask("failed-launch");
    await dispatcher.dispatch("failed-launch");
    assert.equal(registry.getTask("failed-launch")?.status, "failed");
    fail = false;
    backlogTask("straight", { status: "dispatching" });
    await dispatcher.dispatch("straight");
    backlogTask("tour", { labels: ["tour-demo"] });
    await dispatcher.dispatch("tour");
    assert.ok(registry.getTask("straight")?.sessionId, "the create-and-dispatch did launch");
    assert.deepEqual(heard, [], "nothing launched from the backlog: a refusal, a failed launch, a straight dispatch, a tour's task");

    backlogTask("shelved");
    await dispatcher.dispatch("shelved");
    assert.ok(registry.getTask("shelved")?.sessionId, "handed to an agent");
    assert.deepEqual(heard, [{ type: "achieved", key: "shelved-for-later" }], "and no call sign: that one was allocated");
  } finally {
    stop();
  }
});

test("Shelved for later through the dashboard's Dispatch: a backlog task whose launch fails earns nothing, one that reaches its agent earns it", async () => {
  // The user-facing path whole: `POST /api/tasks/:id/dispatch` (the Backlog card's Dispatch),
  // the real TaskManager and the real Dispatcher. Only the agent's start is faked.
  const repo = join(home, "shelved-route-repo");
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  const registry = new Registry();
  let fail = true;
  const supervisor = {
    async start(input: { agent: "claude" | "codex" | "pi"; name: string; cwd: string }) {
      if (fail) throw new Error("the agent did not start");
      return registry.registerSdkSession({ id: `sdk:${input.name}`, agent: input.agent, name: input.name, cwd: input.cwd });
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  };
  const tasks = new TaskManager(registry);
  (tasks as unknown as { dispatcher: InstanceType<typeof Dispatcher> }).dispatcher = new Dispatcher(registry, async () => {}, {
    resolveRuntime: () => "sdk",
    ...MISSION_TEST_MCP_DEPS,
    supervisor: supervisor as never,
    assignCallSign: () => "Nova",
    inject: async () => assert.fail("an embedded dispatch never types at a pane"),
  });
  const app = buildApp({ registry, reviews: {} as never, tasks, queues: {} as never });
  const dispatchFromBacklog = async (id: string) => {
    registry.upsertTask(mkTask({ id, status: "backlog", repoRoot: repo, title: id, intent: `launch ${id}`, agent: "claude", kind: "ship" }));
    const res = await app.request(`/api/tasks/${id}/dispatch`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200, await res.text());
    // The route starts the launch and answers; the launch settles on its own.
    for (let i = 0; i < 500; i++) {
      const task = registry.getTask(id);
      if (task?.status === "failed" || task?.sessionId) return task;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`${id} never settled: ${registry.getTask(id)?.status}`);
  };
  const heard: SignalOf[] = [];
  const stop = onAchievementSignal((signal) => heard.push(signal));
  try {
    const failed = await dispatchFromBacklog("shelved-fails");
    assert.equal(failed?.status, "failed", "the launch failed after the task was claimed");
    assert.equal(failed?.sessionId ?? null, null, "and nothing was handed to an agent");
    assert.deepEqual(heard, [], "a backlog dispatch whose launch failed is not Shelved for later");

    fail = false;
    const launched = await dispatchFromBacklog("shelved-launches");
    assert.ok(launched?.sessionId, "handed to an agent");
    assert.deepEqual(heard, [{ type: "achieved", key: "shelved-for-later" }]);
  } finally {
    stop();
  }
});

test("Call sign counts only a call sign the operator set: not an MCP caller and not a Foreman-declared request", async () => {
  const heard: SignalOf[] = [];
  const stop = onAchievementSignal((signal) => heard.push(signal));
  try {
    const stored = mkTask({ id: "named", status: "backlog" });
    const tasks = { get: () => stored, update: async () => ({ ok: true, task: stored }) };
    const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: tasks as never, queues: {} as never });
    const update = (body: unknown, headers: Record<string, string> = {}) => app.request("/api/tasks/named/update", {
      method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    assert.equal((await update({ callSign: "Nova" }, {
      "x-mission-operation-id": "a".repeat(32), "x-mission-operation-surface": "automation", "x-mission-operation-actor": "foreman",
    })).status, 200);
    assert.equal((await update({ callSign: "Nova" }, { "x-harness-token": "agent" })).status, 200);
    assert.equal((await update({ priority: "high" })).status, 200);
    assert.deepEqual(heard, [], "Foreman, an agent's token, and an edit that set no call sign");
    assert.equal((await update({ callSign: "Nova" })).status, 200);
    assert.deepEqual(heard, [{ type: "achieved", key: "call-sign" }]);
  } finally {
    stop();
  }

  // The request test itself, on both kinds of route.
  const probe = new Hono();
  probe.all("*", (c) => c.json({ operator: achievementOperatorRequest(c) }));
  const ask = async (path: string, headers: Record<string, string> = {}) =>
    ((await (await probe.request(path, { headers: { host: "127.0.0.1", ...headers } })).json()) as { operator: boolean }).operator;
  assert.equal(await ask("/api/tasks/x/update"), true);
  assert.equal(await ask("/mcp/tasks/x/update"), false, "an MCP route is never the operator's hand");
  assert.equal(await ask("/api/tasks/x/update", { "x-mission-operation-actor": "foreman" }), false);
  assert.equal(await ask("/api/tasks/x/update", { "x-mission-operation-actor": "agent" }), false);
  assert.equal(await ask("/api/tasks/x/update", { origin: "https://example.com" }), false);
});

// ---- the remaining hook sites, each through its own route ----

/** Foreman's own call to the daemon, declared the way its client declares every request. */
const FOREMAN = { "x-mission-operation-id": "f".repeat(32), "x-mission-operation-surface": "automation", "x-mission-operation-actor": "foreman" };

/** One app over the stub deps these routes read, and every signal heard while `body` runs. */
async function hearing(
  deps: Partial<Parameters<typeof buildApp>[0]>,
  body: (call: (method: string, path: string, json?: unknown, headers?: Record<string, string>) => Promise<Response>, heard: SignalOf[]) => Promise<void>,
): Promise<SignalOf[]> {
  const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never, ...deps });
  const call = async (method: string, path: string, json?: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method,
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const heard: SignalOf[] = [];
  const stop = onAchievementSignal((signal) => heard.push(signal));
  try {
    await body(call, heard);
  } finally {
    stop();
  }
  return heard;
}

const UNSTUCK: SignalOf = { type: "achieved", key: "unstuck" };

test("Unstuck through the dismiss route: only a Stuck row the operator dismisses counts", async () => {
  const signals = await hearing({}, async (call, heard) => {
    const dismiss = (itemId: string, headers?: Record<string, string>) =>
      call("POST", "/api/attention/dismissals", { items: [{ itemId, occurrence: "0badf00d", basis: 0 }] }, headers);
    assert.equal((await dismiss("blocked:s-1")).status, 200);
    assert.equal((await dismiss("stuck:s-2", FOREMAN)).status, 200);
    assert.deepEqual(heard, [], "a row that is not Stuck, and Foreman dismissing a Stuck one");
    assert.equal((await dismiss("stuck:s-3")).status, 200);
  });
  assert.deepEqual(signals, [UNSTUCK]);
});

test("Unstuck through the snooze route: the operator's Remind me later counts; an agent is refused and Foreman does not", async (t) => {
  overrideFeatureFlag(t, INBOX_TITLE_BAR_FLAG_ID, true);
  const signals = await hearing({}, async (call, heard) => {
    const snooze = (itemId: string, headers?: Record<string, string>) =>
      call("POST", "/api/attention/snoozes", { itemId, rule: "silent-working", delay: "1h" }, headers);
    assert.equal((await snooze("stuck:s-1", { "x-harness-token": "agent" })).status, 403);
    assert.equal((await snooze("stuck:s-2", FOREMAN)).status, 200);
    assert.deepEqual(heard, [], "an agent's refused snooze and Foreman's");
    assert.equal((await snooze("stuck:s-3")).status, 200);
  });
  assert.deepEqual(signals, [UNSTUCK]);
});

test("Second opinion through the resolve route: only an answer the operator sent with text counts", async () => {
  const registry = new Registry();
  registry.registerSdkSession({ id: "sdk:second", agent: "claude", name: "second", cwd: home });
  const signals = await hearing({ registry }, async (call, heard) => {
    const resolve = (body: unknown, headers?: Record<string, string>) =>
      call("POST", "/api/sessions/sdk:second/foreman-episode/resolve", body, headers);
    assert.equal((await resolve({ marker: "m-1", disposition: "skipped", sentText: null })).status, 200);
    assert.equal((await resolve({ marker: "m-1b", disposition: "skipped", sentText: "Use the second option" })).status, 200);
    assert.equal((await resolve({ marker: "m-2", disposition: "answered", sentText: "   " })).status, 200);
    assert.equal((await resolve({ marker: "m-3", disposition: "answered" })).status, 200);
    assert.equal((await resolve({ marker: "m-4", disposition: "answered", sentText: "Use the second option" }, FOREMAN)).status, 200);
    assert.equal((await call("POST", "/api/sessions/ghost/foreman-episode/resolve", { marker: "m-5", disposition: "answered", sentText: "Yes" })).status, 404);
    assert.deepEqual(heard, [], "two dismissals (one carrying the draft), an answer with no text, Foreman's own, and a session that is not there");
    assert.equal((await resolve({ marker: "m-6", disposition: "answered", sentText: "Use the second option" })).status, 200);
  });
  assert.deepEqual(signals, [{ type: "achieved", key: "second-opinion" }]);
});

test("Away and back through the digest route: a digest with something in it, read by the operator", async (t) => {
  // The digest's narrative is a model call: every runner answers here without one.
  for (const runner of allLlmRunners()) t.mock.method(runner, "run", async () => "While you were away, auth finished.");
  const event = (id: string): Alert => ({ id, kind: "idle", title: `${id} went idle`, body: "idle", sessionId: id, severity: "info" });
  const pending: Array<AwayBuffer | null> = [
    null,
    emptyBuffer(0),
    foldAlerts(emptyBuffer(0), [event("idle:foreman")], 1_000),
    foldAlerts(emptyBuffer(0), [event("idle:auth")], 1_000),
  ];
  const away = { takePending: () => pending.shift() ?? null };
  const signals = await hearing({ away: away as never }, async (call, heard) => {
    assert.equal((await call("GET", "/api/away/digest")).status, 204, "never away");
    assert.equal((await call("GET", "/api/away/digest")).status, 204, "away, and nothing happened");
    assert.equal((await call("GET", "/api/away/digest", undefined, FOREMAN)).status, 200);
    assert.deepEqual(heard, [], "two empty digests and one Foreman read");
    assert.equal((await call("GET", "/api/away/digest")).status, 200);
  });
  assert.deepEqual(signals, [{ type: "achieved", key: "away-and-back" }]);
});

test("Equipped through the skills route: a skill the operator switches on counts; switching one off, a no-op and Foreman do not", async () => {
  const skill = readCatalog().skills[0]?.id;
  assert.ok(skill, "the repository's skill catalog has a skill");
  const EQUIPPED: SignalOf = { type: "achieved", key: "equipped" };
  const signals = await hearing({}, async (call, heard) => {
    const put = async (patch: unknown, headers?: Record<string, string>) => {
      const res = await call("PUT", "/api/skills/config", patch, headers);
      assert.equal(res.status, 200, await res.text());
    };
    // From a known start, whatever an earlier test left: everything off is not Equipped.
    await put({ enabled: false });
    assert.deepEqual(heard, [], "the master switch off");
    await put({ enabled: true, skills: { [skill]: true } });
    assert.deepEqual(heard.splice(0), [EQUIPPED], "the master switch on, with the skill on");
    await put({ skills: { [skill]: false } });
    await put({ skills: { [skill]: false } });
    await put({ skills: { [skill]: true } }, FOREMAN);
    await put({ skills: { [skill]: false } });
    await put({ enabled: false });
    assert.deepEqual(heard, [], "a skill switched off, a patch that changed nothing, Foreman's switch, the master switch off");
    await put({ enabled: true, skills: { [skill]: true } });
  });
  assert.deepEqual(signals, [EQUIPPED]);
});

// ---- Standing orders, autopilot path ----

test("Foreman's autopilot dispatch leaves a marker, and that task's merge unlocks Standing orders", async (t) => {
  const { tracker } = harness(t);
  const store = new Map([
    ["auto", mkTask({ id: "auto", status: "backlog" })],
    ["parked", mkTask({ id: "parked", status: "backlog", enabled: false })],
    ["manual", mkTask({ id: "manual", status: "backlog" })],
  ]);
  const tasks = {
    get: (id: string) => store.get(id),
    dispatch: async (id: string) => ({ ok: true, task: store.get(id) }),
  };
  const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: tasks as never, queues: {} as never });
  const FOREMAN = { "x-mission-operation-id": "b".repeat(32), "x-mission-operation-surface": "automation", "x-mission-operation-actor": "foreman" };
  const dispatch = (id: string, headers: Record<string, string>) => app.request(`/api/tasks/${id}/dispatch`, {
    method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", ...headers }, body: "{}",
  });
  assert.equal((await dispatch("auto", FOREMAN)).status, 200);
  assert.equal((await dispatch("parked", FOREMAN)).status, 200);
  assert.equal((await dispatch("manual", {})).status, 200);
  assert.ok(meta("autopilot-dispatch:auto"), "the autopilot's dispatch is remembered");
  assert.equal(meta("autopilot-dispatch:parked"), undefined, "a task that did not opt into the autopilot");
  assert.equal(meta("autopilot-dispatch:manual"), undefined, "the operator's own dispatch");

  insert("tasks", { id: "manual", title: "m", intent: "m", kind: "ship", agent: "claude", status: "running", repo_root: "/repo", created_at: 1, updated_at: 1 });
  insert("task_work_episode_bindings", { task_id: "manual", episode_id: "em", session_id: "sm", agent_session_id: "sm", pr_url: "https://github.com/acme/app/pull/2", merged_at: null, bound_at: 1, updated_at: 1 });
  markWorkEpisodeMerged("sm", "em", "https://github.com/acme/app/pull/2", 6_000);
  tracker.flush();
  assert.equal(unlocked().has("standing-orders"), false, "the operator's dispatch merging is not Standing orders");

  insert("tasks", { id: "auto", title: "a", intent: "a", kind: "ship", agent: "claude", status: "running", repo_root: "/repo", created_at: 1, updated_at: 1 });
  insert("task_work_episode_bindings", { task_id: "auto", episode_id: "ea", session_id: "sa", agent_session_id: "sa", pr_url: "https://github.com/acme/app/pull/3", merged_at: null, bound_at: 1, updated_at: 1 });
  markWorkEpisodeMerged("sa", "ea", "https://github.com/acme/app/pull/3", 7_000);
  tracker.flush();
  assert.equal(unlocked().has("standing-orders"), true);
  assert.equal(new Set(((await (await app.request("/api/achievements", { headers: { host: "127.0.0.1" } })).json()) as AchievementsView)
    .unlocks.map((u) => u.key)).has("standing-orders"), true);
  assert.equal(JSON.stringify(await (await app.request("/api/achievements", { headers: { host: "127.0.0.1" } })).json()).includes("autopilot-dispatch"), false,
    "the marker never appears in the view");
});

// ---- Lesson learned ----

function proposal(over: Partial<ReviewItem>): ReviewItem {
  return {
    id: "proposal", sessionId: "retro-session", kind: "plan-decisions", title: "Retro", body: "", status: "answered",
    createdAt: Date.now() + 60_000, resolvedAt: Date.now() + 61_000, resolvedBy: "human",
    decisions: [{ id: "m1", title: "Memory one", options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }], allowOther: true }],
    selections: [{ decisionId: "m1", selected: ["add"], other: null }],
    ...over,
  } as ReviewItem;
}

test("Lesson learned: the operator approving a memory in a retro's proposal review, never a skip, Foreman, or another review", (t) => {
  const { tracker, fire } = harness(t);
  const answer = (review: ReviewItem) => { fire({ type: "review_upsert", review } as ServerEvent); tracker.flush(); };
  answer(proposal({}));
  assert.equal(unlocked().has("lesson-learned"), false, "no retro was asked for in that session");
  noteAchievementSignal({ type: "retro-started", sessionId: "retro-session", taskId: null });
  answer(proposal({ selections: [{ decisionId: "m1", selected: ["skip"], other: null }] }));
  answer(proposal({ resolvedBy: "foreman" }));
  answer(proposal({ createdAt: 1 }));
  assert.equal(unlocked().has("lesson-learned"), false, "a decline, Foreman's answer, and a review older than the retro");
  answer(proposal({}));
  assert.equal(unlocked().has("lesson-learned"), true);
  assert.equal(approvesARetroMemory({ decisions: [], selections: [{ decisionId: "x", selected: ["add"], other: null }] }), false,
    "a form that offers no memory to commit is not a retro's");
});

test("Lesson learned through a retro filed as a task: the task's session raises the review", (t) => {
  const { tracker, fire } = harness(t);
  noteAchievementSignal({ type: "retro-started", sessionId: null, taskId: "retro-task" });
  insert("tasks", { id: "retro-task", title: "Retro", intent: "r", kind: "ship", agent: "claude", status: "running", repo_root: "/repo", session_id: "retro-task-session", created_at: 1, updated_at: 1 });
  fire({ type: "review_upsert", review: proposal({ sessionId: "retro-task-session" }) } as ServerEvent);
  tracker.flush();
  assert.equal(unlocked().has("lesson-learned"), true);
});

// ---- CI and Inspector craft ----

const PR = (n: number) => `https://github.com/acme/app/pull/${n}`;
const observed = (n: number, over: Partial<Extract<SignalOf, { type: "pr-observed" }>> = {}): SignalOf =>
  ({ type: "pr-observed", url: PR(n), createdAt: Date.now() + 60_000, headSha: "head-1", checks: "pending", merged: false, ...over });

test("Green first time: CI passing on the first head seen; never once the head moved first", (t) => {
  const { tracker } = harness(t);
  noteAchievementSignal(observed(1));
  noteAchievementSignal(observed(1, { headSha: "head-2", checks: "passing" }));
  tracker.flush();
  assert.equal(unlocked().has("green-first-time"), false, "the first head never settled; a later one passing is not first time");
  noteAchievementSignal(observed(2));
  noteAchievementSignal(observed(2, { checks: "passing" }));
  tracker.flush();
  assert.equal(unlocked().has("green-first-time"), true);
});

test("Back to green: CI failed, then passed and merged; failing then passing alone is not enough", (t) => {
  const { tracker } = harness(t);
  noteAchievementSignal(observed(3, { checks: "failing" }));
  noteAchievementSignal(observed(3, { headSha: "head-2", checks: "passing" }));
  tracker.flush();
  assert.equal(unlocked().has("back-to-green"), false, "not merged yet");
  assert.equal(unlocked().has("green-first-time"), false, "its first head failed");
  noteAchievementSignal({ type: "pr-merged", url: PR(3) });
  tracker.flush();
  assert.equal(unlocked().has("back-to-green"), true);
});

test("Back to green needs CI to have recovered: a merge over failing or still-running checks is not one, and CI after the merge changes nothing", (t) => {
  const { tracker } = harness(t);
  // Failed, and merged red (an admin merge, or no required checks).
  noteAchievementSignal(observed(30, { checks: "failing" }));
  noteAchievementSignal({ type: "pr-merged", url: PR(30) });
  // Failed, recovered, then a new head merged while its checks were still running.
  noteAchievementSignal(observed(31, { checks: "failing" }));
  noteAchievementSignal(observed(31, { headSha: "head-2", checks: "passing" }));
  noteAchievementSignal(observed(31, { headSha: "head-3", checks: "pending" }));
  noteAchievementSignal(observed(31, { headSha: "head-3", checks: "pending", merged: true }));
  // Checks that finish after the merge do not rewrite what it merged with.
  noteAchievementSignal(observed(30, { checks: "passing", merged: true }));
  noteAchievementSignal(observed(31, { headSha: "head-3", checks: "passing", merged: true }));
  tracker.flush();
  assert.equal(unlocked().has("back-to-green"), false);
  assert.equal(readPrObservation(PR(30))?.latestCi, "failed");
  assert.equal(readPrObservation(PR(31))?.latestCi, "pending");
  // A poll that reports no checks at all keeps the last reading: still a recovery.
  noteAchievementSignal(observed(32, { checks: "failing" }));
  noteAchievementSignal(observed(32, { headSha: "head-2", checks: "passing" }));
  noteAchievementSignal(observed(32, { headSha: "head-2", checks: null }));
  noteAchievementSignal({ type: "pr-merged", url: PR(32) });
  tracker.flush();
  assert.equal(unlocked().has("back-to-green"), true);
});

test("a pull request created before achievements were on never counts, however late it is first seen", (t) => {
  const { tracker } = harness(t);
  const before = Number(meta("first_enabled_at")) - 1;
  noteAchievementSignal(observed(4, { createdAt: before, checks: "passing" }));
  noteAchievementSignal({ type: "inspector-review", url: PR(4), round: 1, findings: 0, ledgerComments: 0 });
  tracker.flush();
  assert.deepEqual([...unlocked()], []);
  assert.equal(prCraftUnlocks({ prKey: "k", prUrl: PR(4), prCreatedAt: null, firstHeadSha: "h", firstHeadCi: "passed",
    ciEverFailed: false, latestCi: "passed", inspectorFirstOutcome: "clean", inspectorComments: 0, merged: false }, 1).length, 0,
  "nothing counts until the creation time is known");
});

test("Clean bill and Not a nit: a clean first review earns both; findings earn neither; a review seen first still counts once the poller dates the pull request", (t) => {
  const { tracker } = harness(t);
  noteAchievementSignal({ type: "inspector-review", url: PR(5), round: 1, findings: 2, ledgerComments: 2 });
  noteAchievementSignal(observed(5));
  noteAchievementSignal({ type: "inspector-review", url: PR(5), round: 2, findings: 0, ledgerComments: 2 });
  tracker.flush();
  assert.equal(unlocked().has("clean-bill"), false, "its first review raised findings");
  assert.equal(unlocked().has("not-a-nit"), false, "it carries Inspector comments");

  noteAchievementSignal({ type: "inspector-review", url: PR(6), round: 1, findings: 0, ledgerComments: 0 });
  tracker.flush();
  assert.equal(unlocked().has("clean-bill"), false, "undated: the poller has not read it yet");
  noteAchievementSignal(observed(6));
  tracker.flush();
  assert.equal(unlocked().has("clean-bill"), true);
  assert.equal(unlocked().has("not-a-nit"), true);
});

test("the creation boundary: a pull request created at the moment achievements turned on counts, one a millisecond earlier does not", () => {
  const clean = { prKey: "k", prUrl: PR(8), firstHeadSha: "h", firstHeadCi: "passed" as const, ciEverFailed: false,
    latestCi: "passed" as const, inspectorFirstOutcome: "clean" as const, inspectorComments: 0, merged: false };
  assert.deepEqual(prCraftUnlocks({ ...clean, prCreatedAt: 1_000 }, 1_000), ["green-first-time", "clean-bill", "not-a-nit"]);
  assert.deepEqual(prCraftUnlocks({ ...clean, prCreatedAt: 999 }, 1_000), []);
  assert.deepEqual(prCraftUnlocks({ ...clean, prCreatedAt: 1_000 }, null), [], "achievements never turned on");
  assert.deepEqual(prCraftUnlocks(null, 1_000), []);
  // Not a nit: no Inspector comments at all, not merely few.
  assert.deepEqual(prCraftUnlocks({ ...clean, prCreatedAt: 1_000, inspectorComments: 1 }, 1_000), ["green-first-time", "clean-bill"]);
});

test("a review first seen at a later round is not a first review", () => {
  assert.deepEqual(prCraftUnlocks({ prKey: "k", prUrl: PR(7), prCreatedAt: 10, firstHeadSha: "h", firstHeadCi: null,
    ciEverFailed: false, latestCi: null, inspectorFirstOutcome: "late", inspectorComments: 1, merged: false }, 1), []);
});
