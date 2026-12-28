// Rows for the cost summary's tests, written straight to the tables its triggers watch.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { drainCostSummaries } from "../../src/server/cost-summary/refresher.ts";
import { fleetRowContribution } from "../../src/server/fleet-ledger-contribution.ts";
import { sessionHasNoAutomationTwin } from "../../src/server/fleet-session-attribution.ts";

type Value = string | number | null;

export function insertRow(db: DatabaseSync, table: string, row: Record<string, Value>): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

let sequence = 0;

/** One session charge of `usd`, or a headless run's when `role` is given. */
export function charge(db: DatabaseSync, row: { conversation?: string; role?: string; run?: string; usd: number | null; ts: number } & Record<string, unknown>): void {
  const { conversation, role, run, usd, ts, ...rest } = row;
  insertRow(db, "usage_ledger", {
    note_key: role ?? conversation ?? "", window_end_ns: run ?? `w${++sequence}`, spend_kind: role ? "automation" : "session",
    ts, agent: "claude", model_id: "claude-opus-5-6", cost_usd: usd ?? 0, cost_known: usd === null ? 0 : 1,
    cost_basis: usd === null ? "unpriced" : "reported", input: 10, output: 5, cache_read: 2, cache_write: 1,
    ...rest as Record<string, Value>,
  });
}

export function addTask(db: DatabaseSync, id: string, rest: Record<string, Value> = {}): void {
  insertRow(db, "tasks", {
    id, title: `Task ${id}`, intent: "", kind: "ship", agent: "claude", repo_root: "/code/widgets", status: "done",
    created_at: 1, updated_at: 1, ...rest,
  });
}

/** Bind a conversation to a task, with the pull request it opened. */
export function bind(db: DatabaseSync, task: string, conversation: string, pr: number | null = null, at = 1): void {
  insertRow(db, "historical_task_work_episode_bindings", {
    task_id: task, episode_id: `e-${conversation}`, session_id: `s-${conversation}`, agent_session_id: conversation,
    pr_url: pr === null ? null : prUrl(pr), bound_at: at, updated_at: at,
  });
}

export function prUrl(number: number): string {
  return `https://github.com/Acme/Widgets/pull/${number}`;
}

export function prKey(number: number): string {
  return `acme/widgets#${number}`;
}

export function followPr(db: DatabaseSync, number: number, rest: Record<string, Value> = {}): void {
  insertRow(db, "inspector_prs", {
    key: `Acme/Widgets#${number}`, url: prUrl(number), owner: "Acme", repo: "Widgets", number, source: "hook", state: "open",
    observed_state: "OPEN", observed_at: 1, adopted_at: 1, updated_at: 1, ...rest,
  });
}

export function mergePr(db: DatabaseSync, number: number, at: number): void {
  db.prepare("UPDATE inspector_prs SET state = 'closed', observed_state = 'MERGED', merged_at = ?, observed_at = ? WHERE number = ?")
    .run(at, at, number);
}

/** The daily rows with their descriptions, as a table to select from. */
export const DAILY = `(SELECT d.*, k.part, k.provider, k.model, k.effort, k.effort_source, k.workflow_id, k.judge_key, k.round, k.link
  FROM cost_daily d JOIN cost_dims k ON k.id = d.dim_id)`;

export interface Paid { pr: string; part: string; link: string; usd: number }

/**
 * What each pull request paid, by the rule every reader follows: a row's own pull request, else
 * its task's allocations, else nobody. `pr` is '' for what nobody pays.
 */
export function paid(db: DatabaseSync): Paid[] {
  return db.prepare(`SELECT pr, part, link, ROUND(SUM(nanos) / 1e9, 6) AS usd FROM (
      SELECT pr_key AS pr, part, link, cost_nanos AS nanos FROM ${DAILY} WHERE pr_key <> ''
      UNION ALL SELECT COALESCE(a.pr_key, ''), d.part, d.link, d.cost_nanos * COALESCE(a.share, 1)
        FROM ${DAILY} d LEFT JOIN cost_allocations a ON a.task_id = d.task_id WHERE d.pr_key = ''
    ) GROUP BY pr, part, link ORDER BY pr, part, link`).all().map((row) => ({ ...row }) as unknown as Paid);
}

/** The total and the figures beside it, per day, from the ledger and from the summary. */
export function assertSummaryMatchesLedger(db: DatabaseSync): void {
  const { cost, unknown } = fleetRowContribution("l");
  const ledger = db.prepare(`SELECT cost_day AS day, SUM(${cost}) AS nanos, COUNT(*) AS charges, SUM(${unknown}) AS unpriced,
      SUM(input + output + cache_read + cache_write) AS tokens,
      COUNT(DISTINCT CASE WHEN spend_kind = 'automation' THEN note_key || ' ' || window_end_ns END) AS runs
    FROM usage_ledger l WHERE spend_kind = 'automation' OR ${sessionHasNoAutomationTwin("l.note_key")}
    GROUP BY cost_day ORDER BY day`).all();
  const summary = db.prepare(`SELECT day, SUM(cost_nanos) AS nanos, ROUND(SUM(charges), 6) AS charges,
      ROUND(SUM(unpriced), 6) AS unpriced, SUM(input + output + cache_read + cache_write) AS tokens, ROUND(SUM(runs), 6) AS runs
    FROM cost_daily GROUP BY day ORDER BY day`).all();
  assert.deepEqual(summary.map((row) => ({ ...row })), ledger.map((row) => ({ ...row })));
}

export async function settle(db: DatabaseSync): Promise<void> {
  await drainCostSummaries(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cost_dirty").get()!.n, 0, "nothing is left to recalculate");
}
