import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: an embedded session is the one kind of session the OS cannot rebuild.
// Its row is the ONLY record that its harness-native thread id, its checkout and the task it
// is running belong together, so a schema that does not reach an existing database is a
// feature that works on a fresh install and loses every session on an upgraded one.
//
// The database here is deliberately an UPGRADED one, seeded the way `schedule-db.test.ts`
// seeds its own and for the same reason: a fresh-schema test would pass with the whole
// `turn_in_progress` migration deleted. The seed has the SDK table as it existed before
// automatic continuation, so the test proves an operator's existing rows receive the new
// column rather than only proving a fresh install does.
//
// The second half is the persisted-enum doctrine: a status this build cannot read must come
// back `null`, never the nearest thing we do know, and the restore sweep must leave such a
// row alone rather than failing a session a newer daemon could resume.

const home = tempDir("mission-sdk-db-");
// MISSION_HOME *is* the state dir, so the db lands at <home>/harness.db - the file db.ts
// opens below. Set before importing anything that resolves it.
process.env.MISSION_HOME = home;

/** A database that predates interrupted-turn recovery: an SDK row, without its new bit. */
function seedPreFeatureDb(): void {
  const raw = new DatabaseSync(join(home, "harness.db"));
  raw.exec(`
    CREATE TABLE IF NOT EXISTS app_config (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sdk_sessions (
      id                TEXT PRIMARY KEY NOT NULL,
      agent             TEXT NOT NULL,
      agent_session_id  TEXT,
      cwd               TEXT NOT NULL,
      task_id           TEXT,
      model             TEXT,
      effort            TEXT,
      permission_mode   TEXT,
      status            TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
  `);
  raw.prepare(`INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)`).run(
    "ui",
    "{}",
    1,
  );
  raw.prepare(
    `INSERT INTO sdk_sessions
       (id, agent, agent_session_id, cwd, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("sdk:pre-continuation", "claude", "agent-old", "/wt/old", "exited", 1, 1);
  raw.close();
}

seedPreFeatureDb();

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const {
  SDK_SESSION_STATUSES,
  getSdkSession,
  getSdkSessionRemoteControl,
  listSdkSessions,
  recordSdkSessionBinding,
  sdkSessionIsLive,
  setSdkSessionDisplayName,
  setSdkSessionStatus,
  upsertSdkSession,
} = await import("../src/server/sdk/store.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const db = openDb();

test("the table reaches a database that already had rows", () => {
  const cols = db.prepare(`PRAGMA table_info(sdk_sessions)`).all() as Array<{
    name: string;
    notnull: number;
  }>;
  assert.deepEqual(
    cols.map((c) => c.name),
    [
      "id",
      "agent",
      "agent_session_id",
      "cwd",
      "task_id",
      "model",
      "effort",
      "permission_mode",
      "status",
      "created_at",
      "updated_at",
      // ALTER TABLE appends on an upgraded database; store reads name columns explicitly.
      "turn_in_progress",
      "display_name",
      "recovery_process_json",
      "resident_compaction_token_limit",
      "context_fixed_tokens",
      "context_request_recorded",
      "advisor_model",
      "resume_deferrals",
      "extra_dirs_json",
      "remote_control_wanted", "remote_control_bridge_id", "remote_control_url", "remote_control_changed_at",
      "ended_unexpectedly_at",
      "driver_instance", "observed_boot", "retired_child_earliest", "retired_child_latest", "retired_owner_json", "runtime_closed_at", "tracked_child_daemon",
    ],
  );
  // The id is the registry's map key as well as this primary key, which is what lets a
  // restored row register the same card instead of a second one. On a non-STRICT rowid table
  // SQLite does not imply NOT NULL from PRIMARY KEY, so it is declared - the same reason
  // every TEXT PRIMARY KEY in the ensemble family says it out loud.
  const notNull = new Set(cols.filter((c) => c.notnull === 1).map((c) => c.name));
  for (const required of ["id", "agent", "cwd", "status", "created_at", "updated_at"]) {
    assert.ok(notNull.has(required), `${required} must be NOT NULL`);
  }
  // The pre-feature row survived: this is an upgrade, not a rebuild.
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM app_config`).get() as { n: number }).n,
    1,
  );
  assert.equal(getSdkSession("sdk:pre-continuation")?.turnInProgress, false);
  assert.equal(getSdkSession("sdk:pre-continuation")?.extraDirs, undefined);
  // Remote Control defaults off on a row written before it existed: nothing reattaches.
  assert.deepEqual(getSdkSessionRemoteControl("sdk:pre-continuation"), { wanted: false, bridgeId: null, url: null, changedAt: null });
  // Null, not "": a row written before the column existed was named by derivation, and that is
  // exactly what null means here - so an upgraded database keeps deriving rather than coming
  // back with every card blank-titled.
  assert.equal(getSdkSession("sdk:pre-continuation")?.displayName, null);
  assert.equal(getSdkSession("sdk:pre-continuation")?.residentCompactionTokenLimit, undefined,
    "upgrading an old session does not invent a measured native compaction limit");
});

