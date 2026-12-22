import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { taskKindCreator } from "@shared/task.ts";
import { TERMINAL_TASK_STATUSES, isTerminalTask } from "@shared/task-status.ts";
import type { TaskKind, TaskStatus } from "@shared/types.ts";
import {
  EMPTY_WORK_STREAM_TASK_COUNTS,
  WORK_STREAM_CURSOR_MAX_LENGTH,
  WORK_STREAM_DEFAULT_NAME,
  WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
  WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
  WORK_STREAM_TASKS_PAGE_LIMIT,
  encodeWorkStreamId,
  isWorkStreamColor,
  isWorkStreamId,
  workStreamColorLabel,
  workStreamNameKey,
  type WorkStreamColor,
  type WorkStreamRecord,
  type WorkStreamReferenceDescriptor,
  type WorkStreamStatus,
  type WorkStreamTaskCounts,
  type WorkStreamTaskHistoryItem,
} from "@shared/work-stream.ts";
import { inTransaction, mutateTaskWorkStreamInTx, openDb } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";

/** Mint a canonical `ws_<ULID>` identifier using 10 cryptographically random bytes. */
export function mintWorkStreamId(now: number = Date.now()): string {
  return encodeWorkStreamId(now, randomBytes(10));
}

interface WorkStreamRow {
  id: string;
  name: string;
  name_key: string;
  color: string;
  status: string;
  first_task_at: number | null;
  created_at: number;
  archived_at: number | null;
  updated_at: number;
}

function rowToWorkStream(row: WorkStreamRow): WorkStreamRecord {
  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    color: isWorkStreamColor(row.color) ? row.color : "#e0714a",
    status: row.status === "archived" ? "archived" : "open",
    firstTaskAt: row.first_task_at ?? null,
    createdAt: row.created_at,
    archivedAt: row.archived_at ?? null,
    updatedAt: row.updated_at,
  };
}

// ---- base64url status-specific cursors (<= 256 chars) ----

export type OpenStreamCursor = { s: "open"; id: string };
export type ArchivedStreamCursor = { s: "archived"; archivedAt: number; id: string };
export type StreamTasksCursor = { s: "tasks"; streamId: string; ts: number; id: string };

function encodeCursorPayload(payload: OpenStreamCursor | ArchivedStreamCursor | StreamTasksCursor): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (encoded.length > WORK_STREAM_CURSOR_MAX_LENGTH) {
    throw new Error(`work stream cursor exceeded ${WORK_STREAM_CURSOR_MAX_LENGTH} characters`);
  }
  return encoded;
}

export function encodeOpenStreamCursor(id: string): string {
  return encodeCursorPayload({ s: "open", id });
}

export function encodeArchivedStreamCursor(archivedAt: number, id: string): string {
  return encodeCursorPayload({ s: "archived", archivedAt, id });
}

export function encodeStreamTasksCursor(streamId: string, ts: number, id: string): string {
  return encodeCursorPayload({ s: "tasks", streamId, ts, id });
}

