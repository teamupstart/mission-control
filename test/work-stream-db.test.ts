import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import {
  WORK_STREAM_ARCHIVED_NAME_GUIDANCE,
  WORK_STREAM_COLORS,
  WORK_STREAM_NAME_MAX,
  encodeWorkStreamId,
  isWorkStreamColor,
  isWorkStreamId,
  shouldAutoReopenWorkStream,
  validateWorkStreamName,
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

test("work stream id encoding, validation, palette sharing, and name rules", () => {
  assert.deepEqual(WORK_STREAM_COLORS, REPO_PALETTE);
  assert.equal(WORK_STREAM_COLORS.length, 6);
  for (const color of REPO_PALETTE) assert.equal(isWorkStreamColor(color), true);
  assert.equal(isWorkStreamColor("#000000"), false);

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
