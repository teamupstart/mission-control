import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import type { AchievementBatchView, AchievementsView } from "../src/shared/achievements.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// The achievements tracker against a real state database: backfill from each outcome table, live
// unlocks from a merge stamp, the off switch, permanence, the exclusions and the flag gate.

const home = tempDir("mission-achievements-tracker-");
process.env.HARNESS_HOME = home;

const { closeDb, openDb, markWorkEpisodeMerged, deleteTask } = await import("../src/server/db.ts");
const { streamRegistryEvents, sseHandler } = await import("../src/server/sse.ts");
const { Hono } = await import("hono");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { startAchievementTracker } = await import("../src/server/achievements/tracker.ts");
const { ACHIEVEMENT_SOURCES } = await import("../src/server/achievements/sources/index.ts");
// This file tests the tracker through the outcome source alone; each later source list has its own
// test file (`achievements-record-sources.test.ts`), and `harness` uses all of them only on request.
const { OUTCOME_SOURCES } = await import("../src/server/achievements/sources/outcomes.ts");
/** The outcome sources' ids, sorted as `backfilled_sources` stores them: `outcomes` and the Spoken messages ladder. */
const OUTCOME_SOURCE_IDS = OUTCOME_SOURCES.map((source) => source.id).sort();
const { ACHIEVEMENTS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
type Tracker = ReturnType<typeof startAchievementTracker>;
type AchievementSource = (typeof ACHIEVEMENT_SOURCES)[number];

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const FIXTURE_TABLES = [
  "achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta",
  "tasks", "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs",
  "work_episode_sibling_prs", "session_work_episodes", "reviews", "managed_plan_reviews", "archive_capture_jobs",
  "resident_runs", "ensemble_attempts", "ensemble_members", "ensemble_runs", "operator_request_deliveries",
];

const trackers: Tracker[] = [];
afterEach(() => {
  for (const tracker of trackers.splice(0)) tracker.stop();
  for (const table of FIXTURE_TABLES) openDb().exec(`DELETE FROM ${table}`);
  setUiConfig({ achievementsEnabled: true });
});

/** Insert a row, filling every other NOT NULL column without a default with a placeholder. */
function insert(table: string, values: Record<string, string | number | null>): void {
  const columns = openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string; notnull: number; dflt_value: unknown; pk: number; type: string;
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

let serial = 0;
function task(kind: string, status: string, options: { labels?: string[]; sessionId?: string } = {}): string {
  const id = `task-${++serial}`;
  insert("tasks", {
    id, title: id, intent: id, kind, agent: "claude", status, repo_root: "/repo",
    labels: options.labels ? JSON.stringify(options.labels) : null, session_id: options.sessionId ?? null,
    created_at: 1_000, updated_at: 1_000,
  });
  return id;
}

/** A task whose primary pull request merged, stamped on its work-episode binding. */
function mergedBinding(taskId: string, prUrl: string, mergedAt: number | null = 2_000): { sessionId: string; episodeId: string } {
  const sessionId = `session-${taskId}`;
  const episodeId = `episode-${taskId}`;
  insert("task_work_episode_bindings", {
    task_id: taskId, episode_id: episodeId, session_id: sessionId, agent_session_id: sessionId,
    pr_url: prUrl, merged_at: mergedAt, bound_at: 1_000, updated_at: 1_000,
  });
  return { sessionId, episodeId };
}

function review(values: Record<string, string | number | null>): void {
  insert("reviews", { title: "t", body: "b", created_at: 1_000, resolved_at: 1_500, ...values });
}

const APPROVE = JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["approve"], other: null }]);

