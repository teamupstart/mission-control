import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_PR_PATH_RULES, classifyPrLines, isPlanningTask, type PrFileLines } from "@shared/cost-parts.ts";
import { getCostDashboardConfig } from "../cost-dashboard.ts";
import { parsePrUrl } from "../inspector/github.ts";
import { costDaySql } from "./schema.ts";
import { prepared } from "./statements.ts";

// The summary's own copy of each task, each pull request and what links them, and the split of a
// task's cost across its pull requests.
//
// The live tables forget: deleting a task deletes its links. A copy is only ever added to or
// corrected here, so cost keeps its owner. Every function runs inside the caller's transaction.

type PrState = "open" | "merged" | "closed";

interface PrFacts {
  state?: PrState;
  settledAt?: number | null;
  title?: string | null;
  /** This source watches GitHub, so its "open" can undo an earlier "closed". */
  canReopen?: boolean;
}

/** The key every table here uses, or null for a link that names no pull request. */
export function costPrKey(url: string | null | undefined): string | null {
  return (url && parsePrUrl(url)?.key.toLowerCase()) || null;
}

/**
 * Recalculate the days of the matching charges. Sealed days are final, so they are never marked.
 * `rows` names its index, because the planner otherwise prefers the one on spend_kind.
 */
function markDays(db: DatabaseSync, rows: string, ...params: string[]): void {
  prepared(db, `INSERT INTO cost_dirty (kind, day, key)
    SELECT DISTINCT 'day', cost_day, note_key FROM usage_ledger
     INDEXED BY ${rows} AND cost_day >= (SELECT sealed_before FROM cost_state)
    ON CONFLICT DO NOTHING`).run(...params);
}

/** Recalculate the headless runs whose stored context matches, or that were shared to `key`. */
function markRuns(db: DatabaseSync, context: string, kind: "conversation" | "pr", key: string): void {
  const runs = prepared(db, `SELECT role, run_id AS runId FROM spend_context WHERE ${context}
    UNION SELECT role, run_id FROM spend_shares WHERE kind = ? AND key = ?`)
    .all(kind === "pr" ? prUrlOf(key) : key, kind, key) as unknown as { role: string; runId: string }[];
  for (const run of runs) {
    markDays(db, "idx_automation_run_latest WHERE spend_kind = 'automation' AND note_key = ? AND window_end_ns = ?", run.role, run.runId);
  }
}

function prUrlOf(prKey: string): string {
  return `https://github.com/${prKey.replace("#", "/pull/")}`;
}

function markPrRuns(db: DatabaseSync, prKey: string): void {
  markRuns(db, "pr_url IS NOT NULL AND lower(pr_url) = ?", "pr", prKey);
}

function link(db: DatabaseSync, row: { taskId?: string; conversation?: string; prKey?: string; at: number }): void {
  const { taskId = "", conversation = "", prKey = "", at } = row;
  const added = prepared(db, `INSERT INTO cost_links (task_id, conversation, pr_key, linked_at) VALUES (?, ?, ?, ?)
    ON CONFLICT DO NOTHING`).run(taskId, conversation, prKey, at).changes;
  if (!added) return;
  if (conversation) {
    markDays(db, "idx_ledger_key WHERE note_key = ?", conversation);
    markRuns(db, "conversation_key = ?", "conversation", conversation);
  } else {
    markPrRuns(db, prKey);
  }
}

interface PrRow {
  state: PrState;
  settled_at: number | null;
  title: string;
}

/** Add what one source knows about a pull request. A merged one stays merged. True when its state changed. */
function recordPr(db: DatabaseSync, prKey: string, facts: PrFacts): boolean {
  const current = prepared(db, "SELECT state, settled_at, title FROM cost_prs WHERE pr_key = ?")
    .get(prKey) as unknown as PrRow | undefined;
  if (!current) {
    const [repository, number] = prKey.split("#");
    prepared(db, `INSERT INTO cost_prs (pr_key, url, repository, number, title, state, settled_at, settled_day)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ${costDaySql("?7")})`)
      .run(prKey, prUrlOf(prKey), repository!, Number(number), facts.title ?? "", facts.state ?? "open", facts.settledAt ?? null);
    markPrRuns(db, prKey);
    return false;
  }
  const next = current.state === "merged" || !facts.state
    || (facts.state === "open" && !facts.canReopen) ? current.state : facts.state;
  if (next !== current.state) {
    // What it changed, and when it settled, are read from GitHub again.
    prepared(db, `UPDATE cost_prs SET state = ?1, settled_at = ?2, settled_day = ${costDaySql("?2")},
      sized_at = NULL, size_failures = 0, size_after = 0 WHERE pr_key = ?3`)
      .run(next, next === "open" ? null : facts.settledAt ?? null, prKey);
  } else if (next !== "open" && current.settled_at === null && facts.settledAt) {
    prepared(db, `UPDATE cost_prs SET settled_at = ?1, settled_day = ${costDaySql("?1")} WHERE pr_key = ?2`)
      .run(facts.settledAt, prKey);
  }
  if (facts.title && facts.title !== current.title) {
    prepared(db, "UPDATE cost_prs SET title = ? WHERE pr_key = ?").run(facts.title, prKey);
  }
  return next !== current.state;
}

