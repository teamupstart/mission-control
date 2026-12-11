import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schemas 121 to 123: the outcome ledger's tables on an upgraded database, their keys and CHECKs,
// and an idempotent reopen. A fresh database takes the same `migrate()` path.

const home = tempDir("mission-outcome-ledger-migration-");
process.env.HARNESS_HOME = home;

// A database the previous release wrote: schema 120, no ledger tables.
const raw = new DatabaseSync(join(home, "harness.db"));
raw.exec("PRAGMA user_version = 120;");
raw.close();

const { closeDb, openDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");

after(() => rmSync(home, { recursive: true, force: true }));

const LEDGER_TABLES = ["task_outcomes", "task_outcome_lessons", "session_retro_corrections", "retro_outcome_reports"];

function columns(table: string): string[] {
  return (openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

test("an upgraded database gains the four empty ledger tables at the current schema", () => {
  const d = openDb();
  // 124 added the intent change log, 125 the intent cards and 126 run intent adoptions; the ledger tables still arrive on the way there.
  assert.equal(CURRENT_DATABASE_SCHEMA_VERSION, 126);
  assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 126);
  for (const table of LEDGER_TABLES) {
    const row = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    assert.ok(row, table);
    assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  }
  assert.deepEqual(columns("task_outcomes"), [
    "id", "task_id", "completed_at", "episode_id", "session_id", "repo_root", "task_title", "task_kind",
    "origin_surface", "outcome", "reason", "retro_reasons", "review_id", "retro_task_id",
    "work_pr_url", "work_merged_at", "work_merge_sha", "recorded_at", "settled_at", "updated_at",
  ]);
  assert.deepEqual(columns("task_outcome_lessons"), [
    "outcome_id", "repo_root", "path", "change", "content_sha256", "commit_sha", "review_id", "state",
    "approval", "pr_url", "merge_sha", "published_at", "published_sha256", "receipt_problem",
    "approved_at", "committed_at", "recorded_at", "updated_at",
  ]);
  assert.deepEqual(columns("session_retro_corrections"), ["session_id", "observed_at"]);
  assert.deepEqual(columns("retro_outcome_reports"), [
    "id", "task_id", "episode_key", "session_id", "reporter_task_id", "review_id", "result", "commits", "lessons",
    "outcome_id", "reported_at", "attached_at", "retired_at", "updated_at",
  ]);
  const indexes = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('task_outcomes', 'task_outcome_lessons', 'session_retro_corrections', 'retro_outcome_reports') AND name LIKE 'idx_%'").all() as Array<{ name: string }>)
    .map((r) => r.name).sort();
  assert.deepEqual(indexes, [
    "idx_retro_outcome_reports_outcome", "idx_retro_outcome_reports_unattached",
    "idx_session_retro_corrections_observed",
    "idx_task_outcome_lessons_repo_updated", "idx_task_outcome_lessons_updated",
    "idx_task_outcomes_repo_completed", "idx_task_outcomes_task", "idx_task_outcomes_updated",
  ]);
});

const insert = (values: Record<string, string | number | null>) => {
  const row = {
    id: "o-1", task_id: "t-1", completed_at: 1, repo_root: "/r", task_title: "T", task_kind: "ship",
    outcome: "no-lesson", reason: "clean", recorded_at: 1, updated_at: 1, ...values,
  };
  const names = Object.keys(row);
  return openDb().prepare(`INSERT INTO task_outcomes (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
};

test("task_outcomes enforces one row per completion and the outcome/reason pairing", () => {
  openDb().exec("DELETE FROM task_outcomes");
  insert({});
  assert.throws(() => insert({ id: "o-2" }), /UNIQUE/);
  insert({ id: "o-3", completed_at: 2 }); // the same task's second completion
  assert.throws(() => insert({ id: "o-4", completed_at: 3, outcome: null }), /CHECK/); // null needs retro-pending
  assert.throws(() => insert({ id: "o-5", completed_at: 4, reason: "retro-pending" }), /CHECK/); // pending needs null
  insert({ id: "o-6", completed_at: 5, outcome: null, reason: "retro-pending" });
  assert.throws(() => insert({ id: "o-7", completed_at: 6, outcome: "maybe" }), /CHECK/);
  assert.throws(() => insert({ id: "o-8", completed_at: 7, origin_surface: "dashboard" }), /CHECK/);
  openDb().exec("DELETE FROM task_outcomes");
});

test("task_outcome_lessons keys on (outcome_id, repo_root, path), checks change and state, and refuses an orphan", () => {
  insert({});
  const add = (values: Record<string, string | number>) => {
    const row = { outcome_id: "o-1", repo_root: "/r", path: ".agents/memory/a.md", change: "added", commit_sha: "c",
      review_id: "rv", state: "committed", recorded_at: 1, updated_at: 1, ...values };
    const names = Object.keys(row);
    return openDb().prepare(`INSERT INTO task_outcome_lessons (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  add({});
  assert.throws(() => add({}), /UNIQUE|PRIMARY/);
  assert.throws(() => add({ path: "b.md", change: "renamed" }), /CHECK/);
  assert.throws(() => add({ path: "c.md", state: "merged" }), /CHECK/);
  // The foreign key: a lesson always names an outcome row that exists.
  assert.throws(() => add({ outcome_id: "no-such-outcome" }), /FOREIGN KEY/);
  openDb().exec("DELETE FROM task_outcome_lessons");
  openDb().exec("DELETE FROM task_outcomes");
});

test("retro_outcome_reports allows one waiting report per target and one report per outcome row", () => {
  insert({});
  const report = (values: Record<string, string | number | null>) => {
    const row = { id: "r-1", task_id: "t-1", episode_key: "none", session_id: "s", reporter_task_id: "t-1",
      result: "nothing-to-propose", reported_at: 1, updated_at: 1, ...values };
    const names = Object.keys(row);
    return openDb().prepare(`INSERT INTO retro_outcome_reports (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  report({});
  assert.throws(() => report({ id: "r-2" }), /UNIQUE/, "a second waiting report for the same target");
  report({ id: "r-3", episode_key: "ep-other" });
  report({ id: "r-4", outcome_id: "o-1", attached_at: 2 }); // attached: the waiting index does not apply
  assert.throws(() => report({ id: "r-5", episode_key: "ep-5", outcome_id: "o-1", attached_at: 2 }), /UNIQUE/, "a second report for one row");
  assert.throws(() => report({ id: "r-6", episode_key: "ep-6", result: "maybe" }), /CHECK/);
  assert.throws(() => report({ id: "r-7", episode_key: "ep-7", outcome_id: "o-1" }), /CHECK/, "attached needs attached_at");
  assert.throws(() => report({ id: "r-8", episode_key: "ep-8", outcome_id: "no-such-outcome", attached_at: 2 }), /FOREIGN KEY/);
  // A retired report is out of the waiting index, so its target can take a new one; it is never attached.
  openDb().prepare("UPDATE retro_outcome_reports SET retired_at = 3 WHERE id = 'r-1'").run();
  report({ id: "r-9" });
  assert.throws(() => openDb().prepare("UPDATE retro_outcome_reports SET retired_at = 3 WHERE id = 'r-4'").run(), /CHECK/, "attached and retired");
  openDb().exec("DELETE FROM retro_outcome_reports");
  openDb().exec("DELETE FROM task_outcomes");
});

const ledgerSchema = () =>
  openDb().prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name IN ('task_outcomes', 'task_outcome_lessons', 'session_retro_corrections', 'retro_outcome_reports') ORDER BY name`).all();

test("reopening an upgraded database is idempotent and keeps its rows", () => {
  insert({ id: "o-kept" });
  const before = ledgerSchema();
  closeDb();
  assert.deepEqual(ledgerSchema(), before);
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM task_outcomes").get() as { n: number }).n, 1);
  openDb().exec("DELETE FROM task_outcomes");
});

test("a fresh database creates the same tables and indexes", () => {
  const upgraded = ledgerSchema();
  // Same state home, no database file: the next open creates every table from nothing.
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(home, `harness.db${suffix}`), { force: true });
  assert.deepEqual(ledgerSchema(), upgraded);
  assert.equal((openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 126);
});