/** A full history: one of each outcome, with a tour's own work beside it. */
function seedHistory(): void {
  const ship = task("ship", "done");
  mergedBinding(ship, "https://github.com/acme/app/pull/1");
  const fix = task("bugfix", "done");
  insert("work_episode_prs", {
    episode_id: "episode-fix", repo_root: "/repo-two", session_id: "s-fix", task_id: fix,
    pr_url: "https://github.com/acme/lib/pull/7", pr_state: "merged", merged_at: 2_000, updated_at: 2_000,
  });
  const doc = task("document", "running");
  insert("work_episode_sibling_prs", {
    episode_id: "episode-doc", pr_url: "https://github.com/acme/docs/pull/3", session_id: "s-doc", task_id: doc,
    pr_state: "merged", merged_at: 2_000, recorded_at: 1_000, updated_at: 2_000,
  });
  // The same pull request recorded twice is one pull request shipped.
  insert("historical_task_work_episode_bindings", {
    task_id: ship, episode_id: "episode-old", session_id: "s-old", agent_session_id: "s-old",
    pr_url: "https://github.com/ACME/app/pull/1", merged_at: 2_000, bound_at: 900, updated_at: 2_000,
  });
  const plan = task("plan", "done");
  insert("managed_plan_reviews", { review_id: "plan-approval", plan_id: "plan-1", revision: 1, session_id: "s-plan", task_id: plan, manifest_hash: "h" });
  review({ id: "plan-approval", session_id: "s-plan", kind: "plan-decisions", status: "answered", resolved_by: "human", selections: APPROVE });
  // Approved by Foreman: an approval the publication gate refuses, so it counts for nothing.
  insert("managed_plan_reviews", { review_id: "plan-foreman", plan_id: "plan-2", revision: 1, session_id: "s-plan", task_id: plan, manifest_hash: "h" });
  review({ id: "plan-foreman", session_id: "s-plan", kind: "plan-decisions", status: "answered", resolved_by: "foreman", selections: APPROVE });
  const scout = task("scout", "done");
  insert("archive_capture_jobs", { operation_key: "op-1", task_id: scout, kind: "scout", status: "published" });
  task("chat", "done");
  task("pipeline", "done");
  insert("resident_runs", { id: "run-1", profile_id: "p", profile_revision: 1, task_id: "resident-task", launch_request_id: "l", launch_input: "{}", launch_state: "launched", persona_snapshot: "{}", created_at: 1_000 });
  review({ id: "q-1", session_id: "s-q", kind: "input", status: "answered", resolved_by: "human" });
  review({ id: "q-2", session_id: "s-q", kind: "input", status: "answered", resolved_by: "foreman" });
  review({ id: "q-3", session_id: "s-q", kind: "input", status: "pending" });
  insert("ensemble_runs", { id: "ens-1", source_key: "k-1", status: "completed", created_at: 1_000, updated_at: 2_000 });
  insert("ensemble_runs", { id: "ens-2", source_key: "k-2", status: "failed", created_at: 1_000, updated_at: 2_000 });
  // Twelve messages spoken to agents, and two typed: Spoken messages reaches its first tier.
  for (let i = 0; i < 12; i++) delivery("voice", "s-voice");
  delivery("typed", "s-voice");
  delivery("typed", "s-voice");

  // A tour's own work: its merged pull request, its finished chat and the question it asked.
  const tourShip = task("ship", "done", { labels: ["tour-demo"], sessionId: "s-tour" });
  mergedBinding(tourShip, "https://github.com/acme/tour/pull/9");
  task("chat", "done", { labels: ["tour-demo", "tour-preview"] });
  review({ id: "q-tour", session_id: "s-tour", kind: "input", status: "answered", resolved_by: "human" });
  // Two completed ensembles a tour ran: one whose member's task is the tour's, one whose attempt
  // ran in the tour's session. Neither counts toward Ensembles run.
  const tourMember = task("ship", "done", { labels: ["tour-demo"] });
  insert("ensemble_runs", { id: "ens-tour-member", source_key: "k-3", status: "completed", created_at: 1_000, updated_at: 2_000 });
  insert("ensemble_members", { id: "m-tour", run_id: "ens-tour-member", role_key: "a", role_label: "A", ordinal: 0, wave: 0, task_id: tourMember, status: "done", created_at: 1_000, updated_at: 1_000 });
  insert("ensemble_runs", { id: "ens-tour-attempt", source_key: "k-4", status: "completed", created_at: 1_000, updated_at: 2_000 });
  insert("ensemble_members", { id: "m-attempt", run_id: "ens-tour-attempt", role_key: "a", role_label: "A", ordinal: 0, wave: 0, task_id: "", status: "done", created_at: 1_000, updated_at: 1_000 });
  insert("ensemble_attempts", { id: "a-tour", run_id: "ens-tour-attempt", member_id: "m-attempt", attempt: 1, session_id: "s-tour", status: "done", created_at: 1_000, updated_at: 1_000 });
  // Messages spoken to a tour's session never count.
  for (let i = 0; i < 5; i++) delivery("voice", "s-tour");
}

function delivery(channel: "voice" | "typed", sessionId: string): void {
  insert("operator_request_deliveries", { request_id: `request-${++serial}`, session_id: sessionId, channel, delivered_at: 1_000 });
}

const HISTORY_KEYS = [
  "first-ship", "first-fix", "first-plan", "first-scout", "first-chat", "first-document", "first-resident", "first-pipeline",
  "prs-shipped:1", "tasks-completed:1", "plans-approved:1", "questions-answered:1", "ensembles-run:1",
  "repositories-shipped:1", "repositories-shipped:3", "spoken-messages:10",
];

function harness(t: TestContext, options: { flag?: boolean; env?: NodeJS.ProcessEnv; sources?: typeof ACHIEVEMENT_SOURCES } = {}) {
  const setFlag = overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, options.flag ?? true);
  const registry = new Registry();
  const events: Array<{ view: AchievementsView; batch: AchievementBatchView | null }> = [];
  registry.subscribe((event: ServerEvent) => {
    if (event.type === "achievements") events.push({ view: event.view, batch: event.batch });
  });
  let clock = 10_000;
  const start = () => {
    const tracker = startAchievementTracker({
      registry, debounceMs: 0, now: () => ++clock, env: options.env ?? {}, sources: options.sources ?? OUTCOME_SOURCES,
    });
    trackers.push(tracker);
    return tracker;
  };
  return { registry, events, setFlag, start };
}