interface LiveTask {
  title: string;
  kind: string;
  repo_root: string;
  workspace_kind: string | null;
  work_stream_id: string | null;
  dependencies: string | null;
  plan_inputs: string | null;
}

interface CostTask {
  kind: string;
  plan_id: string;
  repository: string;
}

interface LiveLink {
  conversation: string | null;
  prUrl: string | null;
  mergedAt: number | null;
  closedAt: number | null;
  at: number;
}

function costTask(db: DatabaseSync, taskId: string): CostTask | undefined {
  return prepared(db, "SELECT kind, plan_id, repository FROM cost_tasks WHERE task_id = ?")
    .get(taskId) as unknown as CostTask | undefined;
}

function listOf(json: string | null): Record<string, unknown>[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item) => item !== null && typeof item === "object") : [];
  } catch {
    return [];
  }
}

/**
 * The planning task this one carries out: the planner of a plan pinned to it, or the first
 * planning task it waited for. The plan phasing workflow files each phase that way.
 */
function planOf(db: DatabaseSync, taskId: string, task: LiveTask): string {
  if (isPlanningTask(task.kind)) return taskId;
  const edges = listOf(task.dependencies);
  const pinned = [...listOf(task.plan_inputs), ...edges.filter((edge) => edge.type === "plan")];
  const planners = pinned.map((plan) => prepared(db, "SELECT task_id AS id FROM managed_plans WHERE id = ?")
    .get(String(plan.planId))?.id);
  for (const id of [...planners, ...edges.map((edge) => edge.taskId)]) {
    if (typeof id !== "string" || id === taskId) continue;
    const kind = costTask(db, id)?.kind ?? prepared(db, "SELECT kind FROM tasks WHERE id = ?").get(id)?.kind;
    if (isPlanningTask(kind as string | undefined)) return id;
  }
  return "";
}

/** The GitHub repository behind a checkout, learned from its pull requests, else its folder name. */
function repositoryOf(db: DatabaseSync, task: LiveTask, prKey: string | null): string {
  if (task.workspace_kind) return "";
  const known = prKey?.split("#")[0] ?? prepared(db,
    "SELECT repository FROM cost_tasks WHERE repo_root = ? AND instr(repository, '/') > 0 LIMIT 1")
    .get(task.repo_root)?.repository;
  return typeof known === "string" ? known : basename(task.repo_root);
}

/**
 * Copy one task and its links. Called for every change to either, and before a task is deleted,
 * which is the last moment its links can be read.
 */
