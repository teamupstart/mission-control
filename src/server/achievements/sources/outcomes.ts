// The outcome achievements: the eight first-time achievements and the seven ladders.
//
// Every one is derived from records the daemon already keeps, so the same read serves the
// backfill and the live evaluation: the backfill reads it once when achievements are first on,
// and the live half re-reads it whenever a write it counts may have happened. Outcomes count
// however they came about, so nothing here asks who acted, except "Plans you approved", which
// counts only approvals the review record attributes to the operator acting by hand
// (`isAchievementOperator`): a standing approval or Foreman approving for them earns First plan,
// which asks only that a plan task's plan was approved, but never a Plans approved tier.
//
// A tour's own work never counts (`notTourDemoTaskSql`). A deleted task takes its rows with it,
// which only stops it counting toward a ladder value that is already stored; nothing unlocked is
// ever taken back.

import type { DatabaseSync } from "node:sqlite";
import { PLAN_APPROVAL_DECISION, PLAN_APPROVAL_OPTION } from "@shared/managed-plans.ts";
import { isApprovingActor } from "@shared/review-item.ts";
import { isAchievementOperator } from "../actors.ts";
import type { PlanDecisionAnswer, ReviewActor, ServerEvent, TaskKind } from "@shared/types.ts";
import { pullRequestKey, pullRequestRepoKey, SYSTEM_RESIDENT_RUNS_SQL } from "../../db.ts";
import { notTourDemoEnsembleSql, notTourDemoTaskSql, rememberTourSessions, TOUR_DEMO_SESSIONS_SQL } from "../exclusions.ts";
import type { AchievementSource, AchievementSourceReading } from "../tracker.ts";

/** A `resident_runs` row Copilot's supervisor did not launch. */
const NOT_SYSTEM_RESIDENT_RUN = `id NOT IN (SELECT id FROM (${SYSTEM_RESIDENT_RUNS_SQL}))`;
/** A task (`t`) that is not one of Copilot's runs. */
const NOT_SYSTEM_RESIDENT_TASK = `t.id NOT IN (SELECT task_id FROM (${SYSTEM_RESIDENT_RUNS_SQL}))`;

/** First-time achievements earned by a merged pull request from a task of this kind. */
const FIRST_MERGE_BY_KIND: Partial<Record<TaskKind, string>> = {
  ship: "first-ship",
  bugfix: "first-fix",
  document: "first-document",
};

const LADDER_IDS = ["prs-shipped", "tasks-completed", "plans-approved", "questions-answered", "ensembles-run", "repositories-shipped"] as const;

const NOT_TOUR = notTourDemoTaskSql("t");

/**
 * Every merged pull request a Mission Control session opened, with its task's kind when a task
 * owns it. A merge is stamped on the task's current or historical work-episode binding (its
 * primary repository), on `work_episode_prs` (a secondary repository), on
 * `work_episode_sibling_prs` (another pull request the episode's agent created), or only on the
 * session's own `session_work_episodes` row (a session with no task). One pull request can
 * appear in more than one; it is counted once. A session-only merge counts toward the ladders
 * but, having no task kind, toward no first-time achievement.
 */
function mergedPullRequests(db: DatabaseSync): Array<{ prUrl: string; kind: TaskKind | null; repoRoot: string | null }> {
  return db.prepare(`
    WITH merged(pr_url, task_id, repo_root) AS (
      SELECT pr_url, task_id, NULL FROM task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NOT NULL
      UNION ALL SELECT pr_url, task_id, NULL FROM historical_task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NOT NULL
      UNION ALL SELECT pr_url, task_id, repo_root FROM work_episode_prs
        WHERE task_id IS NOT NULL AND (merged_at IS NOT NULL OR pr_state = 'merged')
      UNION ALL SELECT pr_url, task_id, NULL FROM work_episode_sibling_prs
        WHERE task_id IS NOT NULL AND (merged_at IS NOT NULL OR pr_state = 'merged')
      UNION ALL SELECT pr_url, NULL, NULL FROM session_work_episodes
        WHERE pr_url IS NOT NULL AND merged_at IS NOT NULL AND session_id NOT IN (${TOUR_DEMO_SESSIONS_SQL})
    )
    SELECT m.pr_url AS prUrl, t.kind AS kind, COALESCE(m.repo_root, t.repo_root) AS repoRoot
    FROM merged m LEFT JOIN tasks t ON t.id = m.task_id
    WHERE m.task_id IS NULL OR (t.id IS NOT NULL AND ${NOT_TOUR})
  `).all() as Array<{ prUrl: string; kind: TaskKind | null; repoRoot: string | null }>;
}