const batches = () => openDb().prepare("SELECT id, kind, status, level_before, level_reached, merged_into FROM achievement_batches ORDER BY created_at, rowid").all() as Array<{
  id: string; kind: string; status: string; level_before: number; level_reached: number | null; merged_into: string | null;
}>;
const unlocks = () => (openDb().prepare("SELECT key, source, batch_id FROM achievement_unlocks").all() as Array<{ key: string; source: string; batch_id: string }>);
const meta = (key: string) => (openDb().prepare("SELECT value FROM achievement_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
const sorted = (keys: Iterable<string>) => [...keys].sort();

test("an empty history backfills quietly: no batch, but the source is marked and the day is stamped", (t) => {
  const { events, start } = harness(t);
  const tracker = start();
  assert.equal(tracker.active, true);
  tracker.flush();
  assert.deepEqual(batches(), []);
  assert.deepEqual(JSON.parse(meta("backfilled_sources")!), OUTCOME_SOURCE_IDS);
  assert.ok(Number(meta("first_enabled_at")) > 0);
  assert.deepEqual(events.map((event) => event.batch), [], "nothing changed, so nothing is announced");
});

test("backfill unlocks every outcome from seeded records in one backfill batch, excluding a tour's own work", (t) => {
  seedHistory();
  const { events, start } = harness(t);
  start().flush();
  const [batch, ...rest] = batches();
  assert.equal(rest.length, 0, "one pass, one batch");
  assert.equal(batch!.kind, "backfill");
  assert.equal(batch!.status, "pending");
  assert.equal(batch!.level_before, 0);
  assert.equal(batch!.level_reached, 1, "First ship reaches Solo");
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), sorted(HISTORY_KEYS));
  assert.ok(unlocks().every((row) => row.source === "backfill" && row.batch_id === batch!.id));
  const view = events.at(-1)!.view;
  assert.deepEqual(view.ladders, {
    "prs-shipped": 3, "tasks-completed": 6, "plans-approved": 1, "questions-answered": 2, "ensembles-run": 1, "repositories-shipped": 3,
    "spoken-messages": 12,
  });
  assert.equal(view.level, 1);
  assert.deepEqual(view.batches.map((entry) => [entry.kind, entry.levelReached, sorted(entry.keys)]), [["backfill", 1, sorted(HISTORY_KEYS)]]);
  assert.equal(events.at(-1)!.batch?.id, batch!.id);
});

test("a restart re-runs nothing, keeps undelivered batches whole, and a newly registered source backfills on its own", (t) => {
  seedHistory();
  const { events, start } = harness(t);
  const first = start();
  first.flush();
  first.stop();
  const before = batches();
  const keysBefore = unlocks().length;

  const restarted = start();
  restarted.flush();
  assert.deepEqual(batches(), before, "a second backfill of the same sources writes nothing");
  assert.equal(unlocks().length, keysBefore);
  restarted.stop();

  const extra = {
    id: "fixture-later-source",
    keys: ["tour-guide"],
    backfill: () => ({ keys: ["tour-guide", "first-ship"] }),
  };
  const withExtra = harness(t, { sources: [...OUTCOME_SOURCES, extra] });
  withExtra.start().flush();
  const after = batches();
  assert.equal(after.length, 2);
  assert.equal(after[1]!.kind, "backfill");
  assert.deepEqual(unlocks().filter((row) => row.batch_id === after[1]!.id).map((row) => row.key), ["tour-guide"],
    "only what was not already unlocked");
  assert.deepEqual(JSON.parse(meta("backfilled_sources")!), ["fixture-later-source", ...OUTCOME_SOURCE_IDS]);
  assert.equal(events.length, 1, "the first start announced its backfill; the restart announced nothing");
  const latest = withExtra.events.at(-1)!.view;
  assert.deepEqual(latest.batches.map((entry) => entry.kind), ["backfill", "backfill"], "both undelivered, oldest first");
  assert.equal(latest.batches[0]!.levelReached, 1, "the first batch keeps its level after a restart");
});

test("a live merge unlocks First ship, PRs shipped 1 and Repositories shipped 1 in one batch that reaches level 1", (t) => {
  const { events, start } = harness(t);
  const tracker = start();
  tracker.flush();
  const ship = task("ship", "running");
  const { sessionId, episodeId } = mergedBinding(ship, "https://github.com/acme/app/pull/42", null);
  assert.equal(markWorkEpisodeMerged(sessionId, episodeId, "https://github.com/acme/app/pull/42", 5_000), true);
  tracker.flush();
  const [batch] = batches();
  assert.equal(batch!.kind, "live");
  assert.equal(batch!.level_reached, 1);
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-ship", "prs-shipped:1", "repositories-shipped:1"]);
  assert.ok(unlocks().every((row) => row.source === "live"));
  const announced = events.at(-1)!;
  assert.deepEqual(announced.batch && { kind: announced.batch.kind, levelReached: announced.batch.levelReached, keys: announced.batch.keys },
    { kind: "live", levelReached: 1, keys: ["first-ship", "prs-shipped:1", "repositories-shipped:1"] });
});