function decodeRawCursor(raw: string): Record<string, unknown> | null {
  if (!raw || raw.length > WORK_STREAM_CURSOR_MAX_LENGTH) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function decodeWorkStreamListCursor(
  status: WorkStreamStatus,
  raw: string,
): { ok: true; cursor: OpenStreamCursor | ArchivedStreamCursor } | { ok: false; error: string } {
  const parsed = decodeRawCursor(raw);
  if (!parsed) return { ok: false, error: "invalid work stream cursor" };
  if (parsed.s !== status) {
    return { ok: false, error: `cursor does not match status=${status}` };
  }
  if (status === "open") {
    if (!isWorkStreamId(parsed.id)) return { ok: false, error: "invalid open work stream cursor" };
    return { ok: true, cursor: { s: "open", id: parsed.id } };
  }
  if (
    !isWorkStreamId(parsed.id) ||
    typeof parsed.archivedAt !== "number" ||
    !Number.isSafeInteger(parsed.archivedAt)
  ) {
    return { ok: false, error: "invalid archived work stream cursor" };
  }
  return { ok: true, cursor: { s: "archived", archivedAt: parsed.archivedAt, id: parsed.id } };
}

export function decodeStreamTasksCursor(
  streamId: string,
  raw: string,
): { ok: true; cursor: StreamTasksCursor } | { ok: false; error: string } {
  const parsed = decodeRawCursor(raw);
  if (!parsed) return { ok: false, error: "invalid task history cursor" };
  if (
    parsed.s !== "tasks" ||
    parsed.streamId !== streamId ||
    typeof parsed.ts !== "number" ||
    !Number.isSafeInteger(parsed.ts) ||
    typeof parsed.id !== "string" ||
    parsed.id.length === 0
  ) {
    return { ok: false, error: "cursor does not match this work stream's task history" };
  }
  return { ok: true, cursor: { s: "tasks", streamId, ts: parsed.ts, id: parsed.id } };
}

// ---- durable reads ----

export function getWorkStreamRow(id: string, d: DatabaseSync = openDb()): WorkStreamRecord | null {
  if (!isWorkStreamId(id)) return null;
  const row = d.prepare(`SELECT * FROM work_streams WHERE id = ?`).get(id) as WorkStreamRow | undefined;
  return row ? rowToWorkStream(row) : null;
}

export function getWorkStreamByNameKey(
  nameKey: string,
  d: DatabaseSync = openDb(),
): WorkStreamRecord | null {
  const row = d
    .prepare(`SELECT * FROM work_streams WHERE name_key = ?`)
    .get(nameKey) as WorkStreamRow | undefined;
  return row ? rowToWorkStream(row) : null;
}

export function countWorkStreamsByStatus(
  d: DatabaseSync = openDb(),
): { open: number; archived: number } {
  const rows = d
    .prepare(`SELECT status, COUNT(*) AS cnt FROM work_streams GROUP BY status`)
    .all() as Array<{ status: string; cnt: number }>;
  let open = 0;
  let archived = 0;
  for (const row of rows) {
    if (row.status === "open") open = Number(row.cnt);
    else if (row.status === "archived") archived = Number(row.cnt);
  }
  return { open, archived };
}

export function listOpenWorkStreamIds(d: DatabaseSync = openDb()): string[] {
  const rows = d
    .prepare(`SELECT id FROM work_streams WHERE status = 'open' ORDER BY id ASC`)
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** Every durable open work stream in canonical catalogue order (`id ASC`), without exposing pagination cursors. */
export function listAllOpenWorkStreams(d: DatabaseSync = openDb()): WorkStreamRecord[] {
  const rows = d
    .prepare(`SELECT * FROM work_streams WHERE status = 'open' ORDER BY id ASC`)
    .all() as unknown as WorkStreamRow[];
  return rows.map(rowToWorkStream);
}

/** Map of every durable work stream id to its display name (open and archived). */
export function listWorkStreamNameMap(d: DatabaseSync = openDb()): Map<string, string> {
  const rows = d
    .prepare(`SELECT id, name FROM work_streams`)
    .all() as Array<{ id: string; name: string }>;
  const names = new Map<string, string>();
  for (const row of rows) names.set(row.id, row.name);
  return names;
}

export type WorkStreamSelectorResolution =
  | {
      ok: true;
      id: string | null;
      name: string;
      color: string | null;
      colorLabel: string | null;
      status: WorkStreamStatus | null;
    }
  | { ok: false; code: "invalid" | "refused"; error: string };

/**
 * Canonical work stream selector resolution shared across run planning, draft editing, and
 * session filtering: recognizes `null` / `"default"` (case-insensitive), explicit `ws_...` ids,
 * and normalized names. Callers preserve their archived-stream policy via `allowArchived`.
 */
export function resolveWorkStreamSelector(
  selector: string | null,
  options: { allowArchived?: boolean; db?: DatabaseSync } = {},
): WorkStreamSelectorResolution {
  const allowArchived = options.allowArchived === true;
  const d = options.db ?? openDb();
  if (selector === null) {
    return { ok: true, id: null, name: WORK_STREAM_DEFAULT_NAME, color: null, colorLabel: null, status: null };
  }
  const trimmed = selector.trim();
  if (!trimmed) {
    return { ok: false, code: "invalid", error: "Work stream cannot be empty." };
  }
  if (trimmed.toLowerCase() === WORK_STREAM_DEFAULT_NAME.toLowerCase()) {
    return { ok: true, id: null, name: WORK_STREAM_DEFAULT_NAME, color: null, colorLabel: null, status: null };
  }
  const row = isWorkStreamId(trimmed)
    ? getWorkStreamRow(trimmed, d)
    : getWorkStreamByNameKey(workStreamNameKey(trimmed), d);
  if (!row) {
    return {
      ok: false,
      code: "invalid",
      error: allowArchived
        ? `No work stream matches "${trimmed}".`
        : `No open work stream matches "${trimmed}".`,
    };
  }
  if (!allowArchived && row.status === "archived") {
    return {
      ok: false,
      code: "refused",
      error: `Cannot file task: work stream "${row.name}" is archived. Nothing was created (not redirected to Default).`,
    };
  }
  return {
    ok: true,
    id: row.id,
    name: row.name,
    color: row.color,
    colorLabel: workStreamColorLabel(row.color).toLowerCase(),
    status: row.status,
  };
}

export function listOpenWorkStreamsPage(
  cursor: OpenStreamCursor | null = null,
  limit: number = WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
  d: DatabaseSync = openDb(),
): { records: WorkStreamRecord[]; nextCursor: string | null } {
  const rows = cursor
    ? (d
        .prepare(
          `SELECT * FROM work_streams
           WHERE status = 'open' AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(cursor.id, limit + 1) as unknown as WorkStreamRow[])
    : (d
        .prepare(
          `SELECT * FROM work_streams
           WHERE status = 'open'
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(limit + 1) as unknown as WorkStreamRow[]);
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const records = slice.map(rowToWorkStream);
  const last = records.at(-1);
  return {
    records,
    nextCursor: hasMore && last ? encodeOpenStreamCursor(last.id) : null,
  };
}

export function listArchivedWorkStreamsPage(
  cursor: ArchivedStreamCursor | null = null,
  limit: number = WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
  d: DatabaseSync = openDb(),
): { records: WorkStreamRecord[]; nextCursor: string | null } {
  const rows = cursor
    ? (d
        .prepare(
          `SELECT * FROM work_streams
           WHERE status = 'archived'
             AND (
               COALESCE(archived_at, 0) < ?
               OR (COALESCE(archived_at, 0) = ? AND id < ?)
             )
           ORDER BY COALESCE(archived_at, 0) DESC, id DESC
           LIMIT ?`,
        )
        .all(cursor.archivedAt, cursor.archivedAt, cursor.id, limit + 1) as unknown as WorkStreamRow[])
    : (d
        .prepare(
          `SELECT * FROM work_streams
           WHERE status = 'archived'
           ORDER BY COALESCE(archived_at, 0) DESC, id DESC
           LIMIT ?`,
        )
        .all(limit + 1) as unknown as WorkStreamRow[]);
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const records = slice.map(rowToWorkStream);
  const last = records.at(-1);
  return {
    records,
    nextCursor: hasMore && last ? encodeArchivedStreamCursor(last.archivedAt ?? 0, last.id) : null,
  };
}

/**
 * Aggregate durable task counts by work stream (`null` for Default) in a single indexed SQL query.
 * Also preserves separate `running` and `dispatching` counts for completion blocker tooltips.
 */
export interface DetailedTaskCounts extends WorkStreamTaskCounts {
  running: number;
  dispatching: number;
}

export function emptyDetailedTaskCounts(): DetailedTaskCounts {
  return {
    ...EMPTY_WORK_STREAM_TASK_COUNTS,
    running: 0,
    dispatching: 0,
  };
}

/** Single status-to-count classifier shared across fleet-wide and single-stream aggregates. */
function addStatusCount(counts: DetailedTaskCounts, status: TaskStatus, n: number): void {
  switch (status) {
    case "backlog":
      counts.backlog += n;
      break;
    case "running":
      counts.running += n;
      counts.active += n;
      break;
    case "dispatching":
      counts.dispatching += n;
      counts.active += n;
      break;
    case "hibernated":
      counts.hibernated += n;
      break;
    case "done":
      counts.done += n;
      break;
    case "failed":
      counts.failed += n;
      break;
    case "cancelled":
      counts.cancelled += n;
      break;
  }
}

export function aggregateAllTaskCounts(
  d: DatabaseSync = openDb(),
): Map<string | null, DetailedTaskCounts> {
  const rows = d
    .prepare(`SELECT work_stream_id, status, COUNT(*) AS cnt FROM tasks GROUP BY work_stream_id, status`)
    .all() as Array<{ work_stream_id: string | null; status: string; cnt: number }>;
  const map = new Map<string | null, DetailedTaskCounts>();
  for (const row of rows) {
    const key = isWorkStreamId(row.work_stream_id) ? row.work_stream_id : null;
    let counts = map.get(key);
    if (!counts) {
      counts = emptyDetailedTaskCounts();
      map.set(key, counts);
    }
    addStatusCount(counts, row.status as TaskStatus, Number(row.cnt));
  }
  return map;
}

export function aggregateTaskCountsForStream(
  streamId: string,
  d: DatabaseSync = openDb(),
): DetailedTaskCounts {
  const rows = d
    .prepare(`SELECT status, COUNT(*) AS cnt FROM tasks WHERE work_stream_id = ? GROUP BY status`)
    .all(streamId) as Array<{ status: string; cnt: number }>;
  const counts = emptyDetailedTaskCounts();
  for (const row of rows) {
    addStatusCount(counts, row.status as TaskStatus, Number(row.cnt));
  }
  return counts;
}

/**
 * Distinct repositories touched by any task in `streamId`, across both primary `tasks.repo_root`
 * and attached `task_repos.repo_root`, without multiplying task counts.
 */
export function listTouchedReposForStream(
  streamId: string,
  d: DatabaseSync = openDb(),
): string[] {
  const rows = d
    .prepare(
      `SELECT DISTINCT repo_root FROM (
         SELECT repo_root FROM tasks
         WHERE work_stream_id = ? AND repo_root IS NOT NULL AND repo_root <> ''
         UNION
         SELECT tr.repo_root FROM task_repos tr
         INNER JOIN tasks t ON t.id = tr.task_id
         WHERE t.work_stream_id = ? AND tr.repo_root IS NOT NULL AND tr.repo_root <> ''
       ) ORDER BY repo_root ASC`,
    )
    .all(streamId, streamId) as Array<{ repo_root: string }>;
  return rows.map((r) => r.repo_root);
}

/**
 * Every task currently carrying a `session_id` pointer, loaded in one indexed scan of
 * `idx_tasks_session` (`WHERE session_id IS NOT NULL`). Covers pruned terminal tasks whose
 * sessions are still open without per-session DB queries.
 */
export interface BoundTaskSessionRow {
  taskId: string;
  sessionId: string;
  workStreamId: string | null;
  title: string;
  status: TaskStatus;
  repoRoot: string;
  updatedAt: number;
}

export function getSessionBoundTask(
  sessionId: string,
  d: DatabaseSync = openDb(),
): BoundTaskSessionRow | null {
  const row = d
    .prepare(
      `SELECT id, session_id, work_stream_id, title, status, repo_root, updated_at
       FROM tasks
       WHERE session_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
    )
    .get(sessionId) as
    | {
        id: string;
        session_id: string;
        work_stream_id: string | null;
        title: string;
        status: string;
        repo_root: string;
        updated_at: number;
      }
    | undefined;
  if (!row) return null;
  return {
    taskId: row.id,
    sessionId: row.session_id,
    workStreamId: isWorkStreamId(row.work_stream_id) ? row.work_stream_id : null,
    title: row.title,
    status: row.status as TaskStatus,
    repoRoot: row.repo_root,
    updatedAt: row.updated_at,
  };
}

export function listSessionBoundTasks(d: DatabaseSync = openDb()): BoundTaskSessionRow[] {
  const rows = d
    .prepare(
      `SELECT id, session_id, work_stream_id, title, status, repo_root, updated_at
       FROM tasks
       WHERE session_id IS NOT NULL`,
    )
    .all() as Array<{
    id: string;
    session_id: string;
    work_stream_id: string | null;
    title: string;
    status: string;
    repo_root: string;
    updated_at: number;
  }>;
  return rows.map((r) => ({
    taskId: r.id,
    sessionId: r.session_id,
    workStreamId: isWorkStreamId(r.work_stream_id) ? r.work_stream_id : null,
    title: r.title,
    status: r.status as TaskStatus,
    repoRoot: r.repo_root,
    updatedAt: r.updated_at,
  }));
}

/**
 * All task rows belonging to `streamId` needed for the completion projection and revision
 * fingerprint (View 18 Option A).
 */
export interface StreamTaskMemberRow {
  id: string;
  title: string;
  status: TaskStatus;
  repoRoot: string;
  sessionId: string | null;
  updatedAt: number;
}

/**
 * List only non-terminal tasks belonging to a stream (blockers + backlog), avoiding full
 * historical scans on `GET /api/work-streams/:id` and `POST /api/work-streams/:id/complete`.
 */
export function listStreamNonTerminalTaskMembers(
  streamId: string,
  d: DatabaseSync = openDb(),
): StreamTaskMemberRow[] {
  const placeholders = TERMINAL_TASK_STATUSES.map(() => "?").join(", ");
  const rows = d
    .prepare(
      `SELECT id, title, status, repo_root, session_id, updated_at
       FROM tasks
       WHERE work_stream_id = ?
         AND status NOT IN (${placeholders})
       ORDER BY id ASC`,
    )
    .all(streamId, ...TERMINAL_TASK_STATUSES) as Array<{
    id: string;
    title: string;
    status: string;
    repo_root: string;
    session_id: string | null;
    updated_at: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status as TaskStatus,
    repoRoot: r.repo_root,
    sessionId: r.session_id,
    updatedAt: r.updated_at,
  }));
}

/**
 * Compute a bounded SHA-256 fingerprint over every current member `(id, status)` in `streamId`
 * via a streaming cursor (`iterate()`), so completion revision checks catch same-count swaps of
 * terminal tasks without loading full task history into memory.
 */
export function computeStreamMembershipFingerprint(
  streamId: string,
  d: DatabaseSync = openDb(),
): string {
  const hash = createHash("sha256");
  const stmt = d.prepare(
    `SELECT id, status FROM tasks WHERE work_stream_id = ? ORDER BY status ASC, id ASC`,
  );
  for (const row of stmt.iterate(streamId) as Iterable<{ id: string; status: string }>) {
    hash.update(row.id);
    hash.update("\0");
    hash.update(row.status);
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 32);
}

/**
 * On-demand paged task history for `GET /api/work-streams/:id/tasks?cursor=...` (D29, View 15 Option B).
 */
export function listStreamTaskHistoryPage(
  streamId: string,
  cursor: StreamTasksCursor | null = null,
  limit: number = WORK_STREAM_TASKS_PAGE_LIMIT,
  d: DatabaseSync = openDb(),
): { tasks: WorkStreamTaskHistoryItem[]; nextCursor: string | null; total: number } {
  const totalRow = d
    .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE work_stream_id = ?`)
    .get(streamId) as { cnt: number };
  const total = Number(totalRow?.cnt ?? 0);

  const rows = cursor
    ? (d
        .prepare(
          `SELECT id, title, repo_root, status, created_at, updated_at, completed_at,
                  COALESCE(completed_at, updated_at) AS sort_ts
           FROM tasks
           WHERE work_stream_id = ?
             AND (
               COALESCE(completed_at, updated_at) < ?
               OR (COALESCE(completed_at, updated_at) = ? AND id < ?)
             )
           ORDER BY sort_ts DESC, id DESC
           LIMIT ?`,
        )
        .all(streamId, cursor.ts, cursor.ts, cursor.id, limit + 1) as Array<{
        id: string;
        title: string;
        repo_root: string;
        status: string;
        created_at: number;
        updated_at: number;
        completed_at: number | null;
        sort_ts: number;
      }>)
    : (d
        .prepare(
          `SELECT id, title, repo_root, status, created_at, updated_at, completed_at,
                  COALESCE(completed_at, updated_at) AS sort_ts
           FROM tasks
           WHERE work_stream_id = ?
           ORDER BY sort_ts DESC, id DESC
           LIMIT ?`,
        )
        .all(streamId, limit + 1) as Array<{
        id: string;
        title: string;
        repo_root: string;
        status: string;
        created_at: number;
        updated_at: number;
        completed_at: number | null;
        sort_ts: number;
      }>);

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const extrasByTask = new Map<string, string[]>();
  if (slice.length > 0) {
    const placeholders = slice.map(() => "?").join(", ");
    const extraRows = d
      .prepare(
        `SELECT task_id, repo_root FROM task_repos
         WHERE task_id IN (${placeholders})
         ORDER BY task_id ASC, position ASC`,
      )
      .all(...slice.map((r) => r.id)) as Array<{ task_id: string; repo_root: string }>;
    for (const extra of extraRows) {
      let list = extrasByTask.get(extra.task_id);
      if (!list) {
        list = [];
        extrasByTask.set(extra.task_id, list);
      }
      list.push(extra.repo_root);
    }
  }

  const tasks: WorkStreamTaskHistoryItem[] = slice.map((r) => {
    const repos: string[] = [];
    if (r.repo_root) repos.push(r.repo_root);
    for (const extra of extrasByTask.get(r.id) ?? []) {
      if (extra && !repos.includes(extra)) repos.push(extra);
    }
    return {
      id: r.id,
      title: r.title,
      repositories: repos,
      status: r.status as TaskStatus,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      completedAt: r.completed_at,
    };
  });

  const last = slice.at(-1);
  return {
    tasks,
    nextCursor: hasMore && last ? encodeStreamTasksCursor(streamId, last.sort_ts, last.id) : null,
    total,
  };
}

// ---- durable writes (called inside transactions owned by WorkStreamManager) ----

export function insertWorkStreamRow(
  d: DatabaseSync,
  record: WorkStreamRecord,
): void {
  d.prepare(
    `INSERT INTO work_streams
       (id, name, name_key, color, status, first_task_at, created_at, archived_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.name,
    record.nameKey,
    record.color,
    record.status,
    record.firstTaskAt,
    record.createdAt,
    record.archivedAt,
    record.updatedAt,
  );
}

export function updateWorkStreamRow(
  d: DatabaseSync,
  id: string,
  fields: { name: string; nameKey: string; color: WorkStreamColor; updatedAt: number },
): void {
  d.prepare(
    `UPDATE work_streams SET name = ?, name_key = ?, color = ?, updated_at = ? WHERE id = ?`,
  ).run(fields.name, fields.nameKey, fields.color, fields.updatedAt, id);
}

export function archiveWorkStreamRow(
  d: DatabaseSync,
  id: string,
  now: number,
): boolean {
  const res = d
    .prepare(
      `UPDATE work_streams
       SET status = 'archived', archived_at = ?, updated_at = ?
       WHERE id = ? AND status = 'open'`,
    )
    .run(now, now, id);
  return Number(res.changes) > 0;
}

export function reopenWorkStreamRow(
  d: DatabaseSync,
  id: string,
  now: number,
): boolean {
  const res = d
    .prepare(
      `UPDATE work_streams
       SET status = 'open', archived_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'archived'`,
    )
    .run(now, id);
  return Number(res.changes) > 0;
}

export function deleteWorkStreamRow(d: DatabaseSync, id: string): boolean {
  const res = d.prepare(`DELETE FROM work_streams WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

export function streamHasAnyTaskRow(d: DatabaseSync, streamId: string): boolean {
  const row = d
    .prepare(`SELECT 1 AS found FROM tasks WHERE work_stream_id = ? LIMIT 1`)
    .get(streamId) as { found: number } | undefined;
  return row !== undefined;
}

export interface ReconciledArchiveTransition {
  streamId: string;
  streamName: string;
  taskId: string;
  taskTitle: string;
}

/**
 * Reconcile all archived streams that hold at least one non-terminal task (`!isTerminalTask(status)`,
 * derived from `TERMINAL_TASK_STATUSES`: backlog, dispatching, running, hibernated).
 * Must be called inside a SQLite transaction. Uncapped: never refuses an automatic reopen.
 */
export function reconcileNonTerminalArchivedStreamsInTx(
  d: DatabaseSync,
  now: number,
): ReconciledArchiveTransition[] {
  const placeholders = TERMINAL_TASK_STATUSES.map(() => "?").join(", ");
  // Single batched query picks one deterministic representative non-terminal task per
  // qualifying archived stream (no per-stream N+1 lookup).
  const qualifying = d
    .prepare(
      `SELECT stream_id, stream_name, task_id, task_title
       FROM (
         SELECT ws.id AS stream_id,
                ws.name AS stream_name,
                t.id AS task_id,
                t.title AS task_title,
                ROW_NUMBER() OVER (
                  PARTITION BY ws.id
                  ORDER BY CASE t.status
                    WHEN 'running' THEN 0
                    WHEN 'dispatching' THEN 1
                    WHEN 'hibernated' THEN 2
                    ELSE 3
                  END ASC, t.updated_at DESC, t.id ASC
                ) AS rn
         FROM work_streams ws
         INNER JOIN tasks t ON t.work_stream_id = ws.id
         WHERE ws.status = 'archived'
           AND t.status NOT IN (${placeholders})
       )
       WHERE rn = 1
       ORDER BY stream_id ASC`,
    )
    .all(...TERMINAL_TASK_STATUSES) as Array<{
    stream_id: string;
    stream_name: string;
    task_id: string;
    task_title: string;
  }>;

  if (qualifying.length === 0) return [];

  const transitions: ReconciledArchiveTransition[] = [];
  for (const row of qualifying) {
    const reopened = reopenWorkStreamRow(d, row.stream_id, now);
    if (!reopened) continue;
    transitions.push({
      streamId: row.stream_id,
      streamName: row.stream_name,
      taskId: row.task_id,
      taskTitle: row.task_title,
    });
  }
  return transitions;
}

export type WorkStreamSelectionValidation =
  | { ok: true; workStreamId: string | null }
  | {
      ok: false;
      status: 400 | 409;
      reason: "disabled" | "invalid_id" | "not_found" | "archived";
      error: string;
      streamName?: string;
    };

/**
 * Single authoritative validator for an explicit operator `workStreamId` selection across
 * TaskManager, WorkStreamManager, EnsembleManager, and future Phase 3 callers.
 *
 * Callers handle `undefined` (omitted) separately; once an explicit value (`null` or string) is
 * supplied, this function enforces the preview flag gate, id format, existence, and open-state
 * requirement in one place.
 */
export function validateExplicitWorkStreamSelection(
  workStreamId: string | null,
  options: {
    isEnabled?: () => boolean;
    ensureReady?: () => void;
    db?: DatabaseSync;
  } = {},
): WorkStreamSelectionValidation {
  const enabled = options.isEnabled ? options.isEnabled() : featureEnabled(WORK_STREAMS_FLAG_ID);
  if (!enabled) {
    return {
      ok: false,
      status: 400,
      reason: "disabled",
      error: "Work streams is disabled.",
    };
  }
  options.ensureReady?.();
  if (workStreamId === null) {
    return { ok: true, workStreamId: null };
  }
  if (!isWorkStreamId(workStreamId)) {
    return {
      ok: false,
      status: 400,
      reason: "invalid_id",
      error: "Invalid work stream id.",
    };
  }
  const row = getWorkStreamRow(workStreamId, options.db);
  if (!row) {
    return {
      ok: false,
      status: 409,
      reason: "not_found",
      error: "Work stream not found.",
    };
  }
  if (row.status === "archived") {
    return {
      ok: false,
      status: 409,
      reason: "archived",
      streamName: row.name,
      error: `Work stream "${row.name}" is archived. Reopen it before assigning tasks.`,
    };
  }
  return { ok: true, workStreamId: row.id };
}

/**
 * Resolve MCP `create_task`'s `workStream` option into a `TaskWorkStreamSource`.
 *
 * - Omitted (`undefined`): inherits from the genuinely bound calling task (if any), else Default.
 *   While the `work-streams` preview flag is off, inheritance silently yields Default so older
 *   clients keep working.
 * - Explicit (`"inherit"`, `"default"`, or `"ws_..."`): gated on `work-streams` being enabled.
 *   `"inherit"` uses the actual calling task's stream (or Default when the caller has no bound
 *   task); `"default"` chooses `null`; an open stream id chooses that stream (validated by
 *   `TaskManager.create`). Never accepts a caller-supplied parent task identity.
 */
export function mcpCreateWorkStreamSource(
  requested: "inherit" | "default" | string | undefined,
  callerBoundTaskId: string | null,
  options: { isEnabled?: () => boolean } = {},
):
  | {
      ok: true;
      source: { explicit: string | null } | { inherit: readonly string[] } | undefined;
    }
  | { ok: false; status: 400; error: string } {
  if (requested === undefined) {
    return {
      ok: true,
      source: callerBoundTaskId ? { inherit: [callerBoundTaskId] } : undefined,
    };
  }
  const enabled = options.isEnabled ? options.isEnabled() : featureEnabled(WORK_STREAMS_FLAG_ID);
  if (!enabled) {
    return {
      ok: false,
      status: 400,
      error: "Work streams is disabled.",
    };
  }
  if (requested === "inherit") {
    return {
      ok: true,
      source: callerBoundTaskId ? { inherit: [callerBoundTaskId] } : undefined,
    };
  }
  if (requested === "default") {
    return { ok: true, source: { explicit: null } };
  }
  return { ok: true, source: { explicit: requested } };
}

/** Thrown inside the delete reference check when a persisted owner config cannot be parsed safely. */
export class WorkStreamReferenceCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkStreamReferenceCheckError";
  }
}

/**
 * Persisted Ensemble launch references pointing at `streamId` (`ensemble_runs.work_stream_id`).
 * Protects a stream from deletion even before the ensemble's member tasks materialize.
 */
export function listEnsembleLaunchReferences(
  d: DatabaseSync,
  streamId: string,
): WorkStreamReferenceDescriptor[] {
  const rows = d
    .prepare(`SELECT id, title, status FROM ensemble_runs WHERE work_stream_id = ? ORDER BY created_at DESC, id DESC`)
    .all(streamId) as Array<{ id: string; title: string; status: string }>;
  return rows.map((row) => ({
    kind: "ensemble",
    id: row.id,
    name: row.title,
    state:
      row.status === "completed" || row.status === "failed" || row.status === "cancelled"
        ? "archived"
        : "active",
  }));
}

/**
 * Single shared orchestration for moving a pruned terminal task row (already evicted from
 * `Registry.tasks`) durably in SQLite without resurrecting worktrees or memory entries.
 * Enforces target selection, terminal-status and non-resident eligibility inside the same
 * SQLite transaction, calls `mutateTaskWorkStreamInTx`, and refreshes any live session still
 * bound to that pruned task.
 */
export function movePrunedTaskMembership(input: {
  taskId: string;
  targetWorkStreamId: string | null;
  now?: number;
  isEnabled?: () => boolean;
  ensureReady?: () => void;
  refreshSession?: (sessionId: string, taskId: string, workStreamId: string | null) => void;
}): { ok: true } | { ok: false; error: string } {
  const checked = validateExplicitWorkStreamSelection(input.targetWorkStreamId, {
    isEnabled: input.isEnabled,
    ensureReady: input.ensureReady,
  });
  if (!checked.ok) return { ok: false, error: checked.error };
  const now = input.now ?? Date.now();
  const txResult = inTransaction(
    ():
      | { ok: true; sessionId: string | null }
      | { ok: false; error: string } => {
      const d = openDb();
      const row = d
        .prepare(`SELECT status, kind FROM tasks WHERE id = ?`)
        .get(input.taskId) as { status: string; kind: string } | undefined;
      if (!row || !isTerminalTask(row.status as TaskStatus)) {
        return { ok: false, error: "no such task" };
      }
      if (taskKindCreator(row.kind as TaskKind) === "resident-launch") {
        return { ok: false, error: "Resident tasks stay in Default and cannot be moved." };
      }
      const moved = mutateTaskWorkStreamInTx(d, {
        taskId: input.taskId,
        newWorkStreamId: checked.workStreamId,
        now,
      });
      if (!moved) return { ok: false, error: "no such task" };
      return { ok: true, sessionId: moved.sessionId };
    },
  );
  if (!txResult.ok) return txResult;
  if (txResult.sessionId) {
    input.refreshSession?.(txResult.sessionId, input.taskId, checked.workStreamId);
  }
  return { ok: true };
}
