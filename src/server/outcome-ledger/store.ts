import type {
  LessonChange,
  LessonRecord,
  LessonState,
  OutcomeOrigin,
  OutcomeReason,
  RetroReason,
  TaskOutcome,
  TaskOutcomeValue,
} from "@shared/outcome-ledger.ts";
import { OUTCOME_ORIGINS, RETRO_REASONS } from "@shared/outcome-ledger.ts";
import type { TaskKind } from "@shared/types.ts";
import { openDb } from "../db.ts";

// The outcome ledger's SQL, and the only module that writes its tables. The schema lives in
// `migrate()` in `src/server/db.ts` (schema 121); the shapes are `src/shared/outcome-ledger.ts`.

/** How long a durable correction signal is kept. */
export const SESSION_RETRO_CORRECTION_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/** One `task_outcomes` row as the completion write produces it. */
export interface TaskOutcomeInsert {
  id: string;
  taskId: string;
  completedAt: number;
  episodeId: string | null;
  sessionId: string | null;
  repoRoot: string;
  taskTitle: string;
  taskKind: TaskKind;
  origin: OutcomeOrigin | null;
  outcome: TaskOutcomeValue | null;
  reason: OutcomeReason;
  retroReasons: readonly RetroReason[];
  reviewId: string | null;
  retroTaskId: string | null;
  workPrUrl: string | null;
  workMergedAt: number | null;
  workMergeSha: string | null;
  recordedAt: number;
}

interface TaskOutcomeRow {
  id: string;
  task_id: string;
  completed_at: number;
  episode_id: string | null;
  session_id: string | null;
  repo_root: string;
  task_title: string;
  task_kind: string;
  origin_surface: string | null;
  outcome: string | null;
  reason: string;
  retro_reasons: string;
  review_id: string | null;
  retro_task_id: string | null;
  work_pr_url: string | null;
  work_merged_at: number | null;
  work_merge_sha: string | null;
  recorded_at: number;
  settled_at: number | null;
  updated_at: number;
}

interface LessonRow {
  outcome_id: string;
  task_id: string;
  repo_root: string;
  path: string;
  change: string;
  content_sha256: string | null;
  commit_sha: string;
  review_id: string;
  state: string;
  approval: string | null;
  pr_url: string | null;
  merge_sha: string | null;
  published_at: number | null;
  published_sha256: string | null;
  receipt_problem: string | null;
  approved_at: number | null;
  committed_at: number | null;
  updated_at: number;
}

/**
 * Insert one completion's row. Only a duplicate `(task_id, completed_at)` is skipped, so the
 * second writer of `done` touching the same completion, or a replay of it, adds nothing. Any
 * other constraint failure (a CHECK, a NOT NULL) throws, into the completion write's
 * log-and-roll-back path, rather than dropping the row silently as `INSERT OR IGNORE` would.
 * Returns whether a row was written.
 */
export function insertTaskOutcome(row: TaskOutcomeInsert): boolean {
  const settledAt = row.outcome === null ? null : row.recordedAt;
  const result = openDb()
    .prepare(
      `INSERT INTO task_outcomes (
         id, task_id, completed_at, episode_id, session_id, repo_root, task_title, task_kind,
         origin_surface, outcome, reason, retro_reasons, review_id, retro_task_id,
         work_pr_url, work_merged_at, work_merge_sha, recorded_at, settled_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id, completed_at) DO NOTHING`,
    )
    .run(
      row.id, row.taskId, row.completedAt, row.episodeId, row.sessionId, row.repoRoot, row.taskTitle, row.taskKind,
      row.origin, row.outcome, row.reason, JSON.stringify(row.retroReasons), row.reviewId, row.retroTaskId,
      row.workPrUrl, row.workMergedAt, row.workMergeSha, row.recordedAt, settledAt, row.recordedAt,
    );
  return Number(result.changes) > 0;
}

/**
 * Where a task was started (`tasks.origin_surface`), or null for a dashboard task. Read here
 * rather than through `home-dispatch/caller.ts`'s `taskOriginOf`: that module's imports, under the
 * completion write both writers of `done` call, close a module-initialization cycle.
 */
