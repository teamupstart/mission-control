import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Same-session stacked pull requests add a table, so they are a schema version of their own: a
// database written at the previous version gets a pre-migration recovery point before the table
// is created.

const home = tempDir("mission-stacked-session-prs-schema-version-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

test("a version-110 database gets a recovery point before the sibling pull request table is created", () => {
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 111);
  const backupRoot = join(home, "backups", "database");
  const db = openDb();
  db.exec("DROP TABLE work_episode_sibling_prs;\nPRAGMA user_version = 110;");
  closeDb();

  const migrated = openDb();
  const backups = existsSync(backupRoot) ? readdirSync(backupRoot).filter((name) => name.startsWith("pre-migration-")) : [];
  assert.equal(backups.length, 1, "the upgrade from 110 captures one recovery point");
  const recovery = new DatabaseSync(join(backupRoot, backups[0]!), { readOnly: true });
  try {
    assert.equal(Number((recovery.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 110);
    assert.equal(hasTable(recovery, "work_episode_sibling_prs"), false, "the recovery point predates the table");
  } finally {
    recovery.close();
  }
  assert.equal(Number((migrated.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), CURRENT_DATABASE_SCHEMA_VERSION);
  assert.equal(hasTable(migrated, "work_episode_sibling_prs"), true);
  assert.equal(Number((migrated.prepare("SELECT COUNT(*) AS n FROM work_episode_sibling_prs").get() as { n: number }).n), 0);
});