/**
 * Approved plans: whether any plan task's plan was approved (First plan: for a managed plan, by any
 * actor the publication gate accepts; for a legacy plan review, by anyone), and how many distinct
 * plans the operator approved by hand (the Plans approved ladder, `isAchievementOperator`).
 */
function planTaskApprovals(db: DatabaseSync): { firstPlan: boolean; approvedPlans: number } {
  // Managed plans: the final-bundle question answered with Approve, by any actor the publication
  // gate accepts as approval. Its plan task is named on the binding row.
  const managed = db.prepare(`
    SELECT m.plan_id AS planId, r.resolved_by AS resolvedBy, r.selections AS selections, t.kind AS taskKind
    FROM managed_plan_reviews m
    JOIN reviews r ON r.id = m.review_id
    LEFT JOIN tasks t ON t.id = m.task_id
    WHERE r.status = 'answered' AND r.selections IS NOT NULL
      AND (t.id IS NULL OR ${NOT_TOUR})
  `).all() as Array<{ planId: string; resolvedBy: ReviewActor | null; selections: string; taskKind: TaskKind | null }>;
  // A legacy plan review (an agent's plan mode) approved outright. It names only its session.
  const legacy = db.prepare(`
    SELECT r.id AS reviewId, r.resolved_by AS resolvedBy,
      EXISTS (
        SELECT 1 FROM tasks t WHERE t.kind = 'plan' AND ${NOT_TOUR} AND (
          t.session_id = r.session_id
          OR t.id IN (SELECT task_id FROM task_work_episode_bindings WHERE session_id = r.session_id)
          OR t.id IN (SELECT task_id FROM historical_task_work_episode_bindings WHERE session_id = r.session_id)
        )
      ) AS planTask
    FROM reviews r
    WHERE r.kind = 'plan' AND r.status = 'approved' AND r.session_id NOT IN (${TOUR_DEMO_SESSIONS_SQL})
  `).all() as Array<{ reviewId: string; resolvedBy: ReviewActor | null; planTask: number }>;

  let firstPlan = false;
  const plans = new Set<string>();
  for (const row of managed) {
    if (!approvesFinalBundle(row.selections) || !isApprovingActor(row.resolvedBy)) continue;
    if (isAchievementOperator(row.resolvedBy)) plans.add(`managed:${row.planId}`);
    if (row.taskKind === "plan") firstPlan = true;
  }
  for (const row of legacy) {
    if (row.planTask) firstPlan = true;
    if (isAchievementOperator(row.resolvedBy)) plans.add(`review:${row.reviewId}`);
  }
  return { firstPlan, approvedPlans: plans.size };
}

/** Whether a plan review's selections approve its final bundle outright. */
export function approvesFinalBundle(selections: string): boolean {
  try {
    const parsed = JSON.parse(selections) as PlanDecisionAnswer[];
    return Array.isArray(parsed) && parsed.some((answer) => answer?.decisionId === PLAN_APPROVAL_DECISION
      && Array.isArray(answer.selected) && answer.selected.length === 1 && answer.selected[0] === PLAN_APPROVAL_OPTION && !answer.other);
  } catch {
    return false;
  }
}

function exists(db: DatabaseSync, sql: string): boolean {
  return db.prepare(sql).get() !== undefined;
}

function count(db: DatabaseSync, sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}