export function taskOriginSurface(taskId: string): OutcomeOrigin | null {
  const row = openDb().prepare(`SELECT origin_surface FROM tasks WHERE id = ?`).get(taskId) as { origin_surface: string | null } | undefined;
  const surface = row?.origin_surface ?? null;
  return (OUTCOME_ORIGINS as readonly string[]).includes(surface ?? "") ? (surface as OutcomeOrigin) : null;
}

/** Remember that a session's human steered it. First observation wins; idempotent. */
export function recordSessionRetroCorrection(sessionId: string, observedAt: number): void {
  openDb()
    .prepare(`INSERT OR IGNORE INTO session_retro_corrections (session_id, observed_at) VALUES (?, ?)`)
    .run(sessionId, observedAt);
}

/**
 * Carry a session's correction signal to the session that takes over its managed episode (receipt
 * or transfer adoption), so a completion recorded under the new session still sees it. Keeps the
 * original observation time; a no-op when the old session has none or the new one already has one.
 */
export function carrySessionRetroCorrection(fromSessionId: string, toSessionId: string): void {
  openDb()
    .prepare(`INSERT OR IGNORE INTO session_retro_corrections (session_id, observed_at)
      SELECT ?, observed_at FROM session_retro_corrections WHERE session_id = ?`)
    .run(toSessionId, fromSessionId);
}

export function hasSessionRetroCorrection(sessionId: string): boolean {
  return Boolean(openDb().prepare(`SELECT 1 FROM session_retro_corrections WHERE session_id = ?`).get(sessionId));
}

/** Delete correction signals older than the retention window. Returns how many went. */
export function pruneSessionRetroCorrections(now: number, maxAgeMs = SESSION_RETRO_CORRECTION_MAX_AGE_MS): number {
  const result = openDb()
    .prepare(`DELETE FROM session_retro_corrections WHERE observed_at < ?`)
    .run(now - maxAgeMs);
  return Number(result.changes);
}

/** The filters a list query reduces to, already validated. */
export interface OutcomeRowFilter {
  repo?: string;
  task?: string;
  outcome?: TaskOutcomeValue;
  pending?: boolean;
  origin?: OutcomeOrigin | "dashboard";
  updatedAfter?: number;
  /** Strictly after this `(completedAt, id)` in newest-first order. */
  before?: { completedAt: number; id: string };
  limit: number;
}

export function listTaskOutcomeRows(filter: OutcomeRowFilter): TaskOutcome[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.repo !== undefined) { where.push("repo_root = ?"); args.push(filter.repo); }
  if (filter.task !== undefined) { where.push("task_id = ?"); args.push(filter.task); }
  if (filter.outcome !== undefined) { where.push("outcome = ?"); args.push(filter.outcome); }
  if (filter.pending === true) where.push("outcome IS NULL");
  if (filter.pending === false) where.push("outcome IS NOT NULL");
  if (filter.origin === "dashboard") where.push("origin_surface IS NULL");
  else if (filter.origin !== undefined) { where.push("origin_surface = ?"); args.push(filter.origin); }
  if (filter.updatedAfter !== undefined) { where.push("updated_at > ?"); args.push(filter.updatedAfter); }
  if (filter.before) {
    where.push("(completed_at < ? OR (completed_at = ? AND id < ?))");
    args.push(filter.before.completedAt, filter.before.completedAt, filter.before.id);
  }
  const rows = openDb()
    .prepare(
      `SELECT * FROM task_outcomes
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY completed_at DESC, id DESC
        LIMIT ?`,
    )
    .all(...args, filter.limit) as unknown as TaskOutcomeRow[];
  return withLessons(rows);
}

export function getTaskOutcomeRow(id: string): TaskOutcome | null {
  const row = openDb().prepare(`SELECT * FROM task_outcomes WHERE id = ?`).get(id) as unknown as TaskOutcomeRow | undefined;
  return row ? withLessons([row])[0]! : null;
}

/** Every outcome row for a task, newest completion first. */
export function taskOutcomeRowsForTask(taskId: string): TaskOutcome[] {
  const rows = openDb()
    .prepare(`SELECT * FROM task_outcomes WHERE task_id = ? ORDER BY completed_at DESC, id DESC`)
    .all(taskId) as unknown as TaskOutcomeRow[];
  return withLessons(rows);
}

export interface LessonRowFilter {
  repo?: string;
  task?: string;
  state?: LessonState;
  updatedAfter?: number;
  /** Strictly after this key in newest-first order. */
  before?: { updatedAt: number; outcomeId: string; repoRoot: string; path: string };
  limit: number;
}