export function copyTask(db: DatabaseSync, taskId: string): void {
  const links = prepared(db, `
    SELECT agent_session_id AS conversation, pr_url AS prUrl, merged_at AS mergedAt, NULL AS closedAt, bound_at AS at
      FROM task_work_episode_bindings WHERE task_id = ?1
    UNION ALL SELECT agent_session_id, pr_url, merged_at, NULL, bound_at
      FROM historical_task_work_episode_bindings WHERE task_id = ?1
    UNION ALL SELECT NULL, pr_url, merged_at, NULL, updated_at FROM work_episode_prs WHERE task_id = ?1
    UNION ALL SELECT NULL, pr_url, merged_at, closed_at, recorded_at FROM work_episode_sibling_prs WHERE task_id = ?1
    ORDER BY at`).all(taskId) as unknown as LiveLink[];
  const before = costTask(db, taskId);
  const task = prepared(db, `SELECT title, kind, repo_root, workspace_kind, work_stream_id, dependencies, plan_inputs
    FROM tasks WHERE id = ?`).get(taskId) as unknown as LiveTask | undefined;
  if (task) {
    // The primary repository's pull request is the one on the binding, beside the conversation.
    const own = links.map((row) => row.conversation ? costPrKey(row.prUrl) : null).findLast(Boolean) ?? null;
    const repository = repositoryOf(db, task, own);
    let plan = planOf(db, taskId, task);
    // Deleting a plan drops it from the tasks that waited for it. They still carried it out.
    if (!plan && before?.plan_id && !prepared(db, "SELECT 1 FROM tasks WHERE id = ?").get(before.plan_id)) plan = before.plan_id;
    prepared(db, `INSERT INTO cost_tasks (task_id, title, kind, repo_root, repository, plan_id, work_stream_id)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (task_id) DO UPDATE SET title = excluded.title, kind = excluded.kind,
        repo_root = excluded.repo_root, repository = excluded.repository, plan_id = excluded.plan_id,
        work_stream_id = excluded.work_stream_id`)
      .run(taskId, task.title, task.kind, task.repo_root, repository, plan, task.work_stream_id ?? "");
    if (own && !before?.repository.includes("/")) {
      prepared(db, `UPDATE cost_tasks SET repository = ? WHERE repo_root = ? AND repository <> '' AND instr(repository, '/') = 0`)
        .run(repository, task.repo_root);
    }
    if (before && isPlanningTask(before.kind) !== isPlanningTask(task.kind)) markTaskDays(db, taskId);
  }
  const changedPrs = new Set<string>();
  for (const row of links) {
    if (row.conversation) link(db, { taskId, conversation: row.conversation, at: row.at });
    const prKey = costPrKey(row.prUrl);
    if (!prKey) continue;
    const stateChanged = recordPr(db, prKey, {
      state: row.mergedAt ? "merged" : row.closedAt ? "closed" : "open",
      settledAt: row.mergedAt ?? row.closedAt,
    });
    if (stateChanged) changedPrs.add(prKey);
    link(db, { taskId, prKey, at: row.at });
  }
  const after = costTask(db, taskId);
  for (const owner of new Set([taskId, before?.plan_id, after?.plan_id])) if (owner) allocate(db, owner);
  // Another task can have the same pull request, and its split depends on that state too.
  for (const prKey of changedPrs) allocateForPr(db, prKey);
}

/** Its charges change part, so every day it has any has to be worked out again. */
function markTaskDays(db: DatabaseSync, taskId: string): void {
  prepared(db, `INSERT INTO cost_dirty (kind, day, key) SELECT DISTINCT 'day', day, source FROM (
      SELECT day, source FROM cost_daily WHERE pr_key = '' AND task_id = ?1
      UNION ALL SELECT day, source FROM cost_daily WHERE pr_key <> ''
        AND pr_key IN (SELECT pr_key FROM cost_links WHERE task_id = ?1 AND pr_key <> ''))
    WHERE day >= (SELECT sealed_before FROM cost_state) ON CONFLICT DO NOTHING`).run(taskId);
}

interface LivePr {
  url: string;
  state: string;
  observed_state: string | null;
  observed_at: number | null;
  merged_at: number | null;
  title: string | null;
  note_key: string | null;
  session_id: string | null;
  adopted_at: number;
}

/** Copy one pull request the GitHub Inspector follows. `key` is its key in `inspector_prs`. */
export function copyPr(db: DatabaseSync, key: string): void {
  const pr = prepared(db, `SELECT url, state, observed_state, observed_at, merged_at, title, note_key, session_id, adopted_at
    FROM inspector_prs WHERE key = ?`).get(key) as unknown as LivePr | undefined;
  const prKey = costPrKey(pr?.url) ?? key.toLowerCase();
  if (pr && costPrKey(pr.url)) {
    const merged = pr.merged_at !== null || pr.observed_state === "MERGED";
    const open = !merged && pr.state === "open" && pr.observed_state !== "CLOSED";
    recordPr(db, prKey, {
      state: merged ? "merged" : open ? "open" : "closed",
      settledAt: open ? null : pr.merged_at ?? pr.observed_at,
      title: pr.title,
      canReopen: pr.observed_state === "OPEN",
    });
    // Older rows recorded only the session, which can hold several conversations in turn.
    const conversation = pr.note_key ?? pr.session_id;
    if (conversation) link(db, { conversation, prKey, at: pr.adopted_at });
  }
  classifyPr(db, prKey);
  allocateForPr(db, prKey);
}