test("SDK child records retain only unresolved children before adoption, across replacement and after a driver receipt", async () => {
  const {createSdkChildOwner} = await import("../src/server/sdk/child-lifetime.ts");
  const {recordSdkRuntimeClosed} = await import("../src/server/sdk/store.ts");
  const id = "sdk:many-children";
  const owner = createSdkChildOwner(id);
  const abandoned = createSdkChildOwner(id);
  abandoned.record(process.pid)();
  owner.record(process.pid)();
  const rows = () => db.prepare("SELECT driver_instance FROM sdk_child_lifetimes WHERE session_id=? ORDER BY id").all(id).map(row => row.driver_instance);
  assert.deepEqual(rows(), [], "a failed launch leaves no closed records");
  const write = {id, agent: "claude" as const, agentSessionId: null,
    cwd: home, taskId: null, model: null, effort: null, permissionMode: null, status: "running" as const, turnInProgress: false};
  upsertSdkSession({...write, driverInstance: owner.driverInstance, trackedChildDaemon: owner.trackedChildDaemon});
  assert.equal(db.prepare("SELECT tracked_child_daemon FROM sdk_sessions WHERE id=?").get(id)?.tracked_child_daemon, owner.trackedChildDaemon);
  assert.ok(owner.trackedChildDaemon);
  const lateClose = owner.record(process.pid);
  for (let i = 0; i < 4; i++) owner.record(process.pid)();
  assert.deepEqual(rows(), [owner.driverInstance]);
  const replacement = createSdkChildOwner(id);
  upsertSdkSession({...write, driverInstance: replacement.driverInstance});
  const replacementClose = replacement.record(process.pid);
  recordSdkRuntimeClosed(id, owner.driverInstance);
  assert.deepEqual(rows(), [owner.driverInstance, replacement.driverInstance]);
  lateClose();
  assert.deepEqual(rows(), [replacement.driverInstance]);
  recordSdkRuntimeClosed(id, replacement.driverInstance);
  assert.deepEqual(rows(), [replacement.driverInstance]);
  replacementClose();
  assert.deepEqual(rows(), []);
});