const LESSON_SELECT = `SELECT l.*, o.task_id AS task_id FROM task_outcome_lessons l
  JOIN task_outcomes o ON o.id = l.outcome_id`;

export function listLessonRows(filter: LessonRowFilter): LessonRecord[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.repo !== undefined) { where.push("l.repo_root = ?"); args.push(filter.repo); }
  if (filter.task !== undefined) { where.push("o.task_id = ?"); args.push(filter.task); }
  if (filter.state !== undefined) { where.push("l.state = ?"); args.push(filter.state); }
  if (filter.updatedAfter !== undefined) { where.push("l.updated_at > ?"); args.push(filter.updatedAfter); }
  if (filter.before) {
    const b = filter.before;
    where.push(`(l.updated_at < ? OR (l.updated_at = ? AND (l.outcome_id, l.repo_root, l.path) < (?, ?, ?)))`);
    args.push(b.updatedAt, b.updatedAt, b.outcomeId, b.repoRoot, b.path);
  }
  const rows = openDb()
    .prepare(
      `${LESSON_SELECT}
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY l.updated_at DESC, l.outcome_id DESC, l.repo_root DESC, l.path DESC
        LIMIT ?`,
    )
    .all(...args, filter.limit) as unknown as LessonRow[];
  return rows.map(toLesson);
}

/** Attach each row's lessons with one read for the whole page. */
function withLessons(rows: TaskOutcomeRow[]): TaskOutcome[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const lessons = openDb()
    .prepare(
      `${LESSON_SELECT}
        WHERE l.outcome_id IN (${ids.map(() => "?").join(", ")})
        ORDER BY l.repo_root, l.path`,
    )
    .all(...ids) as unknown as LessonRow[];
  const byOutcome = new Map<string, LessonRecord[]>();
  for (const lesson of lessons) {
    const list = byOutcome.get(lesson.outcome_id) ?? [];
    list.push(toLesson(lesson));
    byOutcome.set(lesson.outcome_id, list);
  }
  return rows.map((row) => toOutcome(row, byOutcome.get(row.id) ?? []));
}

function toOutcome(row: TaskOutcomeRow, lessons: LessonRecord[]): TaskOutcome {
  return {
    id: row.id,
    taskId: row.task_id,
    taskTitle: row.task_title,
    taskKind: row.task_kind as TaskKind,
    origin: row.origin_surface as OutcomeOrigin | null,
    repoRoot: row.repo_root,
    sessionId: row.session_id,
    episodeId: row.episode_id,
    completedAt: Number(row.completed_at),
    outcome: row.outcome as TaskOutcomeValue | null,
    reason: row.reason as OutcomeReason,
    retroReasons: parseRetroReasons(row.retro_reasons),
    reviewId: row.review_id,
    retroTaskId: row.retro_task_id,
    workPr: row.work_pr_url
      ? {
          url: row.work_pr_url,
          mergedAt: row.work_merged_at === null ? null : Number(row.work_merged_at),
          mergeSha: row.work_merge_sha,
        }
      : null,
    lessons,
    recordedAt: Number(row.recorded_at),
    settledAt: row.settled_at === null ? null : Number(row.settled_at),
    updatedAt: Number(row.updated_at),
  };
}

function toLesson(row: LessonRow): LessonRecord {
  const num = (value: number | null) => (value === null ? null : Number(value));
  return {
    outcomeId: row.outcome_id,
    taskId: row.task_id,
    repoRoot: row.repo_root,
    path: row.path,
    change: row.change as LessonChange,
    contentSha256: row.content_sha256,
    commit: row.commit_sha,
    reviewId: row.review_id,
    state: row.state as LessonState,
    approval: row.approval,
    prUrl: row.pr_url,
    mergeSha: row.merge_sha,
    publishedAt: num(row.published_at),
    publishedSha256: row.published_sha256,
    receiptProblem: row.receipt_problem,
    approvedAt: num(row.approved_at),
    committedAt: num(row.committed_at),
    updatedAt: Number(row.updated_at),
  };
}

/** A stored reasons array, keeping only known values in their fixed order. */
function parseRetroReasons(raw: string): RetroReason[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return RETRO_REASONS.filter((reason) => parsed.includes(reason));
}
