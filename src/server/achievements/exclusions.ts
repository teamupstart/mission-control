// What never counts toward an achievement, stated once for every source.
//
// A demo daemon tracks nothing, and a tour's own work never counts. Every source reads these
// rather than spelling its own test, so a later source cannot forget one.

import { TOUR_DEMO_LABEL } from "../tours.ts";

/**
 * A demo daemon (started with `MISSION_DEMO_SCENARIO_DIR`) has its own state home, and nothing
 * done in it unlocks or counts: the tracker stays inert for the life of the process.
 */
export function achievementsDemoMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MISSION_DEMO_SCENARIO_DIR);
}

/** Whether a task, or a session's task, is a tour's own work. */
export function isTourDemoTask(task: { labels?: readonly string[] | null } | null | undefined): boolean {
  return task?.labels?.includes(TOUR_DEMO_LABEL) === true;
}

/**
 * SQL that is true when the `tasks` row aliased `alias` is NOT a tour's own work. `tasks.labels`
 * is a JSON array of strings, so the label is matched with its quotes; a NULL is no labels.
 * The alias is always a literal in source, never input.
 */
export function notTourDemoTaskSql(alias: string): string {
  return `(${alias}.labels IS NULL OR ${alias}.labels NOT LIKE '%"${TOUR_DEMO_LABEL}"%')`;
}

/**
 * SQL selecting the id of every session that ran a tour's own task: its current session, and every
 * session a current or historical work-episode binding names. Use it as `session_id NOT IN (...)`
 * for records keyed by session, such as `reviews`.
 */
export const TOUR_DEMO_SESSIONS_SQL = `
  SELECT t.session_id FROM tasks t WHERE t.session_id IS NOT NULL AND NOT ${notTourDemoTaskSql("t")}
  UNION SELECT b.session_id FROM task_work_episode_bindings b JOIN tasks t ON t.id = b.task_id WHERE NOT ${notTourDemoTaskSql("t")}
  UNION SELECT h.session_id FROM historical_task_work_episode_bindings h JOIN tasks t ON t.id = h.task_id WHERE NOT ${notTourDemoTaskSql("t")}
`;