test("live registry events re-read the records: a task reaching done counts, a running one does not trigger", (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const listeners = new Set<(event: ServerEvent) => void>();
  const announced: Array<AchievementBatchView | null> = [];
  const sink = {
    subscribe(listener: (event: ServerEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    emitAchievements(_view: AchievementsView, batch: AchievementBatchView | null) { announced.push(batch); },
  };
  const fire = (event: ServerEvent) => { for (const listener of listeners) listener(event); };
  const tracker = startAchievementTracker({ registry: sink, debounceMs: 60_000, env: {} });
  trackers.push(tracker);
  tracker.flush();
  const id = task("chat", "done");
  fire({ type: "task_upsert", task: { id, status: "running" } } as unknown as ServerEvent);
  tracker.flush();
  assert.deepEqual(unlocks(), [], "an event that cannot have changed an outcome reads nothing");
  fire({ type: "task_upsert", task: { id, status: "done" } } as unknown as ServerEvent);
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-chat", "tasks-completed:1"]);
  assert.deepEqual(announced.map((batch) => batch?.kind), ["live"]);
});

test("a tour's own work is ignored, and a demo daemon tracks nothing at all", (t) => {
  const tourShip = task("ship", "done", { labels: ["tour-demo"] });
  mergedBinding(tourShip, "https://github.com/acme/tour/pull/1");
  const { start } = harness(t);
  start().flush();
  assert.deepEqual(unlocks(), []);
  trackers.splice(0).forEach((tracker) => tracker.stop());
  openDb().exec("DELETE FROM achievement_meta");

  seedHistory();
  const demo = harness(t, { env: { MISSION_DEMO_SCENARIO_DIR: "/demo/scenario" } }).start();
  assert.equal(demo.active, false);
  demo.unlock(["tour-guide"], { source: "live" });
  demo.flush();
  assert.deepEqual(unlocks(), []);
  assert.deepEqual(batches(), []);
  assert.equal(meta("first_enabled_at"), undefined, "not even the enable day is written");
});

test("the off switch holds batches quiet, including a backfill, then folds them into one back-on batch", (t) => {
  setUiConfig({ achievementsEnabled: false });
  task("chat", "done");
  const { events, start } = harness(t);
  const tracker = start();
  tracker.flush();
  const ship = task("ship", "running");
  const { sessionId, episodeId } = mergedBinding(ship, "https://github.com/acme/new/pull/5", null);
  markWorkEpisodeMerged(sessionId, episodeId, "https://github.com/acme/new/pull/5", 6_000);
  tracker.flush();
  const quiet = batches();
  assert.deepEqual(quiet.map((batch) => [batch.kind, batch.status]), [["backfill", "quiet"], ["live", "quiet"]]);
  assert.equal(events.at(-1)!.view.enabled, false);
  assert.deepEqual(events.at(-1)!.view.batches, [], "a quiet batch is not undelivered");

  setUiConfig({ achievementsEnabled: true });
  const all = batches();
  const backOn = all.find((batch) => batch.kind === "back-on")!;
  assert.equal(backOn.status, "pending");
  assert.equal(backOn.level_before, 0, "the earliest quiet batch's level");
  assert.equal(backOn.level_reached, 1);
  assert.deepEqual(all.filter((batch) => batch.kind !== "back-on").map((batch) => [batch.status, batch.merged_into]),
    [["merged", backOn.id], ["merged", backOn.id]]);
  const announced = events.at(-1)!;
  assert.equal(announced.view.enabled, true);
  assert.equal(announced.batch?.kind, "back-on");
  assert.deepEqual(sorted(announced.batch!.keys), sorted(unlocks().map((row) => row.key)), "the merged batches' keys");
  assert.deepEqual(announced.view.batches.map((batch) => batch.kind), ["back-on"]);

  // With no quiet batch left, turning it on again makes none.
  setUiConfig({ achievementsEnabled: false });
  setUiConfig({ achievementsEnabled: true });
  assert.equal(batches().filter((batch) => batch.kind === "back-on").length, 1);
});

test("a deleted task leaves its unlocks and its ladder value in place", (t) => {
  seedHistory();
  const { events, start } = harness(t);
  const tracker = start();
  tracker.flush();
  const before = sorted(unlocks().map((row) => row.key));
  openDb().exec("DELETE FROM tasks");
  openDb().exec("DELETE FROM task_work_episode_bindings");
  const extra = task("ship", "running");
  const { sessionId, episodeId } = mergedBinding(extra, "https://github.com/acme/app/pull/77", null);
  markWorkEpisodeMerged(sessionId, episodeId, "https://github.com/acme/app/pull/77", 7_000);
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), before, "nothing is revoked, and nothing new unlocked");
  assert.equal(events.at(-1)!.view.ladders["prs-shipped"], 3, "a ladder never moves backwards");
});

