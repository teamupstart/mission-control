import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import type { AchievementBatchView, AchievementsView } from "../src/shared/achievements.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// The record-backed discovery and craft achievements against a real state database. For each:
// a near miss unlocks nothing, at backfill or after its live trigger; the qualifying record then
// unlocks it live through the write path that records it; and on a fresh database the same
// record unlocks it at backfill.

const home = tempDir("mission-achievements-records-");
process.env.HARNESS_HOME = home;

const {
  openDb, markWorkEpisodeMerged, markWorkEpisodeSiblingPrMerged, createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey,
} = await import("../src/server/db.ts");
const { startAchievementTracker } = await import("../src/server/achievements/tracker.ts");
const { noteAchievementActivity } = await import("../src/server/achievements/activity.ts");
const { achievementsView } = await import("../src/server/achievements/store.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ACHIEVEMENT_SOURCES } = await import("../src/server/achievements/sources/index.ts");
const { RECORD_SOURCES } = await import("../src/server/achievements/sources/records.ts");
const { ACHIEVEMENTS, LEVELS } = await import("../src/shared/achievements.ts");
const { ACHIEVEMENTS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
type Tracker = ReturnType<typeof startAchievementTracker>;

after(() => rmSync(home, { recursive: true, force: true }));

const FIXTURE_TABLES = [
  "achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta",
  "tasks", "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs",
  "work_episode_sibling_prs", "session_work_episodes", "reviews", "managed_plan_reviews", "reports",
  "operator_request_deliveries", "workflow_definitions", "workflow_versions", "workflow_runs", "workflow_bindings",
  "ensemble_runs", "mission_schedules", "resident_profiles", "inspector_prs", "archive_capture_jobs", "resident_runs",
  "pending_turns", "spoken_outbox_ids", "session_spoken_turns", "session_work_cycles",
];

const trackers: Tracker[] = [];
function reset(): void {
  for (const tracker of trackers.splice(0)) tracker.stop();
  for (const table of FIXTURE_TABLES) openDb().exec(`DELETE FROM ${table}`);
}
afterEach(reset);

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
interface TaskOptions { labels?: string[]; sourceId?: string; scheduleId?: string; workUnitId?: string; stackParent?: string; status?: string }
function task(kind: string, options: TaskOptions = {}): string {
  const id = `task-${++serial}`;
  insert("tasks", {
    id, title: id, intent: id, kind, agent: "claude", status: options.status ?? "running", repo_root: "/repo",
    labels: options.labels ? JSON.stringify(options.labels) : null, created_at: 1_000, updated_at: 1_000,
    source_id: options.sourceId ?? null, schedule_id: options.scheduleId ?? null, work_unit_id: options.workUnitId ?? null,
    stack_parent_task_id: options.stackParent ?? null,
  });
  return id;
}

/** A task's primary pull request on its work-episode binding; merged unless `mergedAt` is null. */
function binding(taskId: string, prUrl: string, mergedAt: number | null = 2_000): () => void {
  const sessionId = `session-${taskId}`;
  const episodeId = `episode-${taskId}`;
  insert("task_work_episode_bindings", {
    task_id: taskId, episode_id: episodeId, session_id: sessionId, agent_session_id: sessionId,
    pr_url: prUrl, merged_at: mergedAt, bound_at: 1_000, updated_at: 1_000,
  });
  // The real merge stamp, which notes achievement activity.
  return () => { assert.equal(markWorkEpisodeMerged(sessionId, episodeId, prUrl, 5_000), true); };
}

function review(values: Record<string, string | number | null>): void {
  insert("reviews", { id: `review-${++serial}`, session_id: "s-review", title: "t", body: "b", created_at: 1_000, resolved_at: 1_500, ...values });
}

function report(values: Record<string, string | number | null>): void {
  const id = `report-${++serial}`;
  insert("reports", {
    id, session_id: "s-report", author_key: "a", author_name: "A", title: "t", body: "b", root_id: id, version: 1,
    created_at: 1_000, root_created_at: 1_000, ...values,
  });
}

function delivery(channel: "voice" | "typed", sessionId = "s-voice"): void {
  insert("operator_request_deliveries", { request_id: `request-${++serial}`, session_id: sessionId, channel, delivered_at: 1_000 });
}

/** A workflow, its published version and one run of it. */
function workflowRun(workflowId: string, status: string): void {
  const versionId = `${workflowId}@${++serial}`;
  insert("workflow_definitions", { id: workflowId, name: workflowId, normalized_name: `${workflowId}-${serial}`, created_at: 1_000, updated_at: 1_000 });
  insert("workflow_versions", { id: versionId, workflow_id: workflowId, version: 1, source_draft_revision: 1, published_at: 1_000 });
  insert("workflow_runs", { id: `run-${serial}`, binding_id: `binding-${serial}`, workflow_version_id: versionId, status, trigger_key: `trigger-${serial}`, started_at: 1_000, updated_at: 2_000 });
}

const APPROVE = JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["approve"], other: null }]);
const CHANGES = JSON.stringify([{ decisionId: "approve-final-bundle", selected: ["request-changes"], other: null }]);
function planReview(revision: number, resolvedBy: string, selections = APPROVE): void {
  const id = `plan-review-${++serial}`;
  insert("managed_plan_reviews", { review_id: id, plan_id: `plan-${serial}`, revision, session_id: "s-plan", task_id: null, manifest_hash: "h" });
  review({ id, session_id: "s-plan", kind: "plan-decisions", status: "answered", resolved_by: resolvedBy, selections });
}

