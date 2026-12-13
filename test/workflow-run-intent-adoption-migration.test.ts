import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schema 132: run intent adoptions on a database schema 131 wrote. The table arrives empty, an
// existing run reads exactly as before, and reopening is idempotent.

const home = tempDir("mission-run-intent-adoption-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const tables = (): string[] =>
  (db.openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);

test("a schema 131 database gains the empty run intent adoption table", () => {
  const d = db.openDb();
  d.exec(`
    DROP TABLE workflow_run_intent_adoptions;
    PRAGMA user_version = 131;
  `);
  assert.equal(tables().includes("workflow_run_intent_adoptions"), false);
  db.closeDb();

  const upgraded = db.openDb();
  // Later schemas build on this one: it upgrades all the way to the current version.
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 132);
  assert.ok(tables().includes("workflow_run_intent_adoptions"));
  assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM workflow_run_intent_adoptions").get() as { n: number }).n, 0);
  assert.deepEqual(new WorkflowStore().listRunIntentAdoptions("run-none"), []);

  db.closeDb();
  assert.equal((db.openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
});