test("with the flag off nothing is tracked and the route answers 404; on, it answers the view, never to an agent", async (t) => {
  seedHistory();
  const { registry, setFlag, start } = harness(t, { flag: false });
  const tracker = start();
  assert.equal(tracker.active, false);
  assert.deepEqual(batches(), []);
  assert.equal(meta("first_enabled_at"), undefined);
  const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
  const get = (headers: Record<string, string> = {}) => app.request("/api/achievements", { headers: { host: "127.0.0.1", ...headers } });
  assert.equal((await get()).status, 404);

  setFlag(true);
  assert.equal(tracker.active, true, "the tracker follows the flag");
  tracker.flush();
  const response = await get();
  assert.equal(response.status, 200);
  const view = await response.json() as AchievementsView;
  assert.equal(view.enabled, true);
  assert.equal(view.level, 1);
  assert.deepEqual(sorted(view.unlocks.map((unlock) => unlock.key)), sorted(HISTORY_KEYS));
  assert.equal((await get({ "x-harness-token": "agent" })).status, 404, "agents see nothing about achievements");

  setFlag(false);
  assert.equal(tracker.active, false);
  const before = unlocks().length;
  const ship = task("ship", "running");
  const { sessionId, episodeId } = mergedBinding(ship, "https://github.com/acme/off/pull/1", null);
  markWorkEpisodeMerged(sessionId, episodeId, "https://github.com/acme/off/pull/1", 8_000);
  tracker.flush();
  assert.equal(unlocks().length, before, "nothing is written while the flag is off");
  assert.equal((await get()).status, 404);
});

test("a source that fails is isolated: the others commit, it stays unmarked, and the next start backfills it", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  task("chat", "done");
  let broken = true;
  let liveReads = 0;
  const flaky: AchievementSource = {
    id: "fixture-flaky-source",
    keys: ["tour-guide"],
    backfill: () => {
      if (broken) throw new Error("records unreadable");
      return { keys: ["tour-guide"] };
    },
    live(context) {
      context.watch(() => { liveReads += 1; throw new Error("live read failed"); }, () => true);
    },
  };
  const sources = [...OUTCOME_SOURCES, flaky];
  const first = harness(t, { sources });
  const tracker = first.start();
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-chat", "tasks-completed:1"], "the outcomes backfill still commits");
  assert.deepEqual(JSON.parse(meta("backfilled_sources")!), OUTCOME_SOURCE_IDS, "the failing source is not marked done");
  assert.equal(batches().length, 1);

  // Its live read throws on every pass; the outcome source's read in the same pass still commits.
  const ship = task("ship", "running");
  const { sessionId, episodeId } = mergedBinding(ship, "https://github.com/acme/app/pull/5", null);
  assert.equal(markWorkEpisodeMerged(sessionId, episodeId, "https://github.com/acme/app/pull/5", 5_000), true);
  tracker.flush();
  assert.ok(liveReads > 0, "the failing live read ran");
  assert.ok(unlocks().some((row) => row.key === "first-ship" && row.source === "live"));
  const messages = warn.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(messages.some((message) => message.includes("fixture-flaky-source could not backfill")));
  assert.ok(messages.some((message) => message.includes("fixture-flaky-source could not read its records")));
  tracker.stop();

  broken = false;
  harness(t, { sources }).start().flush();
  const guide = unlocks().find((row) => row.key === "tour-guide");
  assert.equal(guide?.source, "backfill");
  const retried = batches().find((batch) => batch.id === guide!.batch_id)!;
  assert.equal(retried.kind, "backfill");
  assert.deepEqual(unlocks().filter((row) => row.batch_id === retried.id).map((row) => row.key), ["tour-guide"]);
  assert.deepEqual(JSON.parse(meta("backfilled_sources")!), ["fixture-flaky-source", ...OUTCOME_SOURCE_IDS]);
});

