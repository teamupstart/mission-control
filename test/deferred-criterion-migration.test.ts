import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

test("the version 165 recovery point predates the deferred criteria table", async (t) => {
  const home = tempDir("mission-deferred-migration-");
  process.env.MISSION_HOME = home;
  const { openDb, closeDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
  t.after(closeDb);
  openDb().exec("DROP TABLE workflow_deferred_criteria; PRAGMA user_version = 165");
  closeDb();

  const migrated = openDb();
  const table = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_deferred_criteria'";
  assert.ok(migrated.prepare(table).get());
  assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  const backups = join(home, "backups", "database");
  const files = readdirSync(backups).filter(name => name.startsWith("pre-migration-"));
  assert.equal(files.length, 1);
  const snapshot = new DatabaseSync(join(backups, files[0]!), { readOnly: true });
  try {
    assert.equal(snapshot.prepare("PRAGMA user_version").get()?.user_version, 165);
    assert.equal(snapshot.prepare(table).get(), undefined);
  } finally {
    snapshot.close();
  }
});
