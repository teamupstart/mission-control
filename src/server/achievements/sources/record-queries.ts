// The read-only queries behind the record-backed achievements (`records.ts`).
//
// Each answers one question, "is there a record that earns this achievement?", over tables the
// daemon already keeps. The same query serves the one-time backfill and every live re-read, so an
// achievement earned before achievements were turned on and one earned afterwards are judged by
// the same rule. Nothing here writes, and nothing here adds an actor: "you did it" is read only
// from a record that already names who acted (`isAchievementOperator`).
//
// A tour's own work never counts: a task labelled `tour-demo` (`notTourDemoTaskSql`), the
// sessions that ran one (`TOUR_DEMO_SESSIONS_SQL`) for records keyed by session, and an ensemble
// whose members ran one (`notTourDemoEnsembleSql`).

import type { DatabaseSync } from "node:sqlite";
import { BUILTIN_WORKFLOW_ID_PREFIX } from "@shared/builtin-workflow.ts";
import type { ReportReadBy } from "@shared/reports.ts";
import { BUILTIN_RESIDENT_PROFILE_ID_PREFIX } from "@shared/residents.ts";
import { isShippingTaskKind } from "@shared/task.ts";
import { TASK_KINDS, type ReviewActor, type ReviewKind, type ReviewStatus, type TaskKind } from "@shared/types.ts";
import { isApprovingActor } from "@shared/review-item.ts";
import { pullRequestKey, pullRequestRepoKey } from "../../db.ts";
import { isAchievementOperator } from "../actors.ts";
import { notTourDemoEnsembleSql, notTourDemoTaskSql, TOUR_DEMO_SESSIONS_SQL } from "../exclusions.ts";
import { approvesFinalBundle, spokenDeliverySql } from "./outcomes.ts";

const NOT_TOUR = notTourDemoTaskSql("t");
const NOT_TOUR_SESSION = (column: string) => `${column} NOT IN (${TOUR_DEMO_SESSIONS_SQL})`;

/** The review kinds an agent pushes for the operator to review: a diff, a plan, a plan's decisions. */
export const REVIEWED_KINDS: readonly ReviewKind[] = ["diff", "plan", "plan-decisions"];
/** The settled statuses of such a review that are a review: approved, changes requested, decided. */
export const REVIEWED_STATUSES: readonly ReviewStatus[] = ["approved", "rejected", "answered"];
/** How a report left to read by the operator's own action: Mark read, or a reply. */
export const OPERATOR_REPORT_READS: readonly ReportReadBy[] = ["mark-read", "reply"];
/** The task kinds that ship by pull request, so a phase of one of these ships by merging. */
const PR_TASK_KINDS: readonly TaskKind[] = TASK_KINDS.filter(isShippingTaskKind);

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ");

function exists(db: DatabaseSync, sql: string, ...params: Array<string | number>): boolean {
  return db.prepare(sql).get(...params) !== undefined;
}

/**
 * The id of every task whose PRIMARY repository's pull request merged: stamped on the task's
 * current or historical work-episode binding. An SQL fragment for `IN (...)`.
 */
const PRIMARY_MERGED_TASK_IDS_SQL = `
  SELECT task_id FROM task_work_episode_bindings WHERE task_id IS NOT NULL AND pr_url IS NOT NULL AND merged_at IS NOT NULL
  UNION SELECT task_id FROM historical_task_work_episode_bindings
    WHERE task_id IS NOT NULL AND pr_url IS NOT NULL AND merged_at IS NOT NULL
`;

/** SQL true when the `work_episode_prs` row aliased `alias` (a secondary repository's) merged. */
const secondaryMergedSql = (alias: string) => `(${alias}.merged_at IS NOT NULL OR ${alias}.pr_state = 'merged')`;

/**
 * The id of every task with a merged pull request, as Phase 1's outcomes read a merge: stamped on
 * the task's current or historical work-episode binding, on a secondary repository's row, or on
 * a pull request its agent created. An SQL fragment for `IN (...)`.
 */
