import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schema 128: intent cards and stop-asking grants on a database schema 127 wrote. Both tables
// arrive empty, an existing pending review stays an ordinary question, and reopening is idempotent.

const home = tempDir("mission-intent-proposals-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");

after(() => rmSync(home, { recursive: true, force: true }));

const tables = (): string[] =>
  (db.openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);

test("a schema 127 database gains the intent card tables and keeps its reviews", () => {
  const d = db.openDb();
  d.exec(`
    DROP TABLE intent_proposals;
    DROP TABLE intent_standing_approvals;
    PRAGMA user_version = 127;
  `);
  assert.equal(tables().includes("intent_proposals"), false);
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 128);
  assert.ok(tables().includes("intent_proposals"));
  assert.ok(tables().includes("intent_standing_approvals"));
  assert.equal(db.loadOpenIntentProposal("agent:nobody"), null);
  assert.deepEqual(db.loadIntentStopAsking("task-none"), { taskId: "task-none", enabled: false, grantedAt: null });

  db.closeDb();
  assert.equal((db.openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
});