test("near-miss records unlock nothing: unmerged pull requests, unpublished scouts, unlaunched residents, non-approvals", (t) => {
  // A merge not yet stamped.
  mergedBinding(task("ship", "running"), "https://github.com/acme/app/pull/11", null);
  insert("work_episode_prs", {
    episode_id: "episode-open", repo_root: "/repo-two", session_id: "s-open", task_id: task("bugfix", "running"),
    pr_url: "https://github.com/acme/lib/pull/12", pr_state: "open", merged_at: null, updated_at: 2_000,
  });
  // A finished scout whose archive capture never published.
  const scout = task("scout", "done");
  insert("archive_capture_jobs", { operation_key: "op-near", task_id: scout, kind: "scout", status: "submitted" });
  // Resident runs that never launched.
  for (const state of ["pending", "failed"]) {
    insert("resident_runs", { id: `run-${state}`, profile_id: "p", profile_revision: 1, task_id: "resident-task", launch_request_id: state, launch_input: "{}", launch_state: state, persona_snapshot: "{}", created_at: 1_000 });
  }
  // Managed plan answers by the operator that are not exactly the single Approve option.
  const plan = task("plan", "running", { sessionId: "s-near-plan" });
  const answers: Record<string, string> = {
    revise: JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["revise"], other: null }]),
    both: JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["approve", "revise"], other: null }]),
    other: JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["approve"], other: "but change step 2" }]),
    elsewhere: JSON.stringify([{ decisionId: "some-other-decision", selected: ["approve"], other: null }]),
    malformed: "{not json",
  };
  for (const [name, selections] of Object.entries(answers)) {
    insert("managed_plan_reviews", { review_id: `near-${name}`, plan_id: `plan-${name}`, revision: 1, session_id: "s-near-plan", task_id: plan, manifest_hash: "h" });
    review({ id: `near-${name}`, session_id: "s-near-plan", kind: "plan-decisions", status: "answered", resolved_by: "human", selections });
  }
  // Legacy plan reviews on the plan task's session that were not approved.
  review({ id: "legacy-rejected", session_id: "s-near-plan", kind: "plan", status: "rejected", resolved_by: "human" });
  review({ id: "legacy-pending", session_id: "s-near-plan", kind: "plan", status: "pending" });

  harness(t).start().flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["tasks-completed:1"], "only the finished scout task counts, as a task");
  assert.deepEqual(openDb().prepare("SELECT key, value FROM achievement_progress").all().map((row) => ({ ...row })), [
    { key: "tasks-completed", value: 1 },
  ]);
});

test("a legacy approved plan review counts First plan for a plan task, and Plans approved only for the operator acting by hand", (t) => {
  task("plan", "running", { sessionId: "s-legacy-plan" });
  // Approved by Foreman on the plan task: First plan (any approval), but not a plan the operator approved.
  review({ id: "legacy-foreman", session_id: "s-legacy-plan", kind: "plan", status: "approved", resolved_by: "foreman" });
  const { start } = harness(t);
  const tracker = start();
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-plan"]);
  tracker.stop();

  // Approved by the operator in a session with no plan task: Plans approved, not First plan again.
  review({ id: "legacy-human", session_id: "s-no-task", kind: "plan", status: "approved", resolved_by: "human" });
  // A tour's own approval counts for nothing.
  task("plan", "running", { labels: ["tour-demo"], sessionId: "s-tour-plan" });
  review({ id: "legacy-tour", session_id: "s-tour-plan", kind: "plan", status: "approved", resolved_by: "human" });
  harness(t).start().flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-plan", "plans-approved:1"]);
  assert.equal((openDb().prepare("SELECT value FROM achievement_progress WHERE key = 'plans-approved'").get() as { value: number }).value, 1);
});

test("a standing approval earns First plan but never a Plans approved tier; the operator's own approvals do", (t) => {
  const plan = task("plan", "running");
  const answer = (id: string, resolvedBy: string) => {
    insert("managed_plan_reviews", { review_id: id, plan_id: `plan-${id}`, revision: 1, session_id: "s-standing", task_id: plan, manifest_hash: "h" });
    review({ id, session_id: "s-standing", kind: "plan-decisions", status: "answered", resolved_by: resolvedBy, selections: APPROVE });
  };
  answer("auto-1", "standing-approval");
  answer("auto-2", "standing-approval");
  review({ id: "legacy-standing", session_id: "s-standing", kind: "plan", status: "approved", resolved_by: "standing-approval" });
  const { start } = harness(t);
  const tracker = start();
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-plan"], "approved for the operator, not by them");
  assert.equal(openDb().prepare("SELECT 1 FROM achievement_progress WHERE key = 'plans-approved'").get(), undefined);
  tracker.stop();

  answer("by-hand", "human");
  answer("from-home", "home-approval:session-1");
  // The publication gate does not accept an mctl answer as approval, so it approved no plan.
  answer("from-cli", "mctl");
  harness(t).start().flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-plan", "plans-approved:1"]);
  assert.equal((openDb().prepare("SELECT value FROM achievement_progress WHERE key = 'plans-approved'").get() as { value: number }).value, 2);
});

/**
 * A tracker with an event sink the test fires, an off switch the test can make throw (standing in
 * for a busy or failing database) and a flag it can re-announce.
 */
