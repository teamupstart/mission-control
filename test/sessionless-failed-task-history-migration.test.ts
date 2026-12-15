import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-sessionless-history-migration-");
process.env.MISSION_HOME = home;

const { closeDb, databaseMigratedOnOpen, openDb, sessionlessFailedTaskPage } = await import("../src/server/db.ts");

test("schema 153 gets a recovery copy before the sessionless failed-task index is installed", (t) => {
  t.after(closeDb);
  openDb().exec(`
    DROP INDEX idx_tasks_sessionless_failed_history;
    INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
    VALUES ('retained-scout', 'Retained scout', '', 'scout', 'claude', '/repo', 'failed', 1, 1);
    PRAGMA user_version = 153;
  `);
  closeDb();

  const indexSql = "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_tasks_sessionless_failed_history'";
  const upgraded = openDb();
  assert.equal(databaseMigratedOnOpen(), true);
  assert.ok(upgraded.prepare(indexSql).get());
  assert.equal(sessionlessFailedTaskPage(null).tasks[0]?.id, "retained-scout");

  const directory = join(home, "backups", "database");
  const backups = () => existsSync(directory) ? readdirSync(directory).filter((name) => name.startsWith("pre-migration-")) : [];
  const before = backups();
  assert.equal(before.length, 1);
  using recovery = new DatabaseSync(join(directory, before[0]!), { readOnly: true });
  assert.equal(recovery.prepare("PRAGMA user_version").get()?.user_version, 153);
  assert.equal(recovery.prepare(indexSql).get(), undefined);
  assert.ok(recovery.prepare("SELECT 1 FROM tasks WHERE id = 'retained-scout'").get());

  closeDb();
  openDb();
  assert.equal(databaseMigratedOnOpen(), false);
  assert.deepEqual(backups(), before);
});
