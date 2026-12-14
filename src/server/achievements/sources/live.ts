// Achievements that count only from the day achievements are turned on, because no record of
// their history exists. None backfills: each follows the daemon live, from the registry's
// session events and from the moments the hook points announce (`../signals.ts`).
//
// - Concurrency: Three at once, Ten at once and Command deck, from the registry's sessions.
// - Moments: Tour guide, Shelved for later, Unstuck, Call sign, Line by line, Second opinion,
//   Away and back and Equipped, each unlocked by the hook site that saw it.
// - Standing orders, autopilot path: a marker in `achievement_meta` per autopilot dispatch, read
//   again whenever a merge may have landed.
// - Lesson learned: a memory approved in the proposal review of a retro the operator asked for.
// - CI and Inspector craft: Green first time, Back to green, Clean bill and Not a nit, from the
//   per-pull-request observations (`../pr-observations.ts`).
//
// A tour's own work never counts (`isTourDemoTask`), and while a tour runs the tracker drops
// every hands-on key these report.

import type { DatabaseSync } from "node:sqlite";
import type { PlanDecisionAnswer, ReviewItem, ServerEvent, Session } from "@shared/types.ts";
import { openDb } from "../../db.ts";
import { isAchievementOperator } from "../actors.ts";
import { isTourDemoTask } from "../exclusions.ts";
import {
  observeInspectorReview,
  observePrChecks,
  observePrMerged,
  prCraftUnlocks,
} from "../pr-observations.ts";
import { onAchievementSignal, SIGNALLED_ACHIEVEMENTS } from "../signals.ts";
import { firstEnabledAt, readMeta, writeMeta } from "../store.ts";
import type { AchievementSource, AchievementSourceContext, AchievementSourceReading } from "../tracker.ts";

/**
 * Report each key once per activation. A fold re-evaluated on every session event, or a pull
 * request read on every poll, would otherwise ask the tracker for a pass (and a transaction) every
 * few hundred milliseconds for keys that unlocked long ago. None of these is hands-on, so the tour
 * window never drops one that would need reporting again.
 */
function unlockOnce(context: AchievementSourceContext): (keys: readonly string[]) => void {
  const reported = new Set<string>();
  return (keys) => {
    const fresh = keys.filter((key) => !reported.has(key));
    if (fresh.length === 0) return;
    for (const key of fresh) reported.add(key);
    context.unlock(fresh, { source: "live" });
  };
}

// ---- concurrency: Three at once, Ten at once, Command deck ----

/** Working sessions at one moment that unlock each concurrency achievement. */
export const CONCURRENCY_THRESHOLDS = { "three-at-once": 3, "ten-at-once": 10 } as const;

/** A session that has not left: not `stopping` and not `exited`. */
function live(session: Session): boolean {
  return session.state !== "exited" && session.state !== "stopping";
}

/**
 * What the registry's sessions earn at this moment. Every working session counts, however it
 * was dispatched; a tour's own sessions never do, and nor does Copilot's, which Mission Control
 * runs for everyone (`systemResident`). Command deck asks for ten working sessions, a live session
 * holding an approved control grant over others, and a running resident, together.
 */
export function concurrencyUnlocks(
  sessions: Iterable<Session>,
  tourDemo: (session: Session) => boolean,
  systemResident: (session: Session) => boolean = () => false,
): string[] {
  let working = 0;
  let grant = false;
  let resident = false;
  for (const session of sessions) {
    if (!live(session) || tourDemo(session) || systemResident(session)) continue;
    if (session.state === "working") working += 1;
    if (session.sessionControlEnabled === true) grant = true;
    if (session.task?.kind === "resident") resident = true;
  }
  const keys: string[] = [];
  if (working >= CONCURRENCY_THRESHOLDS["three-at-once"]) keys.push("three-at-once");
  if (working >= CONCURRENCY_THRESHOLDS["ten-at-once"]) {
    keys.push("ten-at-once");
    if (grant && resident) keys.push("command-deck");
  }
  return keys;
}