/** Read every outcome achievement from the records. */
export function readOutcomes(db: DatabaseSync): AchievementSourceReading {
  rememberTourSessions(db);
  const keys = new Set<string>();

  const prs = new Set<string>();
  const repositories = new Set<string>();
  for (const merged of mergedPullRequests(db)) {
    prs.add(pullRequestKey(merged.prUrl));
    const repository = pullRequestRepoKey(merged.prUrl) ?? merged.repoRoot;
    if (repository) repositories.add(repository);
    const first = merged.kind ? FIRST_MERGE_BY_KIND[merged.kind] : undefined;
    if (first) keys.add(first);
  }

  const plans = planTaskApprovals(db);
  if (plans.firstPlan) keys.add("first-plan");

  if (exists(db, `SELECT 1 FROM tasks t WHERE t.kind = 'scout' AND t.status = 'done' AND ${NOT_TOUR}
    AND EXISTS (SELECT 1 FROM archive_capture_jobs a WHERE a.task_id = t.id AND a.kind = 'scout' AND a.status = 'published')`)) {
    keys.add("first-scout");
  }
  if (exists(db, `SELECT 1 FROM tasks t WHERE t.kind = 'chat' AND t.status = 'done' AND ${NOT_TOUR}`)) keys.add("first-chat");
  if (exists(db, `SELECT 1 FROM tasks t WHERE t.kind = 'pipeline' AND t.status = 'done' AND ${NOT_TOUR}`)) keys.add("first-pipeline");
  // Copilot is a resident Mission Control runs for everyone, so it earns no resident achievement
  // and its tasks, completed on every restart, are not tasks the person completed.
  if (exists(db, `SELECT 1 FROM resident_runs WHERE launch_state = 'launched' AND ${NOT_SYSTEM_RESIDENT_RUN}`)) {
    keys.add("first-resident");
  }

  return {
    keys: [...keys],
    ladders: {
      "prs-shipped": prs.size,
      "tasks-completed": count(db, `SELECT COUNT(*) AS n FROM tasks t WHERE t.status = 'done' AND ${NOT_TOUR} AND ${NOT_SYSTEM_RESIDENT_TASK}`),
      "plans-approved": plans.approvedPlans,
      // Every answerer counts here, Foreman included: the ladder counts cards answered.
      "questions-answered": count(db, `SELECT COUNT(*) AS n FROM reviews r WHERE r.kind = 'input' AND r.status = 'answered'
        AND r.session_id NOT IN (${TOUR_DEMO_SESSIONS_SQL})`),
      "ensembles-run": count(db, `SELECT COUNT(*) AS n FROM ensemble_runs e WHERE e.status = 'completed' AND ${notTourDemoEnsembleSql("e")}`),
      "repositories-shipped": repositories.size,
    },
  };
}

/**
 * The registry events after which an outcome may have changed: a task reaching done, a review
 * settling, an ensemble or resident run moving, and the archive library changing. A merge stamp
 * raises no event of its own and arrives as achievement activity instead.
 */
export function outcomeTrigger(event: ServerEvent): boolean {
  switch (event.type) {
    case "task_upsert": return event.task.status === "done";
    case "review_upsert": return event.review.status === "answered" || event.review.status === "approved";
    case "ensemble_upsert":
    case "resident_run_upsert":
    case "archive_changed":
      return true;
    default:
      return false;
  }
}

/**
 * SQL true when the `operator_request_deliveries` row aliased `alias` delivered a message the
 * operator spoke, outside a tour's sessions. Speak up, All stations and the Spoken messages ladder
 * all read it. The alias is always a literal in source, never input.
 */
export function spokenDeliverySql(alias: string): string {
  return `${alias}.channel = 'voice' AND ${alias}.session_id NOT IN (${TOUR_DEMO_SESSIONS_SQL})`;
}

/**
 * The Spoken messages ladder: every message the operator spoke that was delivered to an agent.
 * It counts deliveries, never time: no hour of day or run of days plays any part.
 */
export function readSpokenMessages(db: DatabaseSync): AchievementSourceReading {
  rememberTourSessions(db);
  return { ladders: { "spoken-messages": count(db, `SELECT COUNT(*) AS n FROM operator_request_deliveries d WHERE ${spokenDeliverySql("d")}`) } };
}

export const OUTCOME_SOURCES: readonly AchievementSource[] = [
  {
    id: "outcomes",
    keys: ["first-ship", "first-fix", "first-plan", "first-scout", "first-chat", "first-document", "first-resident", "first-pipeline"],
    ladders: LADDER_IDS,
    backfill: readOutcomes,
    live(context) {
      context.watch(readOutcomes, outcomeTrigger);
    },
  },
  // Its own source, so a database whose `outcomes` source backfilled before this ladder shipped
  // still backfills it. A voice delivery raises no event: `settleDeliveredPendingTurn` notes
  // activity, which re-reads every watch.
  {
    id: "outcomes:spoken-messages",
    keys: [],
    ladders: ["spoken-messages"],
    backfill: readSpokenMessages,
    live(context) {
      context.watch(readSpokenMessages, () => false);
    },
  },
];