const MERGED_TASK_IDS_SQL = `${PRIMARY_MERGED_TASK_IDS_SQL}
  UNION SELECT p.task_id FROM work_episode_prs p WHERE p.task_id IS NOT NULL AND ${secondaryMergedSql("p")}
  UNION SELECT task_id FROM work_episode_sibling_prs WHERE task_id IS NOT NULL AND (merged_at IS NOT NULL OR pr_state = 'merged')
`;

/** Bring your own work: a task source filed a backlog item (a task carrying its `source_id`). */
export function taskSourceFiledWork(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM tasks t WHERE t.source_id IS NOT NULL AND ${NOT_TOUR} LIMIT 1`);
}

/** The distinct actors who settled reviews of these kinds and statuses, outside a tour. */
function reviewActors(db: DatabaseSync, kinds: readonly ReviewKind[], statuses: readonly ReviewStatus[]): Array<ReviewActor | null> {
  return (db.prepare(`SELECT DISTINCT r.resolved_by AS resolvedBy FROM reviews r
    WHERE r.kind IN (${placeholders(kinds)}) AND r.status IN (${placeholders(statuses)})
      AND r.resolved_by IS NOT NULL AND ${NOT_TOUR_SESSION("r.session_id")}`)
    .all(...kinds, ...statuses) as Array<{ resolvedBy: ReviewActor | null }>).map((row) => row.resolvedBy);
}

/**
 * Reviewer: the operator approved, requested changes on, or decided a diff or plan an agent pushed
 * for review. Only a review whose `resolved_by` names the operator counts; Foreman, a standing
 * approval, a session driving another, a plain home answer and an older row with no actor do not.
 */
export function operatorReviewed(db: DatabaseSync): boolean {
  return reviewActors(db, REVIEWED_KINDS, REVIEWED_STATUSES).some(isAchievementOperator);
}

/** Answered: the operator answered an agent's question card (an `input` review), not Foreman. */
export function operatorAnswered(db: DatabaseSync): boolean {
  return reviewActors(db, ["input"], ["answered"]).some(isAchievementOperator);
}

/** Read the report: a report left to read by Mark read or by a reply. */
export function operatorReadReport(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM reports r WHERE r.read_by IN (${placeholders(OPERATOR_REPORT_READS)})
    AND ${NOT_TOUR_SESSION("r.session_id")} LIMIT 1`, ...OPERATOR_REPORT_READS);
}

/** Archivist: a report published to the archive as a scout. */
export function reportPublished(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM reports r WHERE r.published_archive_key IS NOT NULL
    AND ${NOT_TOUR_SESSION("r.session_id")} LIMIT 1`);
}

/** Speak up: a message the operator spoke was delivered to an agent. */
export function spokenMessageDelivered(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM operator_request_deliveries d WHERE ${spokenDeliverySql("d")} LIMIT 1`);
}

/** How close together the three spoken messages of All stations must be: 15 minutes. */
export const ALL_STATIONS_WINDOW_MS = 15 * 60_000;
/** How many residents, each of a different profile, All stations needs answering. */
export const ALL_STATIONS_PROFILES = 3;

/**
 * All stations: three messages the operator spoke, each delivered to a resident run of a different
 * profile (built-in profiles count) and each answered (`final_record_id`, stamped when the
 * resident's written reply is bound to that request), all delivered within 15 minutes, with all
 * three runs open at the latest delivery (`created_at` at or before it, `ended_at` unset or after).
 *
 * Read from the latest of the three: a delivery qualifies when two others, to two more profiles,
 * were delivered in the 15 minutes up to it, and all three runs were open at its time. The rows
 * are read once, oldest first, and each window is scanned back from its latest delivery, so a long
 * voice history costs one pass rather than one query per delivery. Deliveries at the same moment
 * are each read as the latest in turn, so their order among themselves does not matter.
 */