function followConcurrency(context: AchievementSourceContext): void {
  const sessions = new Map<string, Session>();
  // A task's labels never change its tour-demo standing, so each is read once.
  const tourTasks = new Map<string, boolean>();
  const tourDemo = (session: Session): boolean => {
    const taskId = session.task?.id;
    if (!taskId) return false;
    let known = tourTasks.get(taskId);
    if (known === undefined) {
      known = isTourDemoTask(context.task(taskId) ?? taskLabels(taskId));
      tourTasks.set(taskId, known);
    }
    return known;
  };
  // Copilot's task carries the mark the dashboard's fleet surfaces leave it out by.
  const systemResident = (session: Session): boolean =>
    !!session.task?.id && context.task(session.task.id)?.systemResident === true;
  const unlock = unlockOnce(context);
  const evaluate = () => unlock(concurrencyUnlocks(sessions.values(), tourDemo, systemResident));
  for (const session of context.sessions()) sessions.set(session.id, session);
  evaluate();
  context.subscribe((event: ServerEvent) => {
    if (event.type === "session_upsert") {
      sessions.set(event.session.id, event.session);
      evaluate();
    } else if (event.type === "session_remove") {
      sessions.delete(event.id);
    }
  });
}

/** A task the registry no longer holds, read from storage for its labels. */
function taskLabels(taskId: string): { labels: string[] } | undefined {
  const row = openDb().prepare("SELECT labels FROM tasks WHERE id = ?").get(taskId) as { labels: string | null } | undefined;
  if (!row?.labels) return undefined;
  try {
    const labels: unknown = JSON.parse(row.labels);
    return Array.isArray(labels) ? { labels: labels.filter((label): label is string => typeof label === "string") } : undefined;
  } catch {
    return undefined;
  }
}

// ---- Standing orders, autopilot path ----

/** `achievement_meta` key prefix: one marker per task Foreman's backlog autopilot dispatched. */
export const AUTOPILOT_DISPATCH_META_PREFIX = "autopilot-dispatch:";

/**
 * Whether any task the autopilot dispatched has a merged pull request. A merge is stamped on the
 * task's current or historical work-episode binding, on a secondary repository's row, or on a
 * sibling pull request its agent opened.
 */
export function readAutopilotStandingOrders(db: DatabaseSync): AchievementSourceReading {
  const found = db.prepare(`
    SELECT 1 FROM achievement_meta m
    WHERE m.key LIKE '${AUTOPILOT_DISPATCH_META_PREFIX}%' AND substr(m.key, ${AUTOPILOT_DISPATCH_META_PREFIX.length + 1}) IN (
      SELECT task_id FROM task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NOT NULL
      UNION SELECT task_id FROM historical_task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NOT NULL
      UNION SELECT task_id FROM work_episode_prs WHERE task_id IS NOT NULL AND (merged_at IS NOT NULL OR pr_state = 'merged')
      UNION SELECT task_id FROM work_episode_sibling_prs WHERE task_id IS NOT NULL AND (merged_at IS NOT NULL OR pr_state = 'merged')
    )
    LIMIT 1
  `).get();
  return { keys: found ? ["standing-orders"] : [] };
}

// ---- Lesson learned ----

/** `achievement_meta` key prefixes: a memory retro delivered into a session, or filed as a task. */
export const RETRO_SESSION_META_PREFIX = "retro-session:";
export const RETRO_TASK_META_PREFIX = "retro-task:";

/** The option a retro's proposal review offers for "commit this memory" (the retro skill's form). */
export const RETRO_APPROVE_OPTION = "add";

/** Whether a retro proposal review's answer approves at least one memory, never a decline. */
export function approvesARetroMemory(review: Pick<ReviewItem, "decisions" | "selections">): boolean {
  const offersApproval = (review.decisions ?? []).some((decision) =>
    decision.options.some((option) => option.id === RETRO_APPROVE_OPTION));
  if (!offersApproval) return false;
  return (review.selections ?? []).some((answer: PlanDecisionAnswer) => answer.selected.includes(RETRO_APPROVE_OPTION));
}

/** Every task a session ran, current or past: a retro task's session raises its proposals. */
function sessionTaskIds(db: DatabaseSync, sessionId: string): string[] {
  return (db.prepare(`
    SELECT id AS taskId FROM tasks WHERE session_id = ?
    UNION SELECT task_id FROM task_work_episode_bindings WHERE session_id = ?
    UNION SELECT task_id FROM historical_task_work_episode_bindings WHERE session_id = ?
  `).all(sessionId, sessionId, sessionId) as Array<{ taskId: string }>).map((row) => row.taskId);
}