function sibling(episodeId: string, taskId: string, prUrl: string, merged: boolean): void {
  insert("work_episode_sibling_prs", {
    episode_id: episodeId, pr_url: prUrl, session_id: `session-${taskId}`, task_id: taskId,
    pr_state: merged ? "merged" : "open", merged_at: merged ? 2_000 : null, recorded_at: 1_000, updated_at: 1_000,
  });
}

/** A tracker over a sink the test drives: `fire` delivers a registry event to the sources. */
function harness(t: TestContext, sources = RECORD_SOURCES) {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const listeners = new Set<(event: ServerEvent) => void>();
  const announced: Array<{ view: AchievementsView; batch: AchievementBatchView | null }> = [];
  const sink = {
    subscribe(listener: (event: ServerEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    emitAchievements(view: AchievementsView, batch: AchievementBatchView | null) { announced.push({ view, batch }); },
  };
  let clock = 10_000;
  const tracker = startAchievementTracker({ registry: sink, sources, debounceMs: 60_000, env: {}, now: () => ++clock });
  trackers.push(tracker);
  tracker.flush();
  const fire = (event: unknown) => { for (const listener of listeners) listener(event as ServerEvent); };
  return { tracker, fire, announced };
}

/** How `key` unlocked (`backfill` or `live`), or undefined while it is locked. */
const unlock = (key: string) => (openDb().prepare("SELECT source FROM achievement_unlocks WHERE key = ?").get(key) as { source: string } | undefined)?.source;

interface RecordCase {
  key: string;
  /** Records that look close but must not earn it. */
  nearMiss(): void;
  /** The qualifying record, as history holds it. */
  earn(): void;
  /** The live write that records it. Defaults to `earn` followed by the announcement. */
  earnLive?(): void;
  /** How the live write announces itself: a registry event, or achievement activity. */
  announce: unknown;
}

const ACTIVITY = Symbol("activity");

const CASES: RecordCase[] = [
  {
    key: "bring-your-own-work",
    nearMiss() {
      task("ship");
      task("ship", { sourceId: "source-tour", labels: ["tour-demo"] });
    },
    earn() { task("ship", { status: "backlog", sourceId: "source-1" }); },
    announce: { type: "task_upsert", task: { id: "t", status: "backlog", source: { sourceId: "source-1" } } },
  },
  {
    key: "reviewer",
    nearMiss() {
      review({ kind: "diff", status: "approved", resolved_by: "foreman" });
      review({ kind: "plan", status: "rejected", resolved_by: "home:mobile" });
      review({ kind: "diff", status: "approved", resolved_by: "standing-approval" });
      review({ kind: "diff", status: "approved", resolved_by: "session:other" });
      review({ kind: "diff", status: "approved", resolved_by: null });
      review({ kind: "diff", status: "dismissed", resolved_by: "human" });
      review({ kind: "input", status: "answered", resolved_by: "human" });
    },
    earn() { review({ kind: "diff", status: "rejected", resolved_by: "human" }); },
    announce: { type: "review_upsert", review: { id: "r", kind: "diff", status: "rejected" } },
  },
  {
    key: "answered",
    nearMiss() {
      review({ kind: "input", status: "answered", resolved_by: "foreman" });
      review({ kind: "input", status: "answered", resolved_by: "home:mobile" });
      review({ kind: "input", status: "answered", resolved_by: null });
      review({ kind: "input", status: "pending", resolved_by: null });
      review({ kind: "input", status: "answered", resolved_by: "human", session_id: "s-tour" });
      const tourTask = task("chat", { labels: ["tour-demo"] });
      openDb().prepare("UPDATE tasks SET session_id = 's-tour' WHERE id = ?").run(tourTask);
    },
    earn() { review({ kind: "input", status: "answered", resolved_by: "home-approval:mobile" }); },
    announce: { type: "review_upsert", review: { id: "r", kind: "input", status: "answered" } },
  },
  {
    key: "read-the-report",
    nearMiss() {
      report({ read_by: null });
      report({ read_at: 2_000, read_by: "follow-up" });
      report({ read_at: 2_000, read_by: "mark-all" });
    },
    earn() { report({ read_at: 2_000, read_by: "reply" }); },
    announce: { type: "report_upsert", report: { id: "r", readBy: "reply", publishedArchiveKey: null } },
  },
  {
    key: "archivist",
    nearMiss() { report({ read_at: 2_000, read_by: "mark-read" }); },
    earn() { report({ published_archive_key: "scout/report-1" }); },
    announce: { type: "report_upsert", report: { id: "r", readBy: null, publishedArchiveKey: "scout/report-1" } },
  },
  {
    key: "speak-up",
    nearMiss() { delivery("typed"); },
    earn() { delivery("voice"); },
    announce: ACTIVITY,
  },
  {
    key: "workflow-author",
    nearMiss() {
      workflowRun("builtin-workflow:no-mistakes-review", "completed");
      workflowRun("workflow-own", "failed");
    },
    earn() { workflowRun("workflow-own-2", "completed"); },
    announce: { type: "workflow_run_upsert", run: { id: "run", status: "completed" } },
  },
  {
    key: "ensemble-conductor",
    nearMiss() { insert("ensemble_runs", { id: "ens-failed", source_key: "k-1", status: "failed", created_at: 1_000, updated_at: 2_000 }); },
    earn() { insert("ensemble_runs", { id: "ens-done", source_key: "k-2", status: "completed", created_at: 1_000, updated_at: 2_000 }); },
    announce: { type: "ensemble_upsert", ensemble: { id: "ens-done", status: "completed" } },
  },
  {
    key: "on-the-calendar",
    nearMiss() { task("ship", { scheduleId: "schedule-gone" }); },
    // An archived recurring mission still counts: archiving deletes nothing.
    earn() {
      insert("mission_schedules", {
        id: "schedule-1", name: "Nightly", archived_at: 3_000, expression: "0 2 * * *", timezone: "UTC",
        overlap_policy: "skip", missed_policy: "skip", execution_mode: "task", revision: 1, created_at: 1_000, updated_at: 1_000,
      });
    },
    announce: { type: "schedule_upsert", schedule: { id: "schedule-1" } },
  },
  {
    key: "standing-orders",
    nearMiss() {
      binding(task("ship", { scheduleId: "schedule-1" }), "https://github.com/acme/app/pull/1", null);
      binding(task("ship", { scheduleId: "schedule-1", labels: ["tour-demo"] }), "https://github.com/acme/app/pull/2");
      binding(task("ship"), "https://github.com/acme/app/pull/3");
    },
    earn() { binding(task("ship", { scheduleId: "schedule-1" }), "https://github.com/acme/app/pull/4"); },
    earnLive() { binding(task("ship", { scheduleId: "schedule-1" }), "https://github.com/acme/app/pull/4", null)(); },
    announce: null,
  },
  {
    key: "your-own-resident",
    nearMiss() { insert("resident_profiles", { id: "builtin:agent-shepherd", name: "Shepherd", normalized_name: "shepherd", revision: 1, created_at: 1_000, updated_at: 1_000 }); },
    earn() { insert("resident_profiles", { id: "profile-own", name: "Mine", normalized_name: "mine", revision: 1, created_at: 1_000, updated_at: 1_000 }); },
    announce: { type: "resident_profile_upsert", profile: { id: "profile-own" } },
  },
  {
    key: "trusted-hands",
    nearMiss() { insert("inspector_prs", { key: "acme/app#1", url: "https://github.com/acme/app/pull/1", owner: "acme", repo: "app", number: 1, source: "hook", state: "closed" }); },
    earn() { insert("inspector_prs", { key: "acme/app#2", url: "https://github.com/acme/app/pull/2", owner: "acme", repo: "app", number: 2, source: "hook", state: "closed", merged_at: 2_000 }); },
    announce: ACTIVITY,
  },
  {
    key: "right-first-time",
    nearMiss() {
      planReview(2, "human");
      planReview(1, "foreman");
      planReview(1, "human", CHANGES);
    },
    earn() { planReview(1, "standing-approval"); },
    announce: { type: "review_upsert", review: { id: "r", kind: "plan-decisions", status: "answered" } },
  },
  {
    key: "stack-landed",
    nearMiss() {
      // An episode's stack with one pull request still open.
      const owner = task("ship");
      sibling("episode-near", owner, "https://github.com/acme/app/pull/10", true);
      sibling("episode-near", owner, "https://github.com/acme/app/pull/11", false);
      // Two merged pull requests in two repositories are not a stack.
      const spread = task("ship");
      sibling("episode-spread", spread, "https://github.com/acme/app/pull/12", true);
      sibling("episode-spread", spread, "https://github.com/acme/lib/pull/13", true);
      // A stacked task merged on a parent that did not.
      const parent = task("ship");
      binding(parent, "https://github.com/acme/app/pull/14", null);
      binding(task("ship", { stackParent: parent }), "https://github.com/acme/app/pull/15");
    },
    earn() {
      const owner = task("ship");
      sibling("episode-landed", owner, "https://github.com/acme/app/pull/20", true);
      sibling("episode-landed", owner, "https://github.com/acme/app/pull/21", true);
    },
    earnLive() {
      const owner = task("ship");
      sibling("episode-landed", owner, "https://github.com/acme/app/pull/20", true);
      sibling("episode-landed", owner, "https://github.com/acme/app/pull/21", false);
      assert.equal(markWorkEpisodeSiblingPrMerged("https://github.com/acme/app/pull/21", 5_000, 5_000).length, 1);
    },
    announce: null,
  },
  {
    key: "plan-to-production",
    nearMiss() {
      const unit = "wu_01HZZZZZZZZZZZZZZZZZZZZZZ0";
      task("plan", { workUnitId: unit, status: "done" });
      binding(task("ship", { workUnitId: unit }), "https://github.com/acme/app/pull/30");
      binding(task("ship", { workUnitId: unit }), "https://github.com/acme/app/pull/31", null);
      // A plan whose unit has no phase task is not a phased plan.
      task("plan", { workUnitId: "wu_01HZZZZZZZZZZZZZZZZZZZZZZ1", status: "done" });
    },
    earn() {
      const unit = "wu_01HZZZZZZZZZZZZZZZZZZZZZZ2";
      task("plan", { workUnitId: unit, status: "done" });
      binding(task("ship", { workUnitId: unit }), "https://github.com/acme/app/pull/40");
      binding(task("bugfix", { workUnitId: unit }), "https://github.com/acme/app/pull/41");
      // A phase the operator cancelled is no longer part of the plan.
      task("ship", { workUnitId: unit, status: "cancelled" });
    },
    earnLive() {
      const unit = "wu_01HZZZZZZZZZZZZZZZZZZZZZZ2";
      task("plan", { workUnitId: unit, status: "done" });
      binding(task("ship", { workUnitId: unit }), "https://github.com/acme/app/pull/40");
      binding(task("bugfix", { workUnitId: unit }), "https://github.com/acme/app/pull/41", null)();
    },
    announce: null,
  },
];

test("every record-backed achievement in the catalogue has exactly one record source", () => {
  const covered = RECORD_SOURCES.flatMap((source) => source.keys);
  assert.deepEqual([...covered].sort(), CASES.map((entry) => entry.key).sort());
  for (const key of covered) {
    const def = ACHIEVEMENTS.find((achievement) => achievement.id === key);
    assert.ok(def, `${key} is in the catalogue`);
    assert.equal(def.start, "backfill", `${key} is a backfill achievement`);
  }
  assert.ok(RECORD_SOURCES.every((source) => source.id === `records:${source.keys[0]}`), "source ids are stable and namespaced");
  assert.equal(new Set(ACHIEVEMENT_SOURCES.map((source) => source.id)).size, ACHIEVEMENT_SOURCES.length, "source ids are unique");
});

for (const entry of CASES) {
  test(`${entry.key}: a near miss unlocks nothing; the record unlocks it live, and at backfill`, (t) => {
    entry.nearMiss();
    const { tracker, fire } = harness(t);
    assert.equal(unlock(entry.key), undefined, "the near miss backfills nothing");
    if (entry.announce === ACTIVITY) noteAchievementActivity();
    else if (entry.announce) fire(entry.announce);
    else noteAchievementActivity();
    tracker.flush();
    assert.equal(unlock(entry.key), undefined, "the near miss unlocks nothing live either");

    if (entry.earnLive) entry.earnLive();
    else {
      entry.earn();
      if (entry.announce === ACTIVITY) noteAchievementActivity();
      else fire(entry.announce);
    }
    tracker.flush();
    assert.equal(unlock(entry.key), "live", "the live write unlocks it");

    reset();
    entry.nearMiss();
    entry.earn();
    harness(t);
    assert.equal(unlock(entry.key), "backfill", "history unlocks it when achievements are turned on");
  });
}

test("a stacked task chain lands only when every task down the chain merged", (t) => {
  // root <- middle <- top: the two stacked tasks merged, the root they stand on has not.
  const root = task("ship");
  const mergeRoot = binding(root, "https://github.com/acme/app/pull/60", null);
  const middle = task("ship", { stackParent: root });
  binding(middle, "https://github.com/acme/app/pull/61");
  binding(task("ship", { stackParent: middle }), "https://github.com/acme/app/pull/62");
  const { tracker } = harness(t);
  assert.equal(unlock("stack-landed"), undefined, "the chain's root has not merged");
  mergeRoot();
  tracker.flush();
  assert.equal(unlock("stack-landed"), "live");
});

test("a tour's own work never counts toward a record-backed achievement", (t) => {
  const tour = { labels: ["tour-demo"] };
  task("ship", { ...tour, sourceId: "source-tour" });
  binding(task("ship", { ...tour, scheduleId: "schedule-tour" }), "https://github.com/acme/tour/pull/1");
  const unit = "wu_01HZZZZZZZZZZZZZZZZZZZZZZ9";
  task("plan", { ...tour, workUnitId: unit });
  binding(task("ship", { ...tour, workUnitId: unit }), "https://github.com/acme/tour/pull/2");
  const tourSession = task("chat", tour);
  openDb().prepare("UPDATE tasks SET session_id = 's-tour' WHERE id = ?").run(tourSession);
  review({ session_id: "s-tour", kind: "diff", status: "approved", resolved_by: "human" });
  review({ session_id: "s-tour", kind: "input", status: "answered", resolved_by: "human" });
  report({ session_id: "s-tour", read_at: 2_000, read_by: "mark-read", published_archive_key: "scout/tour" });
  delivery("voice", "s-tour");
  harness(t);
  const keys = (openDb().prepare("SELECT key FROM achievement_unlocks").all() as Array<{ key: string }>).map((row) => row.key);
  assert.deepEqual(keys, []);
});

test("level 3 waits for Standing orders: every other gate through level 3 leaves the level at 2 until a scheduled task's pull request merges", (t) => {
  // Seeded unlocks arrive in a celebrated batch, so they satisfy the batch constraint and never
  // read as a celebration (contract 6).
  const seeded = [...LEVELS[1]!.gates, ...LEVELS[2]!.gates, ...LEVELS[3]!.gates].filter((key) => key !== "standing-orders");
  assert.deepEqual([...seeded].sort(), ["first-ship", "on-the-calendar", "prs-shipped:250", "prs-shipped:50", "ten-at-once", "three-at-once"]);
  insert("achievement_batches", { id: "seed", kind: "live", status: "celebrated", created_at: 1, level_before: 0, level_reached: 2 });
  for (const key of seeded) insert("achievement_unlocks", { key, unlocked_at: 1, source: "live", batch_id: "seed" });
  const merge = binding(task("ship", { scheduleId: "schedule-1" }), "https://github.com/acme/app/pull/70", null);

  const { tracker, announced } = harness(t, ACHIEVEMENT_SOURCES);
  assert.equal(achievementsView(true).level, 2, "backfill leaves the level at 2");
  assert.equal(unlock("standing-orders"), undefined);

  merge();
  tracker.flush();
  assert.equal(unlock("standing-orders"), "live");
  const last = announced.at(-1)!;
  assert.equal(last.view.level, 3);
  assert.equal(last.batch?.levelBefore, 2);
  assert.equal(last.batch?.levelReached, 3);
  assert.ok(last.batch?.keys.includes("standing-orders"));
});

test("a seeded history reports every record-backed unlock through GET /api/achievements, in one backfill batch", async (t) => {
  for (const entry of CASES) { entry.nearMiss(); entry.earn(); }
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const registry = new Registry();
  const tracker = startAchievementTracker({ registry, debounceMs: 0, env: {} });
  trackers.push(tracker);
  tracker.flush();
  const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
  const response = await app.request("/api/achievements", { headers: { host: "127.0.0.1" } });
  assert.equal(response.status, 200);
  const view = await response.json() as AchievementsView;
  const recordKeys = CASES.map((entry) => entry.key);
  const reported = new Map(view.unlocks.map((entry) => [entry.key, entry.source]));
  for (const key of recordKeys) assert.equal(reported.get(key), "backfill", `${key} is reported as backfilled`);
  const backfill = view.batches.filter((batch) => batch.kind === "backfill");
  assert.equal(backfill.length, 1, "one backfill pass is one batch");
  assert.ok(recordKeys.every((key) => backfill[0]!.keys.includes(key)));
});

test("Speak up unlocks live from a spoken turn's real delivery, and a typed one does nothing", (t) => {
  const { tracker } = harness(t);
  const sessionId = "session-speak";
  const deliver = (id: string, spokenWords?: string) => {
    createPendingTurn({ noteKey: sessionId, id, text: "Fix CI", now: 10, operatorTarget: { sessionId }, ...(spokenWords && { spokenWords }) });
    const claimed = claimNextPendingTurn(sessionId, 11, undefined, (words) => words)!;
    assert.equal(claimed.id, id);
    assert.equal(retireDeliveredPendingTurnKey(id, claimed.revision, 12, null, sessionId, "episode-speak"), sessionId);
    tracker.flush();
  };
  deliver("typed-turn");
  assert.equal(unlock("speak-up"), undefined, "a typed delivery is not a spoken one");
  deliver("spoken-turn", "fix CI");
  const channels = openDb().prepare("SELECT request_id, channel FROM operator_request_deliveries ORDER BY request_id").all()
    .map((row) => [row.request_id, row.channel]);
  assert.deepEqual(channels, [["spoken-turn", "voice"], ["typed-turn", "typed"]]);
  assert.equal(unlock("speak-up"), "live");
});
