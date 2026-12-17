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
  closeDb,
  openDb, markWorkEpisodeMerged, markWorkEpisodeSiblingPrMerged, createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey,
} = await import("../src/server/db.ts");
const { startAchievementTracker } = await import("../src/server/achievements/tracker.ts");
const { noteAchievementActivity } = await import("../src/server/achievements/activity.ts");
const { achievementsView } = await import("../src/server/achievements/store.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ACHIEVEMENT_SOURCES } = await import("../src/server/achievements/sources/index.ts");
const { RECORD_SOURCES } = await import("../src/server/achievements/sources/records.ts");
const { readOutcomes } = await import("../src/server/achievements/sources/outcomes.ts");
const { ACHIEVEMENTS, LEVELS, computeLevel } = await import("../src/shared/achievements.ts");
const { allStationsAnswered, crossRepositoryShipped, ALL_STATIONS_WINDOW_MS } = await import("../src/server/achievements/sources/record-queries.ts");
const { bindWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
const { ACHIEVEMENTS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
type Tracker = ReturnType<typeof startAchievementTracker>;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const FIXTURE_TABLES = [
  "achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta",
  "tasks", "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs",
  "work_episode_sibling_prs", "session_work_episodes", "reviews", "managed_plan_reviews", "reports",
  "operator_request_deliveries", "workflow_definitions", "workflow_versions", "workflow_runs", "workflow_bindings",
  "ensemble_attempts", "ensemble_members", "ensemble_runs", "mission_schedules", "resident_profiles", "inspector_prs",
  "archive_capture_jobs", "resident_runs", "pending_turns", "spoken_outbox_ids", "session_spoken_turns", "session_work_cycles",
  "task_repos", "resident_profile_revisions",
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

interface StationOptions {
  /** When the run started and ended; it starts long before and never ends by default. */
  createdAt?: number;
  endedAt?: number | null;
  /** Whether the resident answered (`final_record_id`). */
  answered?: boolean;
  channel?: "voice" | "typed";
  /** The resident's task is a tour's own (`tour-demo`), so its session is a tour session. */
  tour?: boolean;
  /** Staged for a written reply under this receipt and caller, not yet answered. */
  staged?: { identity: string; receipt: string };
}

/**
 * One message delivered to a resident run of `profile` at `at`: the run, its task and session,
 * and the delivery. Returns the delivery's request id.
 */
function station(profile: string, at: number, options: StationOptions = {}): string {
  const n = ++serial;
  const runId = `run-${n}`;
  const sessionId = `s-resident-${n}`;
  const taskId = task("resident", options.tour ? { labels: ["tour-demo"] } : {});
  openDb().prepare("UPDATE tasks SET session_id = ? WHERE id = ?").run(sessionId, taskId);
  insert("resident_runs", {
    id: runId, profile_id: profile, profile_revision: 1, task_id: taskId, launch_request_id: `launch-${n}`, launch_input: "{}",
    launch_state: "launched", persona_snapshot: "{}", created_at: options.createdAt ?? 1, ended_at: options.endedAt ?? null,
  });
  const requestId = `request-${n}`;
  insert("operator_request_deliveries", {
    request_id: requestId, session_id: sessionId, resident_run_id: runId, channel: options.channel ?? "voice", delivered_at: at,
    final_record_id: options.answered === false || options.staged ? null : `record-${n}`,
    caller_identity: options.staged?.identity ?? null, receipt: options.staged?.receipt ?? null, staged_at: options.staged ? at : null,
  });
  return requestId;
}

const MINUTE = 60_000;

/**
 * A task with a primary repository and one secondary repository per `secondaries` entry: `true`
 * merged, `false` open, `null` no pull request opened there. The primary's pull request is
 * merged when `primaryMerged`.
 */
function crossRepoTask(primaryMerged: boolean, secondaries: Array<boolean | null>, options: TaskOptions = {}): string {
  const taskId = task("ship", options);
  binding(taskId, `https://github.com/acme/app/pull/${++serial}`, primaryMerged ? 2_000 : null);
  secondaries.forEach((merged, position) => {
    const repoRoot = `/repo-${taskId}-${position}`;
    insert("task_repos", { task_id: taskId, repo_root: repoRoot, position });
    if (merged === null) return;
    insert("work_episode_prs", {
      episode_id: `episode-${taskId}`, repo_root: repoRoot, session_id: `session-${taskId}`, task_id: taskId,
      pr_url: `https://github.com/acme/lib-${position}/pull/${++serial}`, pr_state: merged ? "merged" : "open",
      merged_at: merged ? 2_000 : null, updated_at: 1_000,
    });
  });
  return taskId;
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
    key: "all-stations",
    nearMiss() {
      // Each scenario on its own hour, so no two can combine into three in 15 minutes.
      const hour = (n: number) => n * 60 * MINUTE;
      // Three profiles, but one never answered.
      station("p-a", hour(1)); station("p-b", hour(1) + MINUTE); station("p-c", hour(1) + 2 * MINUTE, { answered: false });
      // Three answered, but only two profiles.
      station("p-a", hour(2)); station("p-b", hour(2) + MINUTE); station("p-b", hour(2) + 2 * MINUTE);
      // Three profiles, 15 minutes and 1 ms apart.
      station("p-a", hour(3)); station("p-b", hour(3) + MINUTE); station("p-c", hour(3) + ALL_STATIONS_WINDOW_MS + 1);
      // Three profiles, but one run ended before the latest delivery.
      station("p-a", hour(4), { endedAt: hour(4) + MINUTE }); station("p-b", hour(4) + MINUTE); station("p-c", hour(4) + 2 * MINUTE);
      // Three profiles, but one message was typed.
      station("p-a", hour(5)); station("p-b", hour(5) + MINUTE); station("p-c", hour(5) + 2 * MINUTE, { channel: "typed" });
      // Three profiles, but one is a tour's own session.
      station("p-a", hour(6)); station("p-b", hour(6) + MINUTE); station("p-c", hour(6) + 2 * MINUTE, { tour: true });
    },
    // Exactly 15 minutes from first to last, built-in profiles included.
    earn() {
      const at = 100 * 60 * MINUTE;
      station("builtin:agent-shepherd", at); station("p-own", at + 7 * MINUTE); station("builtin:pr-watch", at + ALL_STATIONS_WINDOW_MS);
    },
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
    nearMiss() {
      insert("ensemble_runs", { id: "ens-failed", source_key: "k-1", status: "failed", created_at: 1_000, updated_at: 2_000 });
      // A completed ensemble a guided tour ran: its member's task is the tour's own.
      insert("ensemble_runs", { id: "ens-tour", source_key: "k-3", status: "completed", created_at: 1_000, updated_at: 2_000 });
      insert("ensemble_members", {
        id: "m-tour", run_id: "ens-tour", role_key: "a", role_label: "A", ordinal: 0, wave: 0,
        task_id: task("ship", { labels: ["tour-demo"] }), status: "done", created_at: 1_000, updated_at: 1_000,
      });
    },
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
    key: "cross-repository-ship",
    nearMiss() {
      crossRepoTask(true, [false]); // a secondary pull request still open
      crossRepoTask(false, [true]); // the primary not merged
      crossRepoTask(true, [true, null]); // a secondary repository that never opened one
      crossRepoTask(true, [true], { labels: ["tour-demo"] }); // a tour's own work
      binding(task("ship"), "https://github.com/acme/app/pull/90"); // one repository only
    },
    earn() { crossRepoTask(true, [true, true]); },
    earnLive() {
      // The last secondary pull request merges through the real stamp, which notes activity.
      const taskId = crossRepoTask(true, [true, false]);
      const row = openDb().prepare("SELECT pr_url FROM work_episode_prs WHERE task_id = ? AND merged_at IS NULL").get(taskId) as { pr_url: string };
      assert.equal(markWorkEpisodeMerged(`session-${taskId}`, `episode-${taskId}`, row.pr_url, 5_000), true);
    },
    announce: { type: "task_upsert", task: { id: "t", status: "done", source: null } },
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

test("Copilot, the resident Mission Control runs for everyone, earns no First resident and no Tasks completed", () => {
  // A launched Copilot run on a revision that carries the system mark, whose task a restart completed.
  insert("resident_profile_revisions", {
    profile_id: "builtin:copilot", revision: 1, settings_json: JSON.stringify({ identity: { system: true } }), created_at: 1,
  });
  const copilotTask = task("resident", { status: "done" });
  insert("resident_runs", {
    id: "run-copilot", profile_id: "builtin:copilot", profile_revision: 1, task_id: copilotTask, launch_request_id: "copilot:start:1",
    launch_input: "{}", launch_state: "launched", persona_snapshot: "{}", created_at: 1, ended_at: 2,
  });
  let reading = readOutcomes(openDb());
  assert.ok(!(reading.keys ?? []).includes("first-resident"));
  assert.equal(reading.ladders?.["tasks-completed"], 0);

  // A resident the person launched still counts, and so does an ordinary completed task.
  insert("resident_profile_revisions", {
    profile_id: "profile-mine", revision: 1, settings_json: JSON.stringify({ identity: {} }), created_at: 1,
  });
  insert("resident_runs", {
    id: "run-mine", profile_id: "profile-mine", profile_revision: 1, task_id: task("resident"), launch_request_id: "launch-mine",
    launch_input: "{}", launch_state: "launched", persona_snapshot: "{}", created_at: 1, ended_at: null,
  });
  task("ship", { status: "done" });
  reading = readOutcomes(openDb());
  assert.ok((reading.keys ?? []).includes("first-resident"));
  assert.equal(reading.ladders?.["tasks-completed"], 1);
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

test("All stations reads the window back from the latest of three, and needs every run open at that moment", () => {
  const db = openDb();
  const base = 500 * 60 * MINUTE;
  // 0, 10 and 20 minutes: three profiles, but no three of them within 15 minutes.
  station("p-a", base); station("p-b", base + 10 * MINUTE); station("p-c", base + 20 * MINUTE);
  assert.equal(allStationsAnswered(db), false);
  // A second message to p-a at 14 minutes makes 10, 14 and 20 a qualifying three.
  station("p-a", base + 14 * MINUTE);
  assert.equal(allStationsAnswered(db), true);

  reset();
  // A run that ended exactly at the latest delivery was not open then; a millisecond later it was.
  station("p-a", base, { endedAt: base + 5 * MINUTE }); station("p-b", base + MINUTE); station("p-c", base + 5 * MINUTE);
  assert.equal(allStationsAnswered(db), false);
  reset();
  station("p-a", base, { endedAt: base + 5 * MINUTE + 1 }); station("p-b", base + MINUTE); station("p-c", base + 5 * MINUTE);
  assert.equal(allStationsAnswered(db), true);

  reset();
  // A run that started only after the latest delivery was not open at it.
  station("p-a", base, { createdAt: base + 6 * MINUTE }); station("p-b", base + MINUTE); station("p-c", base + 5 * MINUTE);
  assert.equal(allStationsAnswered(db), false);

  reset();
  // Three at one moment count, in whatever order they were written.
  station("p-c", base); station("p-a", base); station("p-b", base);
  assert.equal(allStationsAnswered(db), true);

  reset();
  // Two runs of one profile are one station, however many messages they answered.
  station("p-a", base); station("p-a", base + MINUTE); station("p-b", base + 2 * MINUTE); station("p-b", base + 3 * MINUTE);
  assert.equal(allStationsAnswered(db), false);
});

test("Cross-repository ship reads the primary's merge as merged-task outcomes do, a pull request the agent created included", () => {
  const db = openDb();
  /** A merged pull request the task's agent created, recorded only as a sibling. */
  const created = (taskId: string, prUrl: string, inCheckoutRepo: number | null) => insert("work_episode_sibling_prs", {
    episode_id: `episode-${taskId}`, pr_url: prUrl, session_id: `session-${taskId}`, task_id: taskId, in_checkout_repo: inCheckoutRepo,
    pr_state: "merged", merged_at: 2_000, recorded_at: 1_000, updated_at: 2_000,
  });
  // The primary's binding never saw the merge; a merged pull request the agent created in a
  // secondary repository, or one known to be outside the primary checkout, is not the primary's.
  const secondaryOnly = crossRepoTask(false, [true]);
  const secondaryUrl = (openDb().prepare("SELECT pr_url FROM work_episode_prs WHERE task_id = ?").get(secondaryOnly) as { pr_url: string }).pr_url;
  created(secondaryOnly, secondaryUrl.replace(/\/\d+$/, "/999"), null);
  created(crossRepoTask(false, [true]), "https://github.com/acme/elsewhere/pull/5", 0);
  assert.equal(crossRepositoryShipped(db), false);
  // The primary's pull request merged as one the agent created in the primary checkout: it counts.
  created(crossRepoTask(false, [true]), "https://github.com/acme/app/pull/700", 1);
  assert.equal(crossRepositoryShipped(db), true);
});

test("All stations unlocks live when the third resident's written reply is bound to the spoken request", (t) => {
  const at = 900 * 60 * MINUTE;
  station("p-a", at); station("p-b", at + MINUTE);
  const pending = station("p-c", at + 2 * MINUTE, { staged: { identity: "conversation-c", receipt: "receipt-c" } });
  const { tracker } = harness(t);
  assert.equal(unlock("all-stations"), undefined, "the third resident has not answered yet");
  // The resident's native final carries the receipt: `settleFinal` stamps `final_record_id` and
  // notes activity, which is the only signal; no registry event is fired here.
  const message = { id: "native-final-c", role: "assistant" as const, text: "Done.", tools: [], ts: at, writtenReplyReceipt: "receipt-c" };
  assert.equal(bindWrittenReply("conversation-c", message, pending), pending);
  assert.equal((openDb().prepare("SELECT final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(pending) as { final_record_id: string }).final_record_id, "native-final-c");
  tracker.flush();
  assert.equal(unlock("all-stations"), "live");
});

test("a level 4 user whose history already meets every Maestro gate reaches level 5 in the new sources' backfill batch", (t) => {
  // Levels 1 to 4 and Ensembles run · 5 were earned and celebrated before this release, and every
  // source that existed then has backfilled.
  const earlier = [...LEVELS[1]!.gates, ...LEVELS[2]!.gates, ...LEVELS[3]!.gates, ...LEVELS[4]!.gates, "ensembles-run:1", "ensembles-run:5"];
  assert.equal(computeLevel(earlier), 4);
  insert("achievement_batches", { id: "seed", kind: "live", status: "celebrated", created_at: 1, level_before: 0, level_reached: 4 });
  for (const key of earlier) insert("achievement_unlocks", { key, unlocked_at: 1, source: "live", batch_id: "seed" });
  const added = ["records:all-stations", "records:cross-repository-ship", "outcomes:spoken-messages"];
  const shipped = ACHIEVEMENT_SOURCES.map((source) => source.id).filter((id) => !added.includes(id));
  insert("achievement_meta", { key: "backfilled_sources", value: JSON.stringify(shipped.sort()) });
  insert("achievement_meta", { key: "first_enabled_at", value: "1" });
  // The history that meets the three new gates.
  const at = 1_000 * 60 * MINUTE;
  station("p-a", at); station("p-b", at + MINUTE); station("p-c", at + 2 * MINUTE);
  for (let i = 0; i < 497; i++) delivery("voice");
  crossRepoTask(true, [true]);

  const { announced } = harness(t, ACHIEVEMENT_SOURCES);
  // Only the three new sources backfill; the older ones catch up live, in a batch of their own.
  const batch = announced.find((entry) => entry.batch?.kind === "backfill")!.batch!;
  assert.equal(batch.levelBefore, 4);
  assert.equal(batch.levelReached, 5);
  assert.deepEqual([...batch.keys].sort(), [
    "all-stations", "cross-repository-ship", "spoken-messages:10", "spoken-messages:100", "spoken-messages:250",
    "spoken-messages:50", "spoken-messages:500",
  ]);
  assert.equal(announced.at(-1)!.view.level, 5);
  assert.equal(announced.at(-1)!.view.ladders["spoken-messages"], 500);
  // Still pending, so the dashboard celebrates it: the live catch-up after it starts at level 5.
  assert.deepEqual(announced.at(-1)!.view.batches.map((entry) => [entry.kind, entry.levelBefore, entry.levelReached]), [
    ["backfill", 4, 5], ["live", 5, null],
  ]);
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
