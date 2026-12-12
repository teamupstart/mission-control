// What never counts toward an achievement, stated once for every source.
//
// A demo daemon tracks nothing, and a tour's own work never counts. Every source reads these
// rather than spelling its own test, so a later source cannot forget one.

import type { DatabaseSync } from "node:sqlite";
import { TOUR_DEMO_LABEL } from "../tours.ts";
import { readMeta, writeMeta } from "./store.ts";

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

/** The session ids of tours' own tasks as they stand now, read from the task rows. */
const LIVE_TOUR_DEMO_SESSIONS_SQL = `
  SELECT t.session_id FROM tasks t WHERE t.session_id IS NOT NULL AND NOT ${notTourDemoTaskSql("t")}
  UNION SELECT b.session_id FROM task_work_episode_bindings b JOIN tasks t ON t.id = b.task_id WHERE NOT ${notTourDemoTaskSql("t")}
  UNION SELECT h.session_id FROM historical_task_work_episode_bindings h JOIN tasks t ON t.id = h.task_id WHERE NOT ${notTourDemoTaskSql("t")}
`;

const META_TOUR_SESSIONS = "tour_sessions";

/**
 * SQL selecting the id of every session that ran a tour's own task: its current session, every
 * session a current or historical work-episode binding names, and every such session remembered
 * before its task was deleted (`rememberTourSessions`). Use it as `session_id NOT IN (...)` for
 * records keyed by session, such as `reviews`, which outlive a deleted task.
 */
export const TOUR_DEMO_SESSIONS_SQL = `${LIVE_TOUR_DEMO_SESSIONS_SQL}
  UNION SELECT j.value FROM achievement_meta m, json_each(m.value) j
    WHERE m.key = '${META_TOUR_SESSIONS}' AND json_valid(m.value)
`;

/**
 * SQL that is true when the `ensemble_runs` row aliased `alias` is NOT a tour's own work: no
 * member's or attempt's task is labelled `tour-demo`, and no attempt ran in a tour's session. An
 * ensemble names no task of its own, so its members and attempts are what tie it to a tour. The
 * alias is always a literal in source, never input.
 */
export function notTourDemoEnsembleSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM ensemble_members em JOIN tasks et ON et.id = em.task_id
      WHERE em.run_id = ${alias}.id AND NOT ${notTourDemoTaskSql("et")}
    UNION ALL SELECT 1 FROM ensemble_attempts ea JOIN tasks et ON et.id = ea.task_id
      WHERE ea.run_id = ${alias}.id AND NOT ${notTourDemoTaskSql("et")}
    UNION ALL SELECT 1 FROM ensemble_attempts ea
      WHERE ea.run_id = ${alias}.id AND ea.session_id IN (${TOUR_DEMO_SESSIONS_SQL})
  )`;
}

/**
 * Remember every tour session the task rows name now, so a tour's records stay excluded after an
 * operator deletes its task (which removes the task's bindings but keeps its reviews). Every
 * evaluation pass calls it before it reads, so a session is remembered from the first read that
 * saw its task. Tours are rare, so the list stays short.
 */
export function rememberTourSessions(db: DatabaseSync): void {
  const live = (db.prepare(LIVE_TOUR_DEMO_SESSIONS_SQL).all() as Array<{ session_id: string | null }>)
    .map((row) => row.session_id).filter((id): id is string => typeof id === "string");
  if (live.length === 0) return;
  let known: string[] = [];
  try {
    const parsed: unknown = JSON.parse(readMeta(META_TOUR_SESSIONS, db) ?? "[]");
    if (Array.isArray(parsed)) known = parsed.filter((id): id is string => typeof id === "string");
  } catch {
    // A damaged list is rebuilt from what the task rows name now.
  }
  const next = [...new Set([...known, ...live])].sort();
  if (next.length !== known.length) writeMeta(META_TOUR_SESSIONS, JSON.stringify(next), db);
}