function failingTracker(t: TestContext, failing: boolean, retryMs?: number) {
  const warn = t.mock.method(console, "warn", () => {});
  const listeners = new Set<(event: ServerEvent) => void>();
  const sink = {
    subscribe(listener: (event: ServerEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    emitAchievements() {},
  };
  const failure = { on: failing };
  let announceFlag = () => {};
  const tracker = startAchievementTracker({
    registry: sink, env: {}, debounceMs: 0, sources: OUTCOME_SOURCES, ...(retryMs !== undefined && { retryMs }),
    flagEnabled: () => true,
    onFlagChanged: (listener) => { announceFlag = listener; return () => {}; },
    offSwitchOn: () => { if (failure.on) throw new Error("database is locked"); return true; },
    onOffSwitchChanged: () => () => {},
  });
  trackers.push(tracker);
  const warned = (text: string) => warn.mock.calls.some((call) => String(call.arguments[0]).includes(text));
  const fire = (event: ServerEvent) => { for (const listener of listeners) listener(event); };
  return { tracker, failure, warned, fire, announceFlag: () => announceFlag() };
}

test("a failed evaluation pass never escapes the debounce timer, and the next pass commits what it held", async (t) => {
  const { tracker, failure, warned } = failingTracker(t, false);
  tracker.flush();
  failure.on = true;
  tracker.unlock(["first-chat"], { source: "live" });
  tracker.reportLadder("tasks-completed", 1);
  // The debounce timer runs the failing pass; an exception escaping it would fail this test.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unlocks(), [], "nothing committed while the database fails");
  assert.ok(warned("an evaluation pass failed"));
  failure.on = false;
  tracker.flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-chat", "tasks-completed:1"], "the held key and ladder value were kept");
  assert.ok(unlocks().every((row) => row.source === "live"));
});

test("a failed activation leaves the tracker inactive, and the next flag change activates it fully", (t) => {
  task("chat", "done");
  const { tracker, failure, warned, fire, announceFlag } = failingTracker(t, true);
  assert.equal(tracker.active, false, "never reported active after a failed start");
  assert.ok(warned("could not follow the Achievements flag"));
  assert.equal(meta("backfilled_sources"), undefined);

  failure.on = false;
  announceFlag();
  assert.equal(tracker.active, true);
  tracker.flush();
  assert.deepEqual(JSON.parse(meta("backfilled_sources")!), OUTCOME_SOURCE_IDS);
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["first-chat", "tasks-completed:1"]);
  // It follows the records again: a pipeline task reaching done unlocks live.
  const pipeline = task("pipeline", "done");
  fire({ type: "task_upsert", task: { id: pipeline, status: "done" } } as unknown as ServerEvent);
  tracker.flush();
  assert.ok(unlocks().some((row) => row.key === "first-pipeline" && row.source === "live"));
});

test("a failed pass retries on its own timer, and a matching event reschedules work already waiting", async (t) => {
  const { tracker, failure, fire } = failingTracker(t, false, 30);
  tracker.flush();
  failure.on = true;
  tracker.unlock(["first-chat"], { source: "live" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(unlocks(), [], "the first pass failed");
  failure.on = false;
  // No flush and no event: the retry timer alone commits what the failed pass held.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(unlocks().map((row) => row.key), ["first-chat"]);

  // A read that failed is retried by the next matching event even though its watch is still dirty.
  const pipeline = task("pipeline", "done");
  failure.on = true;
  fire({ type: "task_upsert", task: { id: pipeline, status: "done" } } as unknown as ServerEvent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  failure.on = false;
  fire({ type: "task_upsert", task: { id: pipeline, status: "done" } } as unknown as ServerEvent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(unlocks().some((row) => row.key === "first-pipeline"));
});

test("flipping the off switch is announced even with no batch to fold, and other settings are not", (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const announced: Array<{ enabled: boolean; batch: AchievementBatchView | null }> = [];
  let switchOn = true;
  let announceSwitch = () => {};
  const tracker = startAchievementTracker({
    registry: {
      subscribe: () => () => {},
      emitAchievements: (view, batch) => { announced.push({ enabled: view.enabled, batch }); },
    },
    env: {}, debounceMs: 60_000,
    offSwitchOn: () => switchOn,
    onOffSwitchChanged: (listener) => { announceSwitch = listener; return () => {}; },
  });
  trackers.push(tracker);
  tracker.flush();
  announceSwitch();
  assert.deepEqual(announced, [], "a settings change that left the switch alone announces nothing");
  switchOn = false;
  announceSwitch();
  assert.deepEqual(announced, [{ enabled: false, batch: null }]);
  announceSwitch();
  assert.equal(announced.length, 1, "announced once per flip");
  switchOn = true;
  announceSwitch();
  assert.deepEqual(announced.at(-1), { enabled: true, batch: null }, "on again with nothing held: the view alone");
});

test("session-only merges count toward the shipping ladders, never a first-time achievement, and a tour's do not", (t) => {
  insert("session_work_episodes", {
    session_id: "s-adhoc", episode_id: "e-adhoc", agent_session_id: "a-adhoc", pr_url: "https://github.com/acme/solo/pull/4",
    merged_at: 2_000, started_at: 1_000, updated_at: 2_000,
  });
  insert("session_work_episodes", {
    session_id: "s-open", episode_id: "e-open", agent_session_id: "a-open", pr_url: "https://github.com/acme/solo/pull/5",
    merged_at: null, started_at: 1_000, updated_at: 2_000,
  });
  task("ship", "running", { labels: ["tour-demo"], sessionId: "s-tour-adhoc" });
  insert("session_work_episodes", {
    session_id: "s-tour-adhoc", episode_id: "e-tour", agent_session_id: "a-tour", pr_url: "https://github.com/acme/tour/pull/6",
    merged_at: 2_000, started_at: 1_000, updated_at: 2_000,
  });
  harness(t).start().flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["prs-shipped:1", "repositories-shipped:1"]);
  assert.deepEqual(Object.fromEntries((openDb().prepare("SELECT key, value FROM achievement_progress").all() as Array<{ key: string; value: number }>)
    .map((row) => [row.key, row.value])), { "prs-shipped": 1, "repositories-shipped": 1 }, "the open and the tour's merges count for nothing");
});

test("a tour's question stays excluded after its task is deleted", (t) => {
  const tourTask = task("chat", "done", { labels: ["tour-demo"], sessionId: "s-tour-q" });
  review({ id: "q-tour-deleted", session_id: "s-tour-q", kind: "input", status: "answered", resolved_by: "human" });
  const { start } = harness(t);
  const tracker = start();
  tracker.flush();
  assert.deepEqual(unlocks(), [], "excluded while the task exists");
  assert.equal(deleteTask(tourTask), true);
  review({ id: "q-real", session_id: "s-real", kind: "input", status: "answered", resolved_by: "human" });
  tracker.stop();
  harness(t).start().flush();
  assert.deepEqual(sorted(unlocks().map((row) => row.key)), ["questions-answered:1"]);
  assert.equal((openDb().prepare("SELECT value FROM achievement_progress WHERE key = 'questions-answered'").get() as { value: number }).value, 1,
    "the deleted tour's answered question still does not count");
});

test("the event stream withholds achievements from a caller carrying an agent's marks", async () => {
  const view = (await import("../src/server/achievements/store.ts")).achievementsView(true);
  const deliver = async (withholdAchievements: boolean) => {
    const registry = new Registry();
    const delivered: string[] = [];
    let aborted = false;
    let abort: (() => void) | null = null;
    await streamRegistryEvents(registry, {
      get aborted() { return aborted; },
      onAbort(callback) { abort = callback; },
      async writeSSE(message) {
        const event = JSON.parse(message.data) as ServerEvent;
        // Voice is on by default, so the stream also sends its own voice_state; it has no bearing here.
        if (event.type !== "voice_state") delivered.push(event.type);
        if (event.type === "snapshot") {
          registry.emitAchievements(view, null);
          registry.emitAchievements(view, null);
          registry.emit("event", { type: "feature_flags", config: { master: false, flags: {} } } as unknown as ServerEvent);
        } else if (event.type === "feature_flags") {
          aborted = true;
          abort?.();
        }
      },
    }, undefined, undefined, { withholdAchievements });
    return delivered;
  };
  assert.deepEqual(await deliver(false), ["snapshot", "achievements", "achievements", "feature_flags"]);
  assert.deepEqual(await deliver(true), ["snapshot", "feature_flags"]);
});

test("the /events handler decides from the caller's marks: an agent or a foreign origin is refused achievements", async () => {
  const view = (await import("../src/server/achievements/store.ts")).achievementsView(true);
  /** Open `/events` with these headers and return the event types it delivers up to a closing frame. */
  const delivered = async (headers: Record<string, string>) => {
    const registry = new Registry();
    const app = new Hono().get("/events", sseHandler(registry));
    const response = await app.request("/events", { headers });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const types: string[] = [];
    let buffer = "";
    try {
      while (!types.includes("feature_flags")) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
          if (!data) continue;
          const type = (JSON.parse(data) as ServerEvent).type;
          // Voice is on by default, so the stream also sends its own voice_state; it has no bearing here.
          if (type === "voice_state") continue;
          types.push(type);
          if (type === "snapshot") {
            registry.emitAchievements(view, null);
            registry.emit("event", { type: "feature_flags", config: { master: false, flags: {} } } as unknown as ServerEvent);
          }
        }
      }
    } finally {
      await reader.cancel();
    }
    return types;
  };
  assert.deepEqual(await delivered({}), ["snapshot", "achievements", "feature_flags"], "the dashboard receives them");
  assert.deepEqual(await delivered({ origin: "http://localhost:4000" }), ["snapshot", "achievements", "feature_flags"]);
  const refused: Array<Record<string, string>> = [{ "x-mission-operation-actor": "agent" }, { "x-harness-token": "session-token" }, { origin: "https://elsewhere.example" }];
  for (const headers of refused) {
    assert.deepEqual(await delivered(headers), ["snapshot", "feature_flags"], JSON.stringify(headers));
  }
});
