import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schema 135: a system resident's overrides, its supervision row and the single-live-run slot, on
// a database schema 134 wrote. The tables arrive empty, an existing run keeps no slot (no existing
// row is a system resident's), and reopening is idempotent.

const home = tempDir("mission-copilot-system-resident-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const store = await import("../src/server/residents/store.ts");
const { residentLaunchInput } = await import("../src/shared/residents.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const tables = (): string[] =>
  (db.openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
const columns = (table: string): string[] =>
  (db.openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
const indexes = (): string[] =>
  (db.openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((i) => i.name);

test("a schema 134 database gains the empty override and supervision tables and the live-run slot", () => {
  const d = db.openDb();
  // An existing run, written before the slot existed.
  assert.deepEqual(store.reserveResidentRun({
    id: "old-run", profileId: "operator-profile", profileRevision: 1, taskId: "old-task", launchRequestId: "old",
    launchInput: residentLaunchInput(null, ""), repoSpelling: "", persona: null, runInstructions: "", at: 1,
  }), { reserved: true });
  d.exec(`
    DROP INDEX idx_resident_runs_system_live_slot;
    ALTER TABLE resident_runs DROP COLUMN system_live_slot;
    DROP TABLE resident_profile_overrides;
    DROP TABLE system_resident_supervision;
    PRAGMA user_version = 134;
  `);
  assert.equal(columns("resident_runs").includes("system_live_slot"), false);
  db.closeDb();

  const upgraded = db.openDb();
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 135);
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(tables().includes("resident_profile_overrides"));
  assert.ok(tables().includes("system_resident_supervision"));
  assert.ok(columns("resident_runs").includes("system_live_slot"));
  assert.ok(indexes().includes("idx_resident_runs_system_live_slot"));
  assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM resident_profile_overrides").get() as { n: number }).n, 0);
  assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM system_resident_supervision").get() as { n: number }).n, 0);
  // The existing run reads as before and holds no slot.
  assert.deepEqual(
    { ...(upgraded.prepare("SELECT profile_id, launch_request_id, system_live_slot FROM resident_runs WHERE id = 'old-run'").get() as object) },
    { profile_id: "operator-profile", launch_request_id: "old", system_live_slot: null },
  );

  // The partial unique index holds one open run per slot and ignores every run without one.
  const reserve = (id: string, slot: string | null) => store.reserveResidentRun({
    id, profileId: slot ?? "operator-profile", profileRevision: 1, taskId: `task-${id}`, launchRequestId: id,
    launchInput: residentLaunchInput(null, ""), repoSpelling: "", persona: null, runInstructions: "", at: 2, systemLiveSlot: slot,
  });
  assert.deepEqual(reserve("plain-a", null), { reserved: true });
  assert.deepEqual(reserve("plain-b", null), { reserved: true });
  assert.deepEqual(reserve("system-a", "builtin:copilot"), { reserved: true });
  assert.deepEqual(reserve("system-b", "builtin:copilot"), { reserved: false, systemLive: "system-a" });

  db.closeDb();
  const reopened = db.openDb();
  assert.equal((reopened.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(columns("resident_runs").includes("system_live_slot"));
});

test("schema 158 supervision keeps its run and gains a nullable shutdown target", () => {
  const d = db.openDb();
  d.exec(`
    ALTER TABLE system_resident_supervision DROP COLUMN closing_session_id;
    INSERT INTO system_resident_supervision (profile_id, run_id, updated_at) VALUES ('builtin:copilot', 'previous', 1);
    PRAGMA user_version = 158;
  `);
  db.closeDb();
  const upgraded = db.openDb();
  assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(tables().includes("gemini_recovery_note_evidence"));
  const row = upgraded.prepare("SELECT run_id, closing_session_id FROM system_resident_supervision WHERE profile_id = 'builtin:copilot'").get();
  assert.equal(row?.run_id, "previous");
  assert.equal(row?.closing_session_id, null);
});
