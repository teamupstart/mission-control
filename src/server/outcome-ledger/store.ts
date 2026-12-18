import type {
  LessonChange,
  LessonRecord,
  LessonState,
  OutcomeOrigin,
  OutcomeReason,
  RetroReason,
  RetroReportResult,
  TaskOutcome,
  TaskOutcomeValue,
} from "@shared/outcome-ledger.ts";
import { LESSON_CHANGES, OUTCOME_ORIGINS, RETRO_REASONS } from "@shared/outcome-ledger.ts";
import type { TaskKind } from "@shared/types.ts";
import { openDb } from "../db.ts";
import { LESSON_RECORDED_BEFORE_APPROVAL_KEYS } from "./problems.ts";

// The outcome ledger's SQL, and the only module that writes its tables. The schema lives in
// `migrate()` in `src/server/db.ts` (schemas 121, 122 and 123); the shapes are
// `src/shared/outcome-ledger.ts`.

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

// ---- retro reports (schema 122) ----

/**
 * One memory file change a retro's commits made, computed by the daemon at report time, with its
 * receipt (`receipt.ts`). A report stored before receipts has only the first five fields: its
 * lessons attach as `committed` with `approval: null` and `recorded before approval keys`.
 */
export interface LessonDraft {
  repoRoot: string;
  path: string;
  change: LessonChange;
  contentSha256: string | null;
  commit: string;
  /** The front matter `approval:` value at `commit`; null for `removed`, or when it had none. */
  approval?: string | null;
  /** Where the receipt checks left the lesson. Absent on a report stored before receipts. */
  state?: Extract<LessonState, "approved" | "committed">;
  receiptProblem?: string | null;
  /** The reporting task's work episode at report time, whose pull request carries the commit. */
  carrierEpisodeId?: string | null;
}

/** A commit a report named, resolved to its full sha in the repository that holds it. */
export interface ReportCommit {
  repoRoot: string;
  sha: string;
}

export interface RetroReport {
  id: string;
  taskId: string;
  episodeKey: string;
  sessionId: string;
  reporterTaskId: string;
  reviewId: string | null;
  result: RetroReportResult;
  commits: ReportCommit[];
  lessons: LessonDraft[];
  outcomeId: string | null;
  reportedAt: number;
  attachedAt: number | null;
  updatedAt: number;
}

interface RetroReportRow {
  id: string;
  task_id: string;
  episode_key: string;
  session_id: string;
  reporter_task_id: string;
  review_id: string | null;
  result: string;
  commits: string;
  lessons: string;
  outcome_id: string | null;
  reported_at: number;
  attached_at: number | null;
  updated_at: number;
}

/** The key a completion and a report are matched on: the work episode id, or `none`. */
export function episodeKeyOf(episodeId: string | null): string {
  return episodeId ?? "none";
}

/**
 * Store a report. Throws on a second unattached report for the same target, or a second report
 * for the same outcome row. The caller checks both first, in the same transaction, so a throw
 * here is a race the unique indexes refused.
 */