export function allStationsAnswered(db: DatabaseSync): boolean {
  const rows = db.prepare(`SELECT d.delivered_at AS at, r.profile_id AS profile, r.created_at AS createdAt, r.ended_at AS endedAt
    FROM operator_request_deliveries d JOIN resident_runs r ON r.id = d.resident_run_id
    WHERE ${spokenDeliverySql("d")} AND d.final_record_id IS NOT NULL
    ORDER BY d.delivered_at`).all() as Array<{ at: number; profile: string; createdAt: number; endedAt: number | null }>;
  const openAt = (row: (typeof rows)[number], at: number) => row.createdAt <= at && (row.endedAt === null || row.endedAt > at);
  for (let latest = 0; latest < rows.length; latest++) {
    const { at, profile } = rows[latest]!;
    if (!openAt(rows[latest]!, at)) continue;
    const profiles = new Set([profile]);
    for (let earlier = latest - 1; earlier >= 0 && rows[earlier]!.at >= at - ALL_STATIONS_WINDOW_MS; earlier--) {
      if (openAt(rows[earlier]!, at)) profiles.add(rows[earlier]!.profile);
      if (profiles.size >= ALL_STATIONS_PROFILES) return true;
    }
  }
  return false;
}

/**
 * Workflow author: a workflow the operator made (not a built-in, whose ids all carry
 * `BUILTIN_WORKFLOW_ID_PREFIX`) has a published version, and a run of that version completed.
 * Completed runs are pruned after 30 days, so only a recent run can backfill.
 */
export function authoredWorkflowRan(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM workflow_definitions w
    JOIN workflow_versions v ON v.workflow_id = w.id
    JOIN workflow_runs r ON r.workflow_version_id = v.id
    LEFT JOIN workflow_bindings b ON b.id = r.binding_id
    WHERE substr(w.id, 1, ?) != ? AND r.status = 'completed'
      AND (b.session_id IS NULL OR ${NOT_TOUR_SESSION("b.session_id")})
    LIMIT 1`, BUILTIN_WORKFLOW_ID_PREFIX.length, BUILTIN_WORKFLOW_ID_PREFIX);
}

/** Ensemble conductor: an ensemble run completed, outside a tour. */
export function ensembleCompleted(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM ensemble_runs e WHERE e.status = 'completed' AND ${notTourDemoEnsembleSql("e")} LIMIT 1`);
}

/** On the calendar: a recurring mission exists or existed. Archiving deletes nothing, so it counts too. */
export function scheduleCreated(db: DatabaseSync): boolean {
  return exists(db, "SELECT 1 FROM mission_schedules LIMIT 1");
}

