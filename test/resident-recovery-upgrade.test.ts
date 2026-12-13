import { after, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Residents an older build stranded in Session history - episode recoverable, task still
// running - are exactly what recovery exists to clear, but no older build recorded that their
// end was unexpected. The upgrade that adds the mark backfills it for them, and for nothing else.

const home = tempDir("mission-resident-recovery-upgrade-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { CURRENT_DATABASE_SCHEMA_VERSION, openDb, closeDb, upsertTask } = await import("../src/server/db.ts");
const { upsertSdkSession, sdkSessionEndedUnexpectedly } = await import("../src/server/sdk/store.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");

function seed(id: string, kind: "resident" | "ship", taskStatus: "running" | "done", episodeState: string, disposition: string | null = null) {
  upsertTask(mkTask({ id: `${id}-task`, kind, status: taskStatus, sessionId: id }));
  upsertSdkSession({ id, agent: "claude", agentSessionId: `${id}-conversation`, cwd: "/wt", taskId: `${id}-task`,
    extraDirs: [], model: null, effort: null, permissionMode: null, status: "exited", turnInProgress: false });
  openDb().prepare(`INSERT INTO managed_episodes(id,session_id,task_id,source,name,grants,attachments,provenance,state,disposition)
    VALUES (?,?,?,?,?,'[]','[]','task',?,?)`).run(`${id}-episode`, id, `${id}-task`, JSON.stringify({ runtime: "sdk" }), id,
    episodeState, disposition);
}

test("the upgrade marks residents an older build left recoverable, and nothing else", () => {
  openDb();
  seed("sdk:stranded-resident", "resident", "running", "recoverable");
  seed("sdk:stranded-ship", "ship", "running", "recoverable");
  seed("sdk:completed-resident", "resident", "done", "ending", "Ended without shipping");
  seed("sdk:live-resident", "resident", "running", "live");
  closeDb();
  // The database as an older build left it: no column, so no record of how anything ended.
  const raw = new DatabaseSync(join(home, "harness.db"));
  raw.exec("ALTER TABLE sdk_sessions DROP COLUMN ended_unexpectedly_at; PRAGMA user_version = 132;");
  raw.close();

  const upgraded = openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.equal(sdkSessionEndedUnexpectedly("sdk:stranded-resident"), true);
  assert.equal(sdkSessionEndedUnexpectedly("sdk:stranded-ship"), false, "a task that may ship keeps Session history");
  assert.equal(sdkSessionEndedUnexpectedly("sdk:completed-resident"), false);
  assert.equal(sdkSessionEndedUnexpectedly("sdk:live-resident"), false);

  // Backfilled once, on the upgrade itself: a later open marks no newly recoverable episode.
  seed("sdk:later-resident", "resident", "running", "recoverable");
  closeDb();
  openDb();
  assert.equal(sdkSessionEndedUnexpectedly("sdk:later-resident"), false);
});