test("a row round-trips, and the id is upserted rather than duplicated", () => {
  upsertSdkSession(
    {
      id: "sdk:aaa",
      agent: "claude",
      agentSessionId: null,
      cwd: "/wt/one",
      taskId: "task-1",
      model: "claude-opus-5",
      effort: "high",
      permissionMode: "auto",
      status: "starting",
      turnInProgress: true,
    },
    5_000,
  );
  const row = getSdkSession("sdk:aaa");
  assert.equal(row?.agent, "claude");
  assert.equal(row?.taskId, "task-1");
  assert.equal(row?.effort, "high");
  assert.equal(row?.permissionMode, "auto");
  assert.equal(row?.status, "starting");
  assert.equal(row?.turnInProgress, true);
  assert.equal(row?.createdAt, 5_000);

  recordSdkSessionBinding("sdk:aaa", "agent-xyz", "actual-model", 6_000);
  assert.equal(getSdkSession("sdk:aaa")?.agentSessionId, "agent-xyz");
  assert.equal(getSdkSession("sdk:aaa")?.model, "claude-opus-5", "binding does not replace an explicit launch selection");
  assert.equal(getSdkSession("sdk:aaa")?.status, "running");

  // A resume after a restart is the SAME session continuing, so it must land on the same
  // row - two rows for one conversation would give the next restart two things to resume.
  upsertSdkSession(
    {
      id: "sdk:aaa",
      agent: "claude",
      agentSessionId: "agent-xyz",
      cwd: "/wt/one",
      taskId: "task-1",
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    },
    7_000,
  );
  assert.equal(listSdkSessions().filter((r) => r.id === "sdk:aaa").length, 1);
  assert.equal(getSdkSession("sdk:aaa")?.createdAt, 5_000, "created_at is not rewritten");
});

test("an operator's rename is written down, and a relaunch upsert does not erase it", () => {
  upsertSdkSession(
    {
      id: "sdk:named",
      agent: "claude",
      agentSessionId: null,
      cwd: "/wt/named",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "starting",
      turnInProgress: false,
    },
    1_000,
  );
  assert.equal(getSdkSession("sdk:named")?.displayName, null, "a launch names nothing");

  assert.equal(setSdkSessionDisplayName("sdk:named", "  by hand  ", 2_000), true);
  assert.equal(getSdkSession("sdk:named")?.displayName, "by hand", "trimmed by the store");

  // THE restart case. `upsertSdkSession` is the launch/relaunch statement and an adopt on
  // startup runs it again, so a name carried inside it would have to be re-supplied by every
  // restore path - and forgetting once is a rename silently reverting to the task title. The
  // column is owned by its own writer precisely so this upsert cannot touch it.
  upsertSdkSession(
    {
      id: "sdk:named",
      agent: "claude",
      agentSessionId: "agent-named",
      cwd: "/wt/named",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    },
    3_000,
  );
  assert.equal(getSdkSession("sdk:named")?.displayName, "by hand");
});

test("a blank rename is refused rather than persisted as an empty heading", () => {
  assert.equal(setSdkSessionDisplayName("sdk:named", "   ", 4_000), false);
  assert.equal(getSdkSession("sdk:named")?.displayName, "by hand", "the old name still stands");
});

test("renaming a session with no row reports that it wrote nothing", () => {
  // The route echoes the new name onto the card only when this is true, so "no such row" has
  // to be distinguishable from success - otherwise a rename appears to land and a restart
  // silently undoes it.
  assert.equal(setSdkSessionDisplayName("sdk:missing", "whatever", 5_000), false);
});