/** Standing orders, recurring-mission path: a task a schedule filed has a merged pull request. */
export function scheduledTaskMerged(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM tasks t WHERE t.schedule_id IS NOT NULL AND ${NOT_TOUR}
    AND t.id IN (${MERGED_TASK_IDS_SQL}) LIMIT 1`);
}

/** Your own resident: a resident profile that is not a built-in one (built-in ids carry `builtin:`). */
export function ownResidentProfile(db: DatabaseSync): boolean {
  return exists(db, "SELECT 1 FROM resident_profiles WHERE substr(id, 1, ?) != ? LIMIT 1",
    BUILTIN_RESIDENT_PROFILE_ID_PREFIX.length, BUILTIN_RESIDENT_PROFILE_ID_PREFIX);
}

/** Trusted hands: YOLO mode merged a pull request (`inspector_prs.merged_at` is stamped only then). */
export function yoloMerged(db: DatabaseSync): boolean {
  return exists(db, `SELECT 1 FROM inspector_prs p WHERE p.merged_at IS NOT NULL
    AND (p.session_id IS NULL OR ${NOT_TOUR_SESSION("p.session_id")}) LIMIT 1`);
}

/**
 * Cross-repository ship: one task with two or more repositories, its primary and at least one
 * attached in `task_repos` (which holds only the secondary ones), whose pull request merged in
 * every one. A merge is read as `MERGED_TASK_IDS_SQL` reads it:
 *
 * - each secondary repository's on its `work_episode_prs` row, matched by repository;
 * - the primary's on the task's current or historical work-episode binding, or on a pull request
 *   the task's agent created (`work_episode_sibling_prs`) that is not known to be outside the
 *   primary checkout (`in_checkout_repo = 0`) and is not in one of the task's secondary
 *   repositories.
 *
 * A secondary repository whose pull request never opened or never merged holds it back.
 */
export function crossRepositoryShipped(db: DatabaseSync): boolean {
  const secondary = "r.task_id = t.id AND r.repo_root != t.repo_root";
  const candidates = (db.prepare(`SELECT t.id AS id,
      t.id IN (${PRIMARY_MERGED_TASK_IDS_SQL}) AS bindingMerged
    FROM tasks t WHERE ${NOT_TOUR}
      AND EXISTS (SELECT 1 FROM task_repos r WHERE ${secondary})
      AND NOT EXISTS (SELECT 1 FROM task_repos r WHERE ${secondary} AND NOT EXISTS (
        SELECT 1 FROM work_episode_prs p WHERE p.task_id = t.id AND p.repo_root = r.repo_root AND ${secondaryMergedSql("p")}))`)
    .all() as Array<{ id: string; bindingMerged: number }>);
  const secondaryRepos = db.prepare("SELECT pr_url AS prUrl FROM work_episode_prs WHERE task_id = ?");
  const createdMerged = db.prepare(`SELECT pr_url AS prUrl FROM work_episode_sibling_prs
    WHERE task_id = ? AND (merged_at IS NOT NULL OR pr_state = 'merged') AND (in_checkout_repo IS NULL OR in_checkout_repo != 0)`);
  for (const candidate of candidates) {
    if (candidate.bindingMerged) return true;
    const elsewhere = new Set((secondaryRepos.all(candidate.id) as Array<{ prUrl: string }>)
      .map((row) => pullRequestRepoKey(row.prUrl) ?? row.prUrl));
    const primary = (createdMerged.all(candidate.id) as Array<{ prUrl: string }>)
      .some((row) => !elsewhere.has(pullRequestRepoKey(row.prUrl) ?? row.prUrl));
    if (primary) return true;
  }
  return false;
}

/**
 * Right first time: a managed plan approved at its first revision, by any actor the publication
 * gate accepts as approval (the same rule as First plan).
 */
export function planApprovedAtFirstRevision(db: DatabaseSync): boolean {
  const rows = db.prepare(`SELECT r.resolved_by AS resolvedBy, r.selections AS selections
    FROM managed_plan_reviews m
    JOIN reviews r ON r.id = m.review_id
    LEFT JOIN tasks t ON t.id = m.task_id
    WHERE m.revision = 1 AND r.status = 'answered' AND r.selections IS NOT NULL
      AND (t.id IS NULL OR ${NOT_TOUR})`).all() as Array<{ resolvedBy: ReviewActor | null; selections: string }>;
  return rows.some((row) => isApprovingActor(row.resolvedBy) && approvesFinalBundle(row.selections));
}

/**
 * Stack landed: every pull request in a stacked chain of two or more merged. Two records hold a
 * stack, and either counts:
 *
 * - A **stacked task chain**: a task dispatched onto its prerequisite's open pull request
 *   (`tasks.stack_parent_task_id`). A stacked task whose pull request merged counts when every
 *   task down its chain, to the one cut from the default branch, also merged.
 * - A **work episode's stack**: two or more pull requests one session's agent created in the same
 *   repository in one episode (`work_episode_sibling_prs`, with the episode's primary pull
 *   request), every one merged. A pull request opened from a branch not built on the episode's own
 *   (`needs_decision`) is not part of the stack.
 */
export function stackLanded(db: DatabaseSync): boolean {
  return taskStackLanded(db) || episodeStackLanded(db);
}

function taskStackLanded(db: DatabaseSync): boolean {
  const merged = new Set((db.prepare(`SELECT t.id FROM tasks t WHERE ${NOT_TOUR} AND t.id IN (${MERGED_TASK_IDS_SQL})`)
    .all() as Array<{ id: string }>).map((row) => row.id));
  const parentOf = new Map((db.prepare(`SELECT t.id, t.stack_parent_task_id AS parent FROM tasks t
    WHERE t.stack_parent_task_id IS NOT NULL AND ${NOT_TOUR}`).all() as Array<{ id: string; parent: string }>)
    .map((row) => [row.id, row.parent]));
  for (const child of parentOf.keys()) {
    if (!merged.has(child)) continue;
    const seen = new Set([child]);
    let current = parentOf.get(child);
    let landed = true;
    while (current !== undefined) {
      if (seen.has(current) || !merged.has(current)) { landed = false; break; }
      seen.add(current);
      current = parentOf.get(current);
    }
    if (landed) return true;
  }
  return false;
}

function episodeStackLanded(db: DatabaseSync): boolean {
  const rows = db.prepare(`
    WITH stacked(episode_id) AS (
      SELECT DISTINCT s.episode_id FROM work_episode_sibling_prs s JOIN tasks t ON t.id = s.task_id WHERE ${NOT_TOUR}
    )
    SELECT s.episode_id AS episodeId, s.pr_url AS prUrl, (s.merged_at IS NOT NULL OR s.pr_state = 'merged') AS merged
      FROM work_episode_sibling_prs s JOIN stacked USING (episode_id) WHERE s.needs_decision = 0
    UNION ALL SELECT b.episode_id, b.pr_url, b.merged_at IS NOT NULL
      FROM task_work_episode_bindings b JOIN stacked USING (episode_id) WHERE b.pr_url IS NOT NULL
    UNION ALL SELECT h.episode_id, h.pr_url, h.merged_at IS NOT NULL
      FROM historical_task_work_episode_bindings h JOIN stacked USING (episode_id) WHERE h.pr_url IS NOT NULL
  `).all() as Array<{ episodeId: string; prUrl: string; merged: number }>;
  // One stack per episode and repository; one pull request recorded twice is one pull request,
  // and it is merged when any of its records says so.
  const stacks = new Map<string, Map<string, boolean>>();
  for (const row of rows) {
    const stack = `${row.episodeId}\u0000${pullRequestRepoKey(row.prUrl) ?? row.prUrl}`;
    const prs = stacks.get(stack) ?? new Map<string, boolean>();
    const key = pullRequestKey(row.prUrl);
    prs.set(key, (prs.get(key) ?? false) || Boolean(row.merged));
    stacks.set(stack, prs);
  }
  return [...stacks.values()].some((prs) => prs.size >= 2 && [...prs.values()].every(Boolean));
}

/**
 * Plan to production: a plan task's work unit, whose phase tasks (the tasks its session created
 * that ship by pull request, other than any it cancelled) all have a merged pull request. A unit
 * with no such phase task is not a phased plan.
 */
export function phasedPlanShipped(db: DatabaseSync): boolean {
  const phase = `c.work_unit_id = p.work_unit_id AND c.id != p.id AND c.kind IN (${placeholders(PR_TASK_KINDS)})
    AND c.status != 'cancelled' AND ${notTourDemoTaskSql("c")}`;
  return exists(db, `SELECT 1 FROM tasks p WHERE p.kind = 'plan' AND p.work_unit_id IS NOT NULL AND ${notTourDemoTaskSql("p")}
    AND EXISTS (SELECT 1 FROM tasks c WHERE ${phase})
    AND NOT EXISTS (SELECT 1 FROM tasks c WHERE ${phase} AND c.id NOT IN (${MERGED_TASK_IDS_SQL}))
    LIMIT 1`, ...PR_TASK_KINDS, ...PR_TASK_KINDS);
}
