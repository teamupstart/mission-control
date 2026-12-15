// Schema 152: `workflow_runs.ended_reason`. A version 151 file opens, gains only the nullable column,
// keeps its runs, and no reason is invented for a run that ended before the column existed.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-home-ended-reason-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { openDb, closeDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
const dbPath = join(home, "harness.db");

test("a schema 151 database gains a nullable ended_reason and keeps its cancelled run without one", () => {
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 152);
  openDb();
  closeDb();
  const old = new DatabaseSync(dbPath);
  old.exec("PRAGMA foreign_keys = OFF");
  old.exec("ALTER TABLE workflow_runs DROP COLUMN ended_reason");
  // A cancelled run as an older daemon left it: every required column filled, nothing else.
  const needed = (old.prepare("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>)
    .filter((c) => (c.notnull === 1 && c.dflt_value === null) || c.name === "id");
  const values = needed.map((c) => (c.name === "id" ? "old-run" : c.name === "status" ? "cancelled" : /INT|REAL/i.test(c.type) ? 1 : "x"));
  old.prepare("INSERT INTO workflow_runs (" + needed.map((c) => c.name).join(", ") + ") VALUES (" + needed.map(() => "?").join(", ") + ")").run(...values as Array<string | number>);
  old.exec("PRAGMA user_version = 151");
  old.close();

  const upgraded = openDb();
  const column = (upgraded.prepare("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string; notnull: number }>).find((c) => c.name === "ended_reason");
  assert.ok(column, "the column is added");
  assert.equal(column.notnull, 0, "and nullable");
  assert.equal((upgraded.prepare("SELECT ended_reason FROM workflow_runs WHERE id = 'old-run'").get() as { ended_reason: string | null }).ended_reason, null);
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  closeDb();
  assert.doesNotThrow(() => openDb(), "a second open changes nothing");
});
