import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { mkTask } from "./helpers/session-fixture.ts";

// Schema 169: repository setup's three tables (docs/repo-setup.md) on a fresh database and on a
// database schema 168 wrote. They arrive empty, the append-only two refuse an update or delete,
// and reopening is idempotent.

const home = tempDir("mission-repo-setup-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");

after(() => { db.closeDb(); rmSync(home, { recursive: true, force: true }); });

const TABLES = ["repo_setup_prompts", "repo_setup_tasks", "repo_setup_prs"];
const tablesOf = (d: DatabaseSync): string[] =>
  (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
const count = (d: DatabaseSync, table: string) => (d.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test("a fresh database gains the three empty tables at schema 169", () => {
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 169, "schema 169 added the repository setup tables");
  const d = new DatabaseSync(join(home, "fresh.db"));
  db.upgradeDatabaseToCurrentSchema(d);
  for (const table of TABLES) {
    assert.ok(tablesOf(d).includes(table), table);
    assert.equal(count(d, table), 0, table);
  }
  d.close();
});

test("a schema 168 database upgrades, keeps its tasks and enforces append-only rows", () => {
  const d = db.openDb();
  // A task written before the upgrade, with the fields a reader relies on.
  const before = mkTask({
    id: "task-before-169",
    title: "Fix the parser",
    intent: "Make the parser accept trailing commas.",
    status: "running",
    kind: "bugfix",
    repoRoot: "/work/parser",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_500,
  });
  db.upsertTask(before);
  const fields = (task: ReturnType<typeof db.getTask>) =>
    task && { id: task.id, title: task.title, intent: task.intent, status: task.status, kind: task.kind, repoRoot: task.repoRoot, createdAt: task.createdAt, updatedAt: task.updatedAt };
  const expected = fields(db.getTask(before.id));
  assert.ok(expected, "the task was written");
  d.exec(`
    DROP TRIGGER IF EXISTS repo_setup_tasks_no_update;
    DROP TRIGGER IF EXISTS repo_setup_tasks_no_delete;
    DROP TRIGGER IF EXISTS repo_setup_prs_no_update;
    DROP TRIGGER IF EXISTS repo_setup_prs_no_delete;
    DROP TABLE repo_setup_prompts;
    DROP TABLE repo_setup_tasks;
    DROP TABLE repo_setup_prs;
    PRAGMA user_version = 168;
  `);
  assert.equal(tablesOf(d).includes("repo_setup_tasks"), false);
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  for (const table of TABLES) assert.ok(tablesOf(upgraded).includes(table), table);
  assert.deepEqual(fields(db.getTask(before.id)), expected, "the existing task survived the upgrade unchanged");
  assert.equal(count(upgraded, "repo_setup_tasks"), 0, "the upgrade records no existing task as a setup task");
  upgraded.prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES ('t1', '/r', 1)").run();
  upgraded.prepare("INSERT INTO repo_setup_prs (task_id, pr_url, recorded_at) VALUES ('t1', 'https://github.com/o/r/pull/1', 1)").run();
  assert.throws(() => upgraded.prepare("UPDATE repo_setup_tasks SET repo_root = '/other'").run(), /append-only/);
  assert.throws(() => upgraded.prepare("DELETE FROM repo_setup_prs").run(), /append-only/);

  db.closeDb();
  const reopened = db.openDb();
  assert.equal((reopened.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.equal(count(reopened, "repo_setup_tasks"), 1, "reopening keeps the rows");
  assert.deepEqual(fields(db.getTask(before.id)), expected, "and the existing task, still unchanged");
  // Deleting it after the upgrade reads the new tables (deleteTask's setup-task URL copy) and
  // saves nothing for a task that never was a setup task.
  assert.equal(db.deleteTask(before.id), true);
  assert.equal(count(reopened, "repo_setup_prs"), 1, "only the setup task's saved URL is there");
});