test("a status this build cannot read is null, never the nearest known one", () => {
  // Exactly what a row written by a NEWER build looks like. It still LOADS - a session
  // nobody can see is one nobody can clean up - and reports what it could not read.
  db.prepare(
    `INSERT INTO sdk_sessions (id, agent, cwd, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("sdk:future", "claude", "/wt/future", "hibernating", 1, 1);
  const row = getSdkSession("sdk:future")!;
  assert.equal(row.status, null);
  assert.equal(row.statusRaw, "hibernating");
  // And "unreadable" is not "live": the conservative act is to leave it for a build that
  // knows what it means, not to fail a session that may still be resumable.
  assert.equal(sdkSessionIsLive(row), false);

  // Same doctrine for the agent, which is persisted from a closed list of its own.
  db.prepare(
    `INSERT INTO sdk_sessions (id, agent, cwd, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("sdk:alien", "some-new-harness", "/wt/alien", "running", 1, 1);
  assert.equal(getSdkSession("sdk:alien")?.agent, null);
});

test("the status vocabulary is what the live check is built from", () => {
  // Append-only, because these strings are in operators' databases. The point of asserting
  // the tuple is that a RENAME reads as a fresh set here rather than as a migration - and
  // that an APPEND (which is allowed, and which `suspended` was) is a deliberate edit here
  // rather than something that slipped in.
  assert.deepEqual(
    [...SDK_SESSION_STATUSES],
    ["starting", "running", "exited", "failed", "suspended", "hibernated"],
  );
  for (const status of SDK_SESSION_STATUSES) {
    upsertSdkSession(
      {
        id: `sdk:st-${status}`,
        agent: "claude",
        agentSessionId: null,
        cwd: "/wt/st",
        taskId: null,
        model: null,
        effort: null,
        permissionMode: null,
        status,
        turnInProgress: false,
      },
      1,
    );
    assert.equal(
      sdkSessionIsLive(getSdkSession(`sdk:st-${status}`)!),
      // `suspended` is live for the reason it exists: WE stopped it on the way down, and a
      // restart owes it a resume. Reading it as settled is how a clean restart reclaims the
      // worktree of work that was merely interrupted.
      // `hibernated` is NOT: only the operator's Resume brings it back (`SdkSupervisor.wake`).
      status === "starting" || status === "running" || status === "suspended",
      `${status} liveness`,
    );
  }
});

test("restore fails a row nothing can resume, and leaves an unreadable one alone", async () => {
  // `sdk:aaa` has a binding, so it would be resumable if its harness could still be
  // launched. Point it at an agent id this build does not know instead - the same shape as
  // a driver that was removed - so `restore` exercises its refusal path without this test
  // ever spawning a real agent. (`sdk:alien` from the previous case is that row.)
  setSdkSessionStatus("sdk:alien", "running", 8_000);
  await new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS).restore();
  // A row nothing can resume is FAILED, which is what makes the task it was running settle
  // visibly through the ordinary path instead of sitting `running` for ever with no session
  // anyone can see.
  assert.equal(getSdkSession("sdk:alien")?.status, "failed");
  // Untouched, for the doctrine above: this row is a newer build's business.
  assert.equal(getSdkSession("sdk:future")?.statusRaw, "hibernating");
  // And an already-settled row is not rewritten.
  assert.equal(getSdkSession("sdk:st-exited")?.status, "exited");
});

test("a restored card comes back under the name a person gave it", async () => {
  // The durable half of the rename fix. An SDK session's name is otherwise DERIVED on every
  // restore - the bound task's title, else the cwd basename - which is the right default and
  // the wrong answer for a session someone has deliberately named: a rename a restart reverts
  // is not a rename. No binding, so `restore` takes the register-then-evict path, which is
  // exactly the path that has to name the card it briefly shows.
  upsertSdkSession(
    {
      id: "sdk:restored-name",
      agent: "claude",
      agentSessionId: null,
      cwd: "/wt/some-checkout",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    },
    9_000,
  );
  setSdkSessionDisplayName("sdk:restored-name", "the name I typed", 9_100);

  const registry = new Registry();
  await new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS).restore();

  assert.equal(registry.getSession("sdk:restored-name")?.name, "the name I typed");
});

test("a restored card with no rename still derives its name from the checkout", async () => {
  // The other side of the same branch, so the fix cannot be mistaken for "always persist the
  // launch name". A dispatch refines its heuristic title with an async model call moments after
  // launching, and deriving is what lets that refinement reach the card across a restart.
  upsertSdkSession(
    {
      id: "sdk:derived-name",
      agent: "claude",
      agentSessionId: null,
      cwd: "/wt/other-checkout",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    },
    9_200,
  );

  const registry = new Registry();
  await new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS).restore();

  assert.equal(registry.getSession("sdk:derived-name")?.name, "other-checkout");
});