/**
 * Whether this review was raised by a retro the operator asked for: one delivered into its
 * session at or before the review was made, or one filed as the task its session runs (a backlog
 * retro, or the post-merge follow-up `retro_followups` records).
 */
export function isRetroProposalReview(db: DatabaseSync, review: Pick<ReviewItem, "sessionId" | "createdAt">): boolean {
  const delivered = Number(readMeta(`${RETRO_SESSION_META_PREFIX}${review.sessionId}`, db));
  if (Number.isFinite(delivered) && delivered > 0 && delivered <= review.createdAt) return true;
  for (const taskId of sessionTaskIds(db, review.sessionId)) {
    if (readMeta(`${RETRO_TASK_META_PREFIX}${taskId}`, db) !== null) return true;
    if (db.prepare("SELECT 1 FROM retro_followups WHERE retro_task_id = ?").get(taskId)) return true;
  }
  return false;
}

/** Lesson learned: the operator approved at least one memory in a retro's proposal review. */
export function lessonLearned(db: DatabaseSync, review: ReviewItem): boolean {
  return review.kind === "plan-decisions"
    && review.status === "answered"
    && isAchievementOperator(review.resolvedBy)
    && approvesARetroMemory(review)
    && isRetroProposalReview(db, review);
}

// ---- the sources ----

const now = () => Date.now();

export const LIVE_SOURCES: readonly AchievementSource[] = [
  {
    id: "live-concurrency",
    keys: ["three-at-once", "ten-at-once", "command-deck"],
    live(context) {
      followConcurrency(context);
    },
  },
  {
    id: "live-moments",
    keys: [...SIGNALLED_ACHIEVEMENTS],
    live(context) {
      return onAchievementSignal((signal) => {
        if (signal.type === "achieved") context.unlock([signal.key], { source: "live" });
      });
    },
  },
  {
    id: "live-standing-orders-autopilot",
    keys: ["standing-orders"],
    live(context) {
      // A merge stamp arrives as achievement activity, which re-reads every watch.
      context.watch(readAutopilotStandingOrders, (event) => event.type === "task_upsert" && event.task.status === "done");
      return onAchievementSignal((signal) => {
        if (signal.type !== "autopilot-dispatch") return;
        const key = `${AUTOPILOT_DISPATCH_META_PREFIX}${signal.taskId}`;
        if (readMeta(key) === null) writeMeta(key, String(now()));
      });
    },
  },
  {
    id: "live-lesson-learned",
    keys: ["lesson-learned"],
    live(context) {
      context.subscribe((event) => {
        if (event.type !== "review_upsert" || event.review.status !== "answered") return;
        try {
          if (lessonLearned(openDb(), event.review)) context.unlock(["lesson-learned"], { source: "live" });
        } catch (error) {
          console.warn("[achievements] could not read a retro's proposal review:", error);
        }
      });
      return onAchievementSignal((signal) => {
        if (signal.type !== "retro-started") return;
        if (signal.sessionId) writeMeta(`${RETRO_SESSION_META_PREFIX}${signal.sessionId}`, String(now()));
        if (signal.taskId) writeMeta(`${RETRO_TASK_META_PREFIX}${signal.taskId}`, String(now()));
      });
    },
  },
  {
    id: "live-pr-craft",
    keys: ["green-first-time", "back-to-green", "clean-bill", "not-a-nit"],
    live(context) {
      const unlock = unlockOnce(context);
      return onAchievementSignal((signal) => {
        const enabledAt = () => firstEnabledAt();
        let keys: string[] = [];
        if (signal.type === "pr-observed") {
          const since = enabledAt();
          keys = prCraftUnlocks(observePrChecks(signal, since, now()), since);
        } else if (signal.type === "pr-merged") {
          keys = prCraftUnlocks(observePrMerged(signal.url, now()), enabledAt());
        } else if (signal.type === "inspector-review") {
          keys = prCraftUnlocks(observeInspectorReview(signal, now()), enabledAt());
        }
        unlock(keys);
      });
    },
  },
];