/** Count a sized pull request's lines from its stored files, without the ones the operator ignores. */
function classifyPr(db: DatabaseSync, prKey: string): void {
  const files = prepared(db, "SELECT files FROM cost_pr_files WHERE pr_key = ?").get(prKey)?.files;
  if (typeof files !== "string") return;
  const lines = classifyPrLines(JSON.parse(files) as PrFileLines[], { ...DEFAULT_PR_PATH_RULES, ignored: getCostDashboardConfig().ignoredPaths });
  prepared(db, `UPDATE cost_prs SET code_lines = ?, documentation_lines = ?, ignored_lines = ? WHERE pr_key = ?`)
    .run(lines.code, lines.documentation, lines.ignored, prKey);
}

export interface SettledPr {
  state: PrState;
  settledAt: number | null;
  title: string;
  files: PrFileLines[];
}

/** Store GitHub's own answer about a pull request, which outranks what was observed locally. */
export function recordPrAnswer(db: DatabaseSync, prKey: string, answer: SettledPr, now: number): void {
  const settled = answer.state !== "open";
  prepared(db, `UPDATE cost_prs SET state = ?1, settled_at = ?2, settled_day = ${costDaySql("?2")},
      title = CASE WHEN ?3 = '' THEN title ELSE ?3 END, sized_at = ?4, size_failures = 0 WHERE pr_key = ?5`)
    .run(answer.state, answer.settledAt, answer.title, settled ? now : null, prKey);
  // An open pull request can still change, so what it holds now is not its size.
  if (settled) {
    prepared(db, "INSERT INTO cost_pr_files (pr_key, files) VALUES (?, ?) ON CONFLICT (pr_key) DO UPDATE SET files = excluded.files")
      .run(prKey, JSON.stringify(answer.files));
  }
  classifyPr(db, prKey);
  allocateForPr(db, prKey);
}

function allocateForPr(db: DatabaseSync, prKey: string): void {
  const tasks = prepared(db, `SELECT l.task_id AS id, COALESCE(t.plan_id, '') AS plan FROM cost_links l
    LEFT JOIN cost_tasks t ON t.task_id = l.task_id WHERE l.pr_key = ? AND l.pr_key <> '' AND l.task_id <> ''`)
    .all(prKey) as unknown as { id: string; plan: string }[];
  for (const owner of new Set(tasks.flatMap((task) => [task.id, task.plan]))) if (owner) allocate(db, owner);
}

/**
 * Split a task's cost evenly across its pull requests: the merged ones, else the open ones, else
 * the closed ones. Open work has not failed, and closed work was still paid for.
 *
 * A plan's cost goes to the merged pull requests of the tasks that carried it out, else to its
 * own merged one, else to none, because an unfinished plan is not the cost of any one of them.
 */
function allocate(db: DatabaseSync, taskId: string): void {
  const planning = isPlanningTask(costTask(db, taskId)?.kind);
  const own = prepared(db, `SELECT DISTINCT p.pr_key AS key, p.state FROM cost_links l JOIN cost_prs p ON p.pr_key = l.pr_key
    WHERE l.task_id = ? AND l.pr_key <> ''`).all(taskId) as unknown as { key: string; state: PrState }[];
  const inState = (state: PrState) => own.filter((pr) => pr.state === state).map((pr) => pr.key);
  const choices = planning
    ? [prepared(db, `SELECT DISTINCT p.pr_key AS key FROM cost_tasks t
        JOIN cost_links l ON l.task_id = t.task_id AND l.pr_key <> '' JOIN cost_prs p ON p.pr_key = l.pr_key
        WHERE t.plan_id = ?1 AND t.plan_id <> '' AND t.task_id <> ?1 AND p.state = 'merged'`)
        .all(taskId).map((row) => String(row.key)), inState("merged")]
    : [inState("merged"), inState("open"), inState("closed")];
  const prs = choices.find((keys) => keys.length > 0) ?? [];
  prepared(db, "DELETE FROM cost_allocations WHERE task_id = ?").run(taskId);
  const insert = prepared(db, "INSERT INTO cost_allocations (task_id, pr_key, share) VALUES (?, ?, ?)");
  for (const key of prs) insert.run(taskId, key, 1 / prs.length);
}