export function insertRetroReport(report: RetroReport): void {
  openDb()
    .prepare(
      `INSERT INTO retro_outcome_reports (
         id, task_id, episode_key, session_id, reporter_task_id, review_id, result, commits, lessons,
         outcome_id, reported_at, attached_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      report.id, report.taskId, report.episodeKey, report.sessionId, report.reporterTaskId, report.reviewId,
      report.result, JSON.stringify(report.commits), JSON.stringify(report.lessons),
      report.outcomeId, report.reportedAt, report.attachedAt, report.updatedAt,
    );
}

/** The one open report (unattached, unretired) waiting for a completion of this target, if any. */
export function unattachedRetroReport(taskId: string, episodeKey: string): RetroReport | null {
  const row = openDb()
    .prepare(`SELECT * FROM retro_outcome_reports
      WHERE task_id = ? AND episode_key = ? AND outcome_id IS NULL AND retired_at IS NULL`)
    .get(taskId, episodeKey) as unknown as RetroReportRow | undefined;
  return row ? toReport(row) : null;
}

/**
 * The waiting report a completion of this task takes: the one filed under the completion's own
 * episode, else the newest open report for the task. The fallback covers an episode that rolled
 * over after the report was filed (a rebind to a new work episode while the task ran): the
 * report was filed for this task's next completion, which this is. Only open reports count,
 * because the completion that takes one retires the rest (`retireWaitingRetroReports`), so a
 * report from an earlier completion cycle never settles a later one.
 */
export function waitingRetroReportForCompletion(taskId: string, episodeKey: string): RetroReport | null {
  const row = openDb()
    .prepare(`SELECT * FROM retro_outcome_reports WHERE task_id = ? AND outcome_id IS NULL AND retired_at IS NULL
      ORDER BY (episode_key = ?) DESC, reported_at DESC, id DESC LIMIT 1`)
    .get(taskId, episodeKey) as unknown as RetroReportRow | undefined;
  return row ? toReport(row) : null;
}

/**
 * Close the cycle a completion ended: retire the task's other open reports, those it did not
 * take. They stay stored, for the record, but can no longer attach or block a new report.
 * Returns how many were retired.
 */
export function retireWaitingRetroReports(taskId: string, takenId: string, at: number): number {
  const result = openDb()
    .prepare(`UPDATE retro_outcome_reports SET retired_at = ?, updated_at = ?
      WHERE task_id = ? AND id <> ? AND outcome_id IS NULL AND retired_at IS NULL`)
    .run(at, at, taskId, takenId);
  return Number(result.changes);
}

/** The open report (not attached, not retired) a retro filed for this review, if any: the retro told the ledger what it wrote, and the task's completion has not attached it yet. */
export function waitingRetroReportForReview(reviewId: string): RetroReport | null {
  const row = openDb()
    .prepare(`SELECT * FROM retro_outcome_reports WHERE review_id = ? AND outcome_id IS NULL AND retired_at IS NULL
      ORDER BY reported_at DESC, id DESC LIMIT 1`)
    .get(reviewId) as unknown as RetroReportRow | undefined;
  return row ? toReport(row) : null;
}

/** The report attached to an outcome row, if any. */
export function retroReportForOutcome(outcomeId: string): RetroReport | null {
  const row = openDb()
    .prepare(`SELECT * FROM retro_outcome_reports WHERE outcome_id = ?`)
    .get(outcomeId) as unknown as RetroReportRow | undefined;
  return row ? toReport(row) : null;
}

/** Mark a stored, unattached report attached to an outcome row. Returns whether it changed. */
export function markRetroReportAttached(reportId: string, outcomeId: string, at: number): boolean {
  const result = openDb()
    .prepare(`UPDATE retro_outcome_reports SET outcome_id = ?, attached_at = ?, updated_at = ?
      WHERE id = ? AND outcome_id IS NULL AND retired_at IS NULL`)
    .run(outcomeId, at, at, reportId);
  return Number(result.changes) > 0;
}

/** What a retro result writes onto an outcome row. */
export interface OutcomeSettlement {
  outcome: TaskOutcomeValue;
  reason: OutcomeReason;
  reviewId: string | null;
  /** The post-merge follow-up that settled the row, or null to keep the row's value. */
  retroTaskId: string | null;
  at: number;
}

/**
 * Settle a row that is still open to a retro result: `retro-pending`, or `clean` (a real retro
 * result is stronger evidence than the classification). A settled retro result never changes,
 * so any other row is left alone. Returns whether the row changed.
 */
export function settleTaskOutcome(outcomeId: string, settlement: OutcomeSettlement): boolean {
  const result = openDb()
    .prepare(
      `UPDATE task_outcomes SET outcome = ?, reason = ?, review_id = ?, retro_task_id = COALESCE(?, retro_task_id),
         settled_at = ?, updated_at = ?
       WHERE id = ? AND reason IN ('retro-pending', 'clean')`,
    )
    .run(
      settlement.outcome, settlement.reason, settlement.reviewId, settlement.retroTaskId,
      settlement.at, settlement.at, outcomeId,
    );
  return Number(result.changes) > 0;
}

/**
 * Write a report's lesson rows under the outcome row it attached to, with the state, `approval`
 * and `receipt_problem` the receipt checks computed when the report was filed. `approved_at` and
 * `committed_at` are the report's time, not the attachment's: that is when the daemon checked the
 * review and read the commit, and a lesson held at `approved` has no `committed_at`. `pr_url` is
 * the carrying pull request when it is already known (`prUrlOf`); the merge columns stay null
 * until publication.
 */
export function insertReportLessons(
  outcomeId: string,
  report: Pick<RetroReport, "lessons" | "reviewId" | "reportedAt">,
  at: number,
  prUrlOf: (lesson: LessonDraft) => string | null = () => null,
): void {
  if (report.lessons.length === 0) return;
  if (report.reviewId === null) throw new Error("a lesson needs the review that approved it");
  const insert = openDb().prepare(
    `INSERT INTO task_outcome_lessons (
       outcome_id, repo_root, path, change, content_sha256, commit_sha, review_id, state, approval, pr_url,
       receipt_problem, approved_at, committed_at, recorded_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const lesson of report.lessons) {
    // A report filed before receipts checked nothing: committed as phase 2 recorded it, and said so.
    const state = lesson.state ?? "committed";
    const problem = lesson.state === undefined ? LESSON_RECORDED_BEFORE_APPROVAL_KEYS : lesson.receiptProblem ?? null;
    insert.run(
      outcomeId, lesson.repoRoot, lesson.path, lesson.change, lesson.contentSha256, lesson.commit, report.reviewId,
      state, lesson.approval ?? null, prUrlOf(lesson), problem,
      report.reportedAt, state === "committed" ? report.reportedAt : null, at, at,
    );
  }
}

// ---- publication (schema 123) ----

/** A `committed`, unpublished lesson, with what publication needs to find its pull request. */
export interface PublicationCandidate {
  outcomeId: string;
  repoRoot: string;
  path: string;
  change: LessonChange;
  contentSha256: string | null;
  commit: string;
  prUrl: string | null;
  receiptProblem: string | null;
  /** The outcome row's repository: the primary repository of the task it records. */
  outcomeRepoRoot: string;
  /** The task whose session filed the report, and so whose pull request carries the lesson. */
  reporterTaskId: string | null;
  /** The reporting task's work episode at report time, when the report recorded one. */
  carrierEpisodeId: string | null;
}

/**
 * Every `committed` lesson not yet published, oldest first. Small by construction (at most three
 * lessons per retro, and a lesson leaves the set when it publishes or settles), so the caller
 * filters it in memory.
 */
export function unpublishedLessons(): PublicationCandidate[] {
  const rows = openDb()
    .prepare(
      `SELECT l.outcome_id, l.repo_root, l.path, l.change, l.content_sha256, l.commit_sha, l.pr_url, l.receipt_problem,
              o.repo_root AS outcome_repo_root, r.reporter_task_id, r.lessons AS report_lessons
         FROM task_outcome_lessons l
         JOIN task_outcomes o ON o.id = l.outcome_id
         LEFT JOIN retro_outcome_reports r ON r.outcome_id = l.outcome_id
        WHERE l.state = 'committed' AND l.published_at IS NULL
        ORDER BY l.recorded_at, l.outcome_id, l.repo_root, l.path`,
    )
    .all() as Array<{
      outcome_id: string; repo_root: string; path: string; change: string; content_sha256: string | null;
      commit_sha: string; pr_url: string | null; receipt_problem: string | null; outcome_repo_root: string;
      reporter_task_id: string | null; report_lessons: string | null;
    }>;
  return rows.map((row) => {
    const draft = parseJsonArray(row.report_lessons ?? "[]").find((entry) => {
      const value = entry as Partial<LessonDraft>;
      return value.repoRoot === row.repo_root && value.path === row.path;
    }) as Partial<LessonDraft> | undefined;
    return {
      outcomeId: row.outcome_id,
      repoRoot: row.repo_root,
      path: row.path,
      change: row.change as LessonChange,
      contentSha256: row.content_sha256,
      commit: row.commit_sha,
      prUrl: row.pr_url,
      receiptProblem: row.receipt_problem,
      outcomeRepoRoot: row.outcome_repo_root,
      reporterTaskId: row.reporter_task_id,
      carrierEpisodeId: typeof draft?.carrierEpisodeId === "string" ? draft.carrierEpisodeId : null,
    };
  });
}

type LessonKey = Pick<PublicationCandidate, "outcomeId" | "repoRoot" | "path">;

/**
 * Publish a `committed` lesson: its carrying pull request merged and the file was read at the
 * merge commit. The only move to `published`, and only from `committed`, so a lesson held at
 * `approved` never publishes. The outcome row's `updated_at` moves too, so a reader polling
 * outcomes with `updatedAfter` sees the lesson it carries change. Returns whether it changed.
 */
export function publishLesson(
  key: LessonKey,
  values: { prUrl: string; mergeSha: string; publishedAt: number; publishedSha256: string | null; receiptProblem: string | null; at: number },
): boolean {
  const d = openDb();
  const result = d
    .prepare(
      `UPDATE task_outcome_lessons
          SET state = 'published', pr_url = ?, merge_sha = ?, published_at = ?, published_sha256 = ?,
              receipt_problem = ?, updated_at = ?
        WHERE outcome_id = ? AND repo_root = ? AND path = ? AND state = 'committed' AND published_at IS NULL`,
    )
    .run(
      values.prUrl, values.mergeSha, values.publishedAt, values.publishedSha256, values.receiptProblem, values.at,
      key.outcomeId, key.repoRoot, key.path,
    );
  const changed = Number(result.changes) > 0;
  if (changed) touchOutcome(key.outcomeId, values.at);
  return changed;
}

/**
 * Record what publication learned about a lesson that stays `committed`: its carrying pull
 * request, and a problem that settles it (the file still there at the merge, say). Returns whether
 * it changed.
 */
export function noteLessonPublication(key: LessonKey, values: { prUrl: string | null; receiptProblem: string | null; at: number }): boolean {
  const result = openDb()
    .prepare(
      `UPDATE task_outcome_lessons SET pr_url = COALESCE(pr_url, ?), receipt_problem = ?, updated_at = ?
        WHERE outcome_id = ? AND repo_root = ? AND path = ? AND state = 'committed' AND published_at IS NULL
          AND (pr_url IS NOT COALESCE(pr_url, ?) OR receipt_problem IS NOT ?)`,
    )
    .run(values.prUrl, values.receiptProblem, values.at, key.outcomeId, key.repoRoot, key.path, values.prUrl, values.receiptProblem);
  const changed = Number(result.changes) > 0;
  if (changed) touchOutcome(key.outcomeId, values.at);
  return changed;
}

function touchOutcome(outcomeId: string, at: number): void {
  openDb().prepare(`UPDATE task_outcomes SET updated_at = MAX(updated_at, ?) WHERE id = ?`).run(at, outcomeId);
}

/** A completion row as a report sees it. */
export interface OutcomeRowHead {
  id: string;
  reason: OutcomeReason;
  episodeId: string | null;
}

/** The newest completion row for a task, or for one of its episode keys. */
export function newestTaskOutcomeRow(taskId: string, episodeKey?: string): OutcomeRowHead | null {
  const d = openDb();
  const row = (episodeKey === undefined
    ? d.prepare(`SELECT id, reason, episode_id FROM task_outcomes WHERE task_id = ?
        ORDER BY completed_at DESC, id DESC LIMIT 1`).get(taskId)
    : d.prepare(`SELECT id, reason, episode_id FROM task_outcomes WHERE task_id = ? AND COALESCE(episode_id, 'none') = ?
        ORDER BY completed_at DESC, id DESC LIMIT 1`).get(taskId, episodeKey)) as
    { id: string; reason: string; episode_id: string | null } | undefined;
  return row ? { id: row.id, reason: row.reason as OutcomeReason, episodeId: row.episode_id } : null;
}

/** The row of one exact completion, `(task_id, completed_at)`, the table's unique key. */
export function taskOutcomeRowForCompletion(taskId: string, completedAt: number): OutcomeRowHead | null {
  const row = openDb()
    .prepare(`SELECT id, reason, episode_id FROM task_outcomes WHERE task_id = ? AND completed_at = ?`)
    .get(taskId, completedAt) as { id: string; reason: string; episode_id: string | null } | undefined;
  return row ? { id: row.id, reason: row.reason as OutcomeReason, episodeId: row.episode_id } : null;
}

function toReport(row: RetroReportRow): RetroReport {
  return {
    id: row.id,
    taskId: row.task_id,
    episodeKey: row.episode_key,
    sessionId: row.session_id,
    reporterTaskId: row.reporter_task_id,
    reviewId: row.review_id,
    // The column's CHECK admits only these values.
    result: row.result as RetroReportResult,
    commits: parseJsonArray(row.commits).flatMap((entry) => {
      const value = entry as Partial<ReportCommit>;
      return typeof value.repoRoot === "string" && typeof value.sha === "string" ? [{ repoRoot: value.repoRoot, sha: value.sha }] : [];
    }),
    lessons: parseJsonArray(row.lessons).flatMap((entry): LessonDraft[] => {
      const value = entry as Partial<LessonDraft>;
      if (typeof value.repoRoot !== "string" || typeof value.path !== "string" || typeof value.commit !== "string") return [];
      if (!(LESSON_CHANGES as readonly string[]).includes(value.change ?? "")) return [];
      const draft: LessonDraft = {
        repoRoot: value.repoRoot,
        path: value.path,
        change: value.change as LessonChange,
        contentSha256: typeof value.contentSha256 === "string" ? value.contentSha256 : null,
        commit: value.commit,
      };
      // The receipt fields, only when the report was checked: their absence is what marks a
      // report stored before receipts (`insertReportLessons`).
      if (value.state === "approved" || value.state === "committed") {
        draft.state = value.state;
        draft.approval = typeof value.approval === "string" ? value.approval : null;
        draft.receiptProblem = typeof value.receiptProblem === "string" ? value.receiptProblem : null;
        draft.carrierEpisodeId = typeof value.carrierEpisodeId === "string" ? value.carrierEpisodeId : null;
      }
      return [draft];
    }),
    outcomeId: row.outcome_id,
    reportedAt: Number(row.reported_at),
    attachedAt: row.attached_at === null ? null : Number(row.attached_at),
    updatedAt: Number(row.updated_at),
  };
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
