import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import {
  WORK_STREAM_ARCHIVED_NAME_GUIDANCE,
  WORK_STREAM_COLORS,
  WORK_STREAM_COLOR_IDS,
  WORK_STREAM_COLOR_NAMES,
  WORK_STREAM_NAME_MAX,
  WORK_STREAM_PALETTE,
  encodeWorkStreamId,
  isWorkStreamColor,
  isWorkStreamId,
  shouldAutoReopenWorkStream,
  validateWorkStreamName,
  workStreamColorId,
  workStreamColorLabel,
  workStreamCompletionReadiness,
} from "../src/shared/work-stream.ts";
import { tempDir } from "./temp-root.mjs";
import { withoutCostSummary } from "./helpers/without-cost-summary.ts";

const home = tempDir("mission-work-stream-db-");
process.env.MISSION_HOME = join(home, "state");

const db = await import("../src/server/db.ts");
const { mintWorkStreamId, insertWorkStreamRow, getWorkStreamRow } = await import("../src/server/work-streams/store.ts");
const { withCurrentAnnotation } = await import("../src/server/tasks.ts");
const {
  BulkUpdateTasksSchema,
  DispatchSchema,
  McpTaskConfigurationSchema,
  McpUpdateTaskSchema,
  TASK_ANNOTATION_FIELDS,
  UpdateTaskSchema,
} = await import("../src/shared/protocol.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

function freshDb(): DatabaseSync {
  const path = join(home, `ws-${Math.random().toString(36).slice(2)}.db`);
  return new DatabaseSync(path);
}

test("work stream id encoding, validation, 18-color palette, and name rules", () => {
  // Repository palette stays unchanged at 6 colors so existing repo hashes never shift.
  assert.equal(REPO_PALETTE.length, 6);
  assert.deepEqual(REPO_PALETTE, [
    "#e0714a",
    "#b9c33a",
    "#19b3b8",
    "#7b7ef0",
    "#cc66e0",
    "#ee6392",
  ]);

  // Work streams offer at least 18 distinct named colors and preserve every original color.
  assert.ok(WORK_STREAM_COLORS.length >= 18, `expected >= 18 colors, got ${WORK_STREAM_COLORS.length}`);
  assert.equal(WORK_STREAM_PALETTE.length, WORK_STREAM_COLORS.length);
  assert.equal(WORK_STREAM_COLORS[0], REPO_PALETTE[0], "default color remains Coral");
  assert.equal(new Set(WORK_STREAM_COLORS).size, WORK_STREAM_COLORS.length, "colors must be unique");
  assert.equal(
    new Set(WORK_STREAM_PALETTE.map((entry) => entry.id)).size,
    WORK_STREAM_PALETTE.length,
    "color ids must be unique",
  );
  assert.equal(
    new Set(WORK_STREAM_PALETTE.map((entry) => entry.name.toLowerCase())).size,
    WORK_STREAM_PALETTE.length,
    "color names must be unique",
  );

  for (const color of REPO_PALETTE) {
    assert.equal(isWorkStreamColor(color), true, `legacy color ${color} must stay valid`);
  }
  for (const entry of WORK_STREAM_PALETTE) {
    assert.equal(isWorkStreamColor(entry.color), true);
    assert.equal(WORK_STREAM_COLOR_NAMES[entry.color], entry.name);
    assert.equal(workStreamColorLabel(entry.color), entry.name);
    assert.notEqual(entry.name, entry.color, "name must be human-readable, not raw hex");
    assert.equal(WORK_STREAM_COLOR_IDS[entry.color], entry.id);
    assert.equal(workStreamColorId(entry.color), entry.id);
  }
  assert.equal(isWorkStreamColor("#000000"), false);
  assert.equal(workStreamColorId("#000000"), null);
  for (const inherited of ["toString", "valueOf", "constructor", "__proto__"]) {
    assert.equal(workStreamColorId(inherited), null, `inherited key ${inherited} must return null`);
    assert.equal(workStreamColorLabel(inherited), inherited, `inherited key ${inherited} must fall back to input`);
  }

  const deterministic = encodeWorkStreamId(1_700_000_000_000, new Uint8Array(10).fill(0x5a));
  assert.ok(isWorkStreamId(deterministic));
  assert.equal(deterministic.startsWith("ws_"), true);
  assert.equal(deterministic.length, 29);

  const minted = mintWorkStreamId();
  assert.ok(isWorkStreamId(minted));
  assert.equal(isWorkStreamId("wu_01ARZ3NDEKTSV4RRFFQ69G5FAV"), false);
  assert.equal(isWorkStreamId("ws_short"), false);
  assert.equal(isWorkStreamId(null), false);

  // Name validation
  assert.deepEqual(validateWorkStreamName("  Payments v2  "), {
    ok: true,
    name: "Payments v2",
    nameKey: "payments v2",
  });
  assert.equal(validateWorkStreamName("   ").ok, false);
  assert.equal(validateWorkStreamName("a".repeat(WORK_STREAM_NAME_MAX)).ok, true);
  assert.equal(validateWorkStreamName("a".repeat(WORK_STREAM_NAME_MAX + 1)).ok, false);
  assert.equal(validateWorkStreamName("Line 1\nLine 2").ok, false);
  for (const reserved of ["Default", "default", "  DEFAULT  "]) {
    const res = validateWorkStreamName(reserved);
    assert.equal(res.ok, false);
    assert.match(res.error, /Default/i);
  }
  assert.match(WORK_STREAM_ARCHIVED_NAME_GUIDANCE, /Reopen it or choose another name/);
});

test("readiness predicate covers every row of section 3 and distinguishes running vs dispatching", () => {
  // Running, dispatching, hibernated block with explicit breakdown
  const blockedAll = workStreamCompletionReadiness({
    running: 2,
    dispatching: 1,
    hibernated: 3,
    backlog: 4,
    done: 1,
    failed: 0,
    cancelled: 0,
    openSessions: 2,
  });
  assert.equal(blockedAll.ready, false);
  assert.equal(blockedAll.reason, "2 running, 1 dispatching, 3 hibernated");

  const blockedRunningHib = workStreamCompletionReadiness({
    running: 2,
    dispatching: 0,
    hibernated: 1,
    backlog: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    openSessions: 0,
  });
  assert.equal(blockedRunningHib.ready, false);
  assert.equal(blockedRunningHib.reason, "2 running, 1 hibernated");

  // Backlog only -> ready with mandatory backlog choice
  const backlogOnly = workStreamCompletionReadiness({
    running: 0,
    dispatching: 0,
    hibernated: 0,
    backlog: 2,
    done: 5,
    failed: 1,
    cancelled: 1,
    openSessions: 0,
  });
  assert.deepEqual(backlogOnly, {
    ready: true,
    needsBacklogChoice: true,
    backlogCount: 2,
    openSessionCount: 0,
  });

  // Open sessions on finished tasks -> ready with optional close count
  const openSessionsOnly = workStreamCompletionReadiness({
    running: 0,
    dispatching: 0,
    hibernated: 0,
    backlog: 0,
    done: 3,
    failed: 1,
    cancelled: 0,
    openSessions: 2,
  });
  assert.deepEqual(openSessionsOnly, {
    ready: true,
    needsBacklogChoice: false,
    backlogCount: 0,
    openSessionCount: 2,
  });

  // Only terminal tasks -> plain confirmation
  const terminalOnly = workStreamCompletionReadiness({
    running: 0,
    dispatching: 0,
    hibernated: 0,
    backlog: 0,
    done: 2,
    failed: 1,
    cancelled: 3,
    openSessions: 0,
  });
  assert.deepEqual(terminalOnly, {
    ready: true,
    needsBacklogChoice: false,
    backlogCount: 0,
    openSessionCount: 0,
  });
});

test("reopen predicate reopens archived stream on non-terminal or new inherited task, never on terminal edit", () => {
  assert.equal(shouldAutoReopenWorkStream("open", "running", false), false);
  assert.equal(shouldAutoReopenWorkStream("archived", "backlog", false), true);
  assert.equal(shouldAutoReopenWorkStream("archived", "dispatching", false), true);
  assert.equal(shouldAutoReopenWorkStream("archived", "running", false), true);
  assert.equal(shouldAutoReopenWorkStream("archived", "hibernated", false), true);
  assert.equal(shouldAutoReopenWorkStream("archived", "done", false), false);
  assert.equal(shouldAutoReopenWorkStream("archived", "failed", false), false);
  assert.equal(shouldAutoReopenWorkStream("archived", "cancelled", false), false);
  assert.equal(shouldAutoReopenWorkStream("archived", "done", true), true);
});

test("protocol schemas accept workStreamId on operator forms and exclude it from MCP schemas", () => {
  const id = mintWorkStreamId();
  assert.equal(DispatchSchema.safeParse({ repoRoot: "/repo", intent: "go", workStreamId: id }).success, true);
  assert.equal(DispatchSchema.safeParse({ repoRoot: "/repo", intent: "go", workStreamId: null }).success, true);
  assert.equal(DispatchSchema.safeParse({ repoRoot: "/repo", intent: "go", workStreamId: "bad" }).success, false);

  assert.equal(UpdateTaskSchema.safeParse({ workStreamId: id }).success, true);
  assert.equal(UpdateTaskSchema.safeParse({ workStreamId: null }).success, true);
  assert.equal(BulkUpdateTasksSchema.safeParse({ taskIds: ["t1"], set: { workStreamId: id } }).success, true);
  assert.equal(BulkUpdateTasksSchema.safeParse({ taskIds: ["t1"], set: { workStreamId: null } }).success, true);

  assert.equal(McpTaskConfigurationSchema.safeParse({ workStreamId: id }).success, false);
  assert.equal(McpUpdateTaskSchema.safeParse({ workStreamId: id }).success, false);
  assert.ok(TASK_ANNOTATION_FIELDS.includes("workStreamId"));
});

test("fresh schema and upgrades from schema 170 and immediate predecessor 180 run idempotently twice", () => {
  // Fresh database
  const fresh = freshDb();
  try {
    db.upgradeDatabaseToCurrentSchema(fresh);
    db.upgradeDatabaseToCurrentSchema(fresh);
    assert.equal(
      (fresh.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      db.CURRENT_DATABASE_SCHEMA_VERSION,
    );
    const wsTable = fresh.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='work_streams'").get();
    assert.ok(wsTable);
    const taskCols = (fresh.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(taskCols.includes("work_stream_id"));
    const ensCols = (fresh.prepare("PRAGMA table_info(ensemble_runs)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(ensCols.includes("work_stream_id"));
    const idx = fresh.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_tasks_work_stream_status'").get();
    assert.ok(idx);
  } finally {
    fresh.close();
  }

  // Simulate pre-feature schemas 170 and 180 (immediate predecessor)
  for (const priorVersion of [170, db.CURRENT_DATABASE_SCHEMA_VERSION - 1]) {
    const d = freshDb();
    try {
      db.upgradeDatabaseToCurrentSchema(d);
      withoutCostSummary(d);
      d.exec(`
        DROP INDEX IF EXISTS idx_tasks_work_stream_status;
        DROP TABLE IF EXISTS work_streams;
        ALTER TABLE tasks DROP COLUMN work_stream_id;
        ALTER TABLE ensemble_runs DROP COLUMN work_stream_id;
        INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
          VALUES ('legacy-task', 'Legacy', 'Keep working', 'ship', 'claude', '/repo', 'backlog', 100, 100);
        PRAGMA user_version = ${priorVersion};
      `);
      db.upgradeDatabaseToCurrentSchema(d);
      db.upgradeDatabaseToCurrentSchema(d);
      assert.equal(
        (d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        db.CURRENT_DATABASE_SCHEMA_VERSION,
      );
      const legacy = d.prepare("SELECT id, work_stream_id FROM tasks WHERE id = 'legacy-task'").get() as {
        id: string;
        work_stream_id: string | null;
      };
      assert.equal(legacy.work_stream_id, null);
      const idx = d.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_tasks_work_stream_status'").get();
      assert.ok(idx);
    } finally {
      d.close();
    }
  }

  // Simulate pre-191 database with legacy 6-color CHECK constraint and existing work streams.
  {
    const legacy6 = freshDb();
    try {
      db.upgradeDatabaseToCurrentSchema(legacy6);
      legacy6.exec(`
        DROP INDEX IF EXISTS idx_work_streams_status_id;
        DROP INDEX IF EXISTS idx_work_streams_archived_order;
        DROP TABLE work_streams;
        CREATE TABLE work_streams (
          id            TEXT NOT NULL PRIMARY KEY,
          name          TEXT NOT NULL,
          name_key      TEXT NOT NULL UNIQUE,
          color         TEXT NOT NULL CHECK(color IN ('#e0714a','#b9c33a','#19b3b8','#7b7ef0','#cc66e0','#ee6392')),
          status        TEXT NOT NULL CHECK(status IN ('open','archived')),
          first_task_at INTEGER,
          created_at    INTEGER NOT NULL,
          archived_at   INTEGER,
          updated_at    INTEGER NOT NULL
        );
        CREATE INDEX idx_work_streams_status_id ON work_streams(status, id);
        CREATE INDEX idx_work_streams_archived_order ON work_streams(archived_at DESC, id DESC) WHERE status = 'archived';
        PRAGMA user_version = 190;
      `);
      const existingIds = REPO_PALETTE.map((color, idx) => {
        const id = mintWorkStreamId(1_700_000_001_000 + idx);
        insertWorkStreamRow(legacy6, {
          id,
          name: `Legacy ${idx}`,
          nameKey: `legacy ${idx}`,
          color,
          status: idx === 5 ? "archived" : "open",
          firstTaskAt: idx === 0 ? 1234 : null,
          createdAt: 1000 + idx,
          archivedAt: idx === 5 ? 2000 : null,
          updatedAt: 1500 + idx,
        });
        return { id, color };
      });
      // Assign existing tasks to both open and archived legacy work streams and turn on FK checks
      // to confirm the v191 table rebuild keeps task memberships intact with foreign_key_check clean.
      legacy6.exec("PRAGMA foreign_keys = ON;");
      legacy6
        .prepare(
          `INSERT INTO tasks (id, work_stream_id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ship', 'claude', '/repo', ?, 1200, 1200)`,
        )
        .run("legacy-open-task", existingIds[0]!.id, "Open Stream Task", "Keep stream", "backlog");
      legacy6
        .prepare(
          `INSERT INTO tasks (id, work_stream_id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ship', 'claude', '/repo', ?, 1200, 1200)`,
        )
        .run("legacy-archived-task", existingIds[5]!.id, "Archived Stream Task", "Keep archived stream", "done");

      const newColors = WORK_STREAM_COLORS.filter((c) => !(REPO_PALETTE as readonly string[]).includes(c));
      assert.ok(newColors.length >= 12);
      // Before migration, a new color is rejected by the legacy 6-color CHECK constraint.
      assert.throws(() => {
        insertWorkStreamRow(legacy6, {
          id: mintWorkStreamId(1_700_000_002_000),
          name: "Pre-migration new color",
          nameKey: "pre-migration new color",
          color: newColors[0]!,
          status: "open",
          firstTaskAt: null,
          createdAt: 3000,
          archivedAt: null,
          updatedAt: 3000,
        });
      });

      // Upgrade twice to verify idempotency and preservation of existing work streams and tasks.
      db.upgradeDatabaseToCurrentSchema(legacy6);
      db.upgradeDatabaseToCurrentSchema(legacy6);
      assert.deepEqual(legacy6.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(
        (legacy6.prepare("SELECT work_stream_id FROM tasks WHERE id = 'legacy-open-task'").get() as { work_stream_id: string | null }).work_stream_id,
        existingIds[0]!.id,
      );
      assert.equal(
        (legacy6.prepare("SELECT work_stream_id FROM tasks WHERE id = 'legacy-archived-task'").get() as { work_stream_id: string | null }).work_stream_id,
        existingIds[5]!.id,
      );
      assert.equal(
        (legacy6.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        db.CURRENT_DATABASE_SCHEMA_VERSION,
      );
      for (const { id, color } of existingIds) {
        const row = getWorkStreamRow(id, legacy6);
        assert.ok(row, `legacy stream ${id} must survive migration`);
        assert.equal(row.color, color, `legacy stream ${id} must keep its color`);
      }
      assert.equal(getWorkStreamRow(existingIds[0]!.id, legacy6)?.firstTaskAt, 1234);
      assert.equal(getWorkStreamRow(existingIds[5]!.id, legacy6)?.status, "archived");
      assert.equal(getWorkStreamRow(existingIds[5]!.id, legacy6)?.archivedAt, 2000);

      // Every new color is accepted after migration, while invalid colors remain rejected.
      for (const [idx, color] of newColors.entries()) {
        const id = mintWorkStreamId(1_700_000_003_000 + idx);
        insertWorkStreamRow(legacy6, {
          id,
          name: `Expanded ${idx}`,
          nameKey: `expanded ${idx}`,
          color,
          status: "open",
          firstTaskAt: null,
          createdAt: 4000 + idx,
          archivedAt: null,
          updatedAt: 4000 + idx,
        });
        assert.equal(getWorkStreamRow(id, legacy6)?.color, color);
      }
      assert.throws(() => {
        legacy6.prepare(
          `INSERT INTO work_streams (id, name, name_key, color, status, created_at, updated_at)
           VALUES (?, 'Still Bad', 'still bad', '#123456', 'open', 1, 1)`,
        ).run(mintWorkStreamId());
      });
      const idx1 = legacy6.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_work_streams_status_id'").get();
      const idx2 = legacy6.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_work_streams_archived_order'").get();
      assert.ok(idx1);
      assert.ok(idx2);
    } finally {
      legacy6.close();
    }
  }

  // Verify the v191 palette rebuild is atomic: if the row copy fails mid-rebuild, the entire
  // rename + table creation rolls back so existing rows are never stranded or hidden behind an
  // empty replacement table, and retrying after clearing the failure upgrades cleanly.
  {
    const rollbackDb = freshDb();
    try {
      db.upgradeDatabaseToCurrentSchema(rollbackDb);
      rollbackDb.exec(`
        DROP INDEX IF EXISTS idx_work_streams_status_id;
        DROP INDEX IF EXISTS idx_work_streams_archived_order;
        DROP TABLE work_streams;
        CREATE TABLE work_streams (
          id            TEXT NOT NULL PRIMARY KEY,
          name          TEXT NOT NULL,
          name_key      TEXT NOT NULL UNIQUE,
          color         TEXT NOT NULL CHECK(color IN ('#e0714a','#b9c33a','#19b3b8','#7b7ef0','#cc66e0','#ee6392')),
          status        TEXT NOT NULL CHECK(status IN ('open','archived')),
          first_task_at INTEGER,
          created_at    INTEGER NOT NULL,
          archived_at   INTEGER,
          updated_at    INTEGER NOT NULL
        );
        CREATE INDEX idx_work_streams_status_id ON work_streams(status, id);
        CREATE INDEX idx_work_streams_archived_order ON work_streams(archived_at DESC, id DESC) WHERE status = 'archived';
        PRAGMA user_version = 190;
      `);
      const validId = mintWorkStreamId(1_700_000_010_001);
      const invalidId = mintWorkStreamId(1_700_000_010_002);
      insertWorkStreamRow(rollbackDb, {
        id: validId,
        name: "Valid Legacy",
        nameKey: "valid legacy",
        color: REPO_PALETTE[0],
        status: "open",
        firstTaskAt: 500,
        createdAt: 500,
        archivedAt: null,
        updatedAt: 500,
      });
      // Inject a row that fails the replacement table's CHECK constraint during INSERT...SELECT.
      rollbackDb.exec("PRAGMA ignore_check_constraints = ON;");
      rollbackDb
        .prepare(
          `INSERT INTO work_streams (id, name, name_key, color, status, first_task_at, created_at, archived_at, updated_at)
           VALUES (?, 'Corrupt Row', 'corrupt row', '#000000', 'open', NULL, 600, NULL, 600)`,
        )
        .run(invalidId);
      rollbackDb.exec("PRAGMA ignore_check_constraints = OFF;");

      assert.throws(() => db.upgradeDatabaseToCurrentSchema(rollbackDb));

      // The rename and replacement table must be completely rolled back.
      assert.equal(
        rollbackDb
          .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_streams_before_palette_v191'`)
          .get(),
        undefined,
        "backup table must not remain after rolled-back rebuild",
      );
      const ddlAfterRollback = rollbackDb
        .prepare(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'work_streams'`)
        .get() as { sql: string };
      assert.equal(
        ddlAfterRollback.sql.includes("#22cc64"),
        false,
        "original legacy DDL must remain intact after rollback",
      );
      assert.equal(getWorkStreamRow(validId, rollbackDb)?.name, "Valid Legacy");
      assert.ok(
        rollbackDb.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_work_streams_status_id'`).get(),
      );
      assert.ok(
        rollbackDb.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_work_streams_archived_order'`).get(),
      );

      // Once the corrupt row is removed, re-running the upgrade completes and preserves valid rows.
      rollbackDb.prepare("DELETE FROM work_streams WHERE id = ?").run(invalidId);
      db.upgradeDatabaseToCurrentSchema(rollbackDb);
      assert.equal(getWorkStreamRow(validId, rollbackDb)?.name, "Valid Legacy");
      assert.equal(getWorkStreamRow(validId, rollbackDb)?.color, REPO_PALETTE[0]);
      assert.equal(
        (rollbackDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        db.CURRENT_DATABASE_SCHEMA_VERSION,
      );
    } finally {
      rollbackDb.close();
    }
  }
});

test("work_streams enforces case-insensitive uniqueness across open and archived, color/status checks, mutable task membership, and first_task_at", () => {
  const d = db.openDb();
  const s1 = mintWorkStreamId(1_700_000_000_001);
  const s2 = mintWorkStreamId(1_700_000_000_002);
  insertWorkStreamRow(d, {
    id: s1,
    name: "Payments v2",
    nameKey: "payments v2",
    color: REPO_PALETTE[0],
    status: "archived",
    firstTaskAt: null,
    createdAt: 1000,
    archivedAt: 1500,
    updatedAt: 1500,
  });

  // Case-insensitive duplicate against archived stream fails UNIQUE(name_key)
  assert.throws(() => {
    insertWorkStreamRow(d, {
      id: s2,
      name: "PAYMENTS V2",
      nameKey: "payments v2",
      color: REPO_PALETTE[1],
      status: "open",
      firstTaskAt: null,
      createdAt: 2000,
      archivedAt: null,
      updatedAt: 2000,
    });
  });

  // Invalid color or status fails CHECK constraints
  assert.throws(() => {
    d.prepare(
      `INSERT INTO work_streams (id, name, name_key, color, status, created_at, updated_at)
       VALUES (?, 'Bad Color', 'bad color', '#123456', 'open', 1, 1)`,
    ).run(mintWorkStreamId());
  });
  assert.throws(() => {
    d.prepare(
      `INSERT INTO work_streams (id, name, name_key, color, status, created_at, updated_at)
       VALUES (?, 'Bad Status', 'bad status', '#e0714a', 'closed', 1, 1)`,
    ).run(mintWorkStreamId());
  });

  // Mutable work_stream_id on tasks + first_task_at stamped once
  insertWorkStreamRow(d, {
    id: s2,
    name: "Checkout",
    nameKey: "checkout",
    color: REPO_PALETTE[2],
    status: "open",
    firstTaskAt: null,
    createdAt: 2000,
    archivedAt: null,
    updatedAt: 2000,
  });

  const taskBase = {
    id: "task-mutable-1",
    workUnitId: null,
    workStreamId: s2,
    title: "Mutable membership",
    intent: "Test move",
    kind: "ship" as const,
    agent: "claude" as const,
    priority: null,
    labels: [],
    dependencies: [],
    backlogRank: 1000,
    enabled: true,
    model: null,
    effort: null,
    advisorModel: null,
    personaId: null,
    workflowId: null,
    source: null,
    sourceParent: null,
    pipelineRun: null,
    repoRoot: "/repo",
    worktreePath: null,
    branch: null,
    provider: null,
    worktreeLeaseId: null,
    baseSha: null,
    extraRepos: [],
    homeName: null,
    terminalResourceId: null,
    sessionId: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    status: "backlog" as const,
    outcome: null,
    outcomeUrl: null,
    error: null,
    automaticCleanup: null,
    createdAt: 3000,
    updatedAt: 3000,
    dispatchedAt: null,
    completedAt: null,
  };
  db.upsertTask(taskBase);
  assert.equal(db.getTask(taskBase.id)?.workStreamId, s2);
  assert.equal(getWorkStreamRow(s2, d)?.firstTaskAt, 3000);

  // Moving to Default (explicit null) clears membership while preserving first_task_at
  db.upsertTask({ ...taskBase, workStreamId: null, updatedAt: 4000 });
  assert.equal(db.getTask(taskBase.id)?.workStreamId, null);
  assert.equal(getWorkStreamRow(s2, d)?.firstTaskAt, 3000);

  // withCurrentAnnotation carries forward a newer workStreamId across stale async writes
  const stale = { ...taskBase, workStreamId: null };
  const current = { ...taskBase, workStreamId: s2 };
  assert.equal(withCurrentAnnotation(stale, current).workStreamId, s2);
});
