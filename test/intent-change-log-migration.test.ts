import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schema 127: the intent change log and its three nullable columns on a database the previous
// release wrote. No backfill: an old Goal opens with no history and no operator confirmation.

const home = tempDir("mission-intent-change-log-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const columns = (table: string): string[] =>
  (db.openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

test("a schema 126 database gains the change log and the new columns, and keeps its Goals", () => {
  // Build what the previous release left: today's tables without schema 127's additions.
  const d = db.openDb();
  d.exec(`
    DROP TABLE session_intent_changes;
    ALTER TABLE session_goals DROP COLUMN operator_confirmed_at;
    ALTER TABLE session_goals DROP COLUMN operator_confirmed_version;
    ALTER TABLE tasks DROP COLUMN intent_edited_at;
    PRAGMA user_version = 126;
  `);
  d.prepare(`INSERT INTO session_goals (note_key, text, source, updated_at, objective, objective_version)
    VALUES (?, ?, ?, ?, ?, ?)`).run("agent:old", "An old goal", "model", 1_000, "An old goal", 3);
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 127, "schema 127 added the intent change log");
  assert.ok(columns("session_intent_changes").includes("origin"));
  assert.ok(columns("session_goals").includes("operator_confirmed_at"));
  assert.ok(columns("session_goals").includes("operator_confirmed_version"));
  assert.ok(columns("tasks").includes("intent_edited_at"));

  const goal = db.loadSessionGoals().find((g) => g.noteKey === "agent:old");
  assert.equal(goal?.objective, "An old goal");
  assert.equal(goal?.objectiveVersion, 3);
  assert.equal(goal?.operatorConfirmedAt, undefined);
  assert.equal(goal?.operatorConfirmedVersion, undefined);
  assert.deepEqual(db.loadSessionIntentChanges("agent:old"), [], "no backfill: History says so");

  // Reopening is idempotent.
  db.closeDb();
  assert.equal((db.openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
});
