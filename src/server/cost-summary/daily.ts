import type { DatabaseSync } from "node:sqlite";
import { costPart, isPlanningTask } from "@shared/cost-parts.ts";
import { fleetRowContribution } from "../fleet-ledger-contribution.ts";
import { sessionHasNoAutomationTwin } from "../fleet-session-attribution.ts";
import { costPrKey } from "./copies.ts";
import { prepared } from "./statements.ts";

// Recalculating one day of one source from its raw ledger rows.

const TOKENS = ["input", "output", "reasoning_output", "cache_read", "cache_write"] as const;
type Tokens = Record<(typeof TOKENS)[number], number>;

interface Charge extends Tokens {
  provider: string;
  model: string;
  effort: string;
  effort_source: string;
  cost_nanos: number;
  charges: number;
  unpriced: number;
}

interface SessionCharge extends Charge {
  /** Charges of the same stretch have the same owner. */
  stretch: number;
  sessionId: string | null;
  firstAt: number;
  lastAt: number;
}

interface RunCharge extends Charge {
  runId: string;
  ts: number;
  link: string | null;
  taskId: string | null;
  conversation: string | null;
  prUrl: string | null;
  workflowId: string | null;
  workflowName: string | null;
  workflowRunId: string | null;
  round: number | null;
  judgeKey: string | null;
  judgeName: string | null;
  verdict: string | null;
}

/** How a charge reached its owner. Everything but `exact` is shown as estimated. */
type Link = "exact" | "matched" | "shared" | "";

/** Who pays for a charge: a pull request directly, or a task whose allocations split it. */
interface Owner {
  taskId: string;
  prKey: string;
  kind: string;
  link: Link;
}

const { cost, unknown } = fleetRowContribution("l");
const GROUPS = ["l.agent", "l.model_id", "COALESCE(l.effort, '')", "COALESCE(l.effort_source, '')"];

// A local day starts at most 14 hours before its UTC namesake and ends at most 12 hours after.
// The bound lets the existing (note_key, ts) index find the day without an index of its own.
const DAY = `l.note_key = ?1 AND l.cost_day = ?2
  AND l.ts >= (unixepoch(?2) - 14 * 3600) * 1000 AND l.ts < (unixepoch(?2) + 36 * 3600) * 1000`;

// A conversation can be given another task, or open another pull request, part way through a day.
// Its charges are kept apart at each of those moments. A task owns the charges from the moment it
// is given, and a pull request the ones up to the moment it is opened.
const STRETCH = `(SELECT COUNT(*) FROM cost_links c WHERE c.conversation IN (?1, l.session_id) AND c.conversation <> ''
  AND c.linked_at < l.ts + (c.task_id <> ''))`;

const SESSION_CHARGES = `
  SELECT ${STRETCH} AS stretch, ${GROUPS[0]} AS provider, ${GROUPS[1]} AS model, ${GROUPS[2]} AS effort, ${GROUPS[3]} AS effort_source,
    SUM(${cost}) AS cost_nanos, COUNT(*) AS charges, SUM(${unknown}) AS unpriced,
    ${TOKENS.map((column) => `SUM(l.${column}) AS ${column}`).join(", ")},
    MAX(l.session_id) AS sessionId, MIN(l.ts) AS firstAt, MAX(l.ts) AS lastAt
  FROM usage_ledger l INDEXED BY idx_ledger_key
  WHERE ${DAY} AND l.spend_kind = 'session' AND ${sessionHasNoAutomationTwin("?1")}
  GROUP BY stretch, ${GROUPS.join(", ")}`;

const RUN_CHARGES = `
  SELECT ${GROUPS[0]} AS provider, ${GROUPS[1]} AS model, ${GROUPS[2]} AS effort, ${GROUPS[3]} AS effort_source,
    ${cost} AS cost_nanos, 1 AS charges, ${unknown} AS unpriced, ${TOKENS.map((column) => `l.${column}`).join(", ")},
    l.window_end_ns AS runId, l.ts, c.link, c.task_id AS taskId, c.conversation_key AS conversation, c.pr_url AS prUrl,
    c.workflow_id AS workflowId, c.workflow_name AS workflowName, c.workflow_run_id AS workflowRunId, c.round,
    c.judge_key AS judgeKey, c.judge_name AS judgeName, c.verdict
  FROM usage_ledger l INDEXED BY idx_ledger_key
  LEFT JOIN spend_context c ON c.role = l.note_key AND c.run_id = l.window_end_ns
  WHERE ${DAY} AND l.spend_kind = 'automation'
  -- The run's main model first, so its row is the one that counts the run and its verdict.
  ORDER BY l.window_end_ns, l.cost_usd DESC, l.id`;

/** A conversation's task when the charge was made: the last one it had been given by then. */
function taskOfConversation(db: DatabaseSync, conversation: string, at: number): string | undefined {
  return prepared(db, `SELECT task_id FROM cost_links WHERE conversation = ?1 AND conversation <> '' AND task_id <> ''
    ORDER BY linked_at > ?2, CASE WHEN linked_at > ?2 THEN linked_at ELSE -linked_at END, task_id LIMIT 1`)
    .get(conversation, at)?.task_id as string | undefined;
}

/**
 * The pull request of a conversation that belongs to no task: the next one it opened after the
 * charge, else its last. Exact only when the conversation itself, and not just its session, is
 * recorded as having opened one pull request.
 */
function prOfConversation(db: DatabaseSync, keys: readonly (string | null)[], at: number): Pick<Owner, "prKey" | "link"> | undefined {
  for (const [index, key] of keys.entries()) {
    if (!key) continue;
    const prs = prepared(db, `SELECT pr_key FROM cost_links WHERE conversation = ?1 AND conversation <> '' AND pr_key <> ''
      ORDER BY linked_at < ?2, CASE WHEN linked_at < ?2 THEN -linked_at ELSE linked_at END, pr_key LIMIT 2`)
      .all(key, at);
    if (prs.length > 0) {
      return { prKey: String(prs[0]!.pr_key), link: index === 0 && prs.length === 1 ? "exact" : "matched" };
    }
  }
  return undefined;
}

function followedPr(db: DatabaseSync, url: string | null): string {
  const key = costPrKey(url);
  return key && prepared(db, "SELECT 1 FROM cost_prs WHERE pr_key = ?").get(key) ? key : "";
}

function taskOfPr(db: DatabaseSync, prKey: string): string | undefined {
  return prKey ? prepared(db, `SELECT task_id FROM cost_links WHERE pr_key = ? AND pr_key <> '' AND task_id <> ''
    ORDER BY linked_at, task_id LIMIT 1`).get(prKey)?.task_id as string | undefined : undefined;
}

function owner(db: DatabaseSync, taskId: string | undefined, prKey: string, link: Link): Owner {
  // A task deleted before the summary existed has no copy. It is still one owner, without a name.
  if (taskId) {
    prepared(db, `INSERT INTO cost_tasks (task_id, title, kind, repo_root, repository, plan_id, work_stream_id)
      VALUES (?, '', '', '', '', '', '') ON CONFLICT DO NOTHING`).run(taskId);
  }
  const kind = taskId ? String(prepared(db, "SELECT kind FROM cost_tasks WHERE task_id = ?").get(taskId)?.kind ?? "") : "";
  // A plan pays for its own reviews, and its allocations then decide which pull requests pay.
  return { taskId: taskId ?? "", prKey: isPlanningTask(kind) ? "" : prKey, kind, link };
}

function conversationOwner(db: DatabaseSync, conversation: string, sessionId: string | null, from: number, to: number): Owner {
  const taskId = taskOfConversation(db, conversation, to);
  if (taskId) return owner(db, taskId, "", "exact");
  const pr = prOfConversation(db, [conversation, sessionId], from);
  return pr ? owner(db, taskOfPr(db, pr.prKey), pr.prKey, pr.link) : owner(db, undefined, "", "");
}

/** The owners of one headless run, and the fraction of it each pays. */
function runOwners(db: DatabaseSync, role: string, run: RunCharge): { owner: Owner; share: number }[] {
  if (run.link) {
    const link = run.link as Link;
    const prKey = followedPr(db, run.prUrl);
    const taskId = run.taskId ?? (run.conversation ? taskOfConversation(db, run.conversation, run.ts) : undefined)
      ?? taskOfPr(db, prKey);
    const guess = !taskId && !prKey && run.conversation ? prOfConversation(db, [run.conversation], run.ts) : undefined;
    return [{ share: 1, owner: guess
      ? owner(db, taskOfPr(db, guess.prKey), guess.prKey, guess.link === "exact" ? link : guess.link)
      : owner(db, taskId, prKey, link) }];
  }
  const shares = prepared(db, "SELECT kind, key, share FROM spend_shares WHERE role = ? AND run_id = ?")
    .all(role, run.runId) as unknown as { kind: string; key: string; share: number }[];
  if (shares.length === 0) return [{ share: 1, owner: owner(db, undefined, "", "") }];
  return shares.map(({ kind, key, share }) => {
    const paid = kind === "pr" ? owner(db, taskOfPr(db, key), key, "shared")
      : conversationOwner(db, key, null, run.ts, run.ts);
    return { share, owner: paid.taskId || paid.prKey ? { ...paid, link: "shared" as const } : paid };
  });
}

/** Whole numbers that add up to `total` exactly, whatever the shares. */
function splitter(shares: readonly number[]): (total: number) => number[] {
  const ends = shares.map((_, index) => shares.slice(0, index + 1).reduce((sum, share) => sum + share, 0));
  return (total) => {
    const cuts = ends.map((end, index) => index === ends.length - 1 ? total : Math.round(total * end));
    return cuts.map((cut, index) => cut - (cuts[index - 1] ?? 0));
  };
}

const DIMS = ["part", "provider", "model", "effort", "effort_source", "workflow_id", "judge_key", "round", "link"] as const;
const OWNER = ["task_id", "pr_key", "workflow_run_id"] as const;
const AMOUNTS = ["cost_nanos", "charges", "unpriced", "runs", ...TOKENS, "passes", "fails"] as const;
type DailyRow = Record<(typeof DIMS | typeof OWNER)[number], string | number> & Record<(typeof AMOUNTS)[number], number>;

const SELECT_DIM = `SELECT id FROM cost_dims WHERE ${DIMS.map((column) => `${column} = ?`).join(" AND ")}`;
const INSERT_DIM = `INSERT INTO cost_dims (${DIMS.join(", ")}) VALUES (${DIMS.map(() => "?").join(", ")}) RETURNING id`;
const DAILY = ["day", "source", "seq", "dim_id", ...OWNER, ...AMOUNTS];
const INSERT_DAILY = `INSERT INTO cost_daily (${DAILY.join(", ")}) VALUES (${DAILY.map(() => "?").join(", ")})`;

function dimId(db: DatabaseSync, row: DailyRow): number {
  const values = DIMS.map((column) => row[column]);
  return Number((prepared(db, SELECT_DIM).get(...values) ?? prepared(db, INSERT_DIM).get(...values))!.id);
}

/** Rows that agree on everything but their amounts become one. */
class DayRows {
  private readonly rows = new Map<string, DailyRow>();

  add(row: DailyRow): void {
    const key = JSON.stringify([...DIMS, ...OWNER].map((column) => row[column]));
    const held = this.rows.get(key);
    if (!held) this.rows.set(key, row);
    else for (const amount of AMOUNTS) held[amount] += row[amount];
  }

  replace(db: DatabaseSync, day: string, source: string): void {
    prepared(db, "DELETE FROM cost_daily WHERE day = ? AND source = ?").run(day, source);
    const insert = prepared(db, INSERT_DAILY);
    let seq = 0;
    for (const row of this.rows.values()) {
      insert.run(day, source, seq++, dimId(db, row), ...OWNER.map((column) => row[column]), ...AMOUNTS.map((column) => row[column]));
    }
  }
}

const NO_REVIEW = { workflow_id: "", workflow_run_id: "", judge_key: "", round: 0, runs: 0, passes: 0, fails: 0 };

function charged(charge: Charge, paid: Owner, role: string | null) {
  return {
    task_id: paid.taskId, pr_key: paid.prKey, link: paid.link, part: costPart(role, paid.kind),
    provider: charge.provider, model: charge.model, effort: charge.effort, effort_source: charge.effort_source,
  };
}

/** Replace one source's rows for one day with what its raw rows say now. Runs inside a transaction. */
export function refreshDay(db: DatabaseSync, source: string, day: string): void {
  const rows = new DayRows();
  const sessions = prepared(db, SESSION_CHARGES).all(source, day) as unknown as SessionCharge[];
  for (const id of new Set(sessions.map((charge) => charge.stretch))) {
    const stretch = sessions.filter((charge) => charge.stretch === id);
    const sessionId = stretch.map((charge) => charge.sessionId).find(Boolean) ?? null;
    const paid = conversationOwner(db, source, sessionId,
      Math.min(...stretch.map((charge) => charge.firstAt)), Math.max(...stretch.map((charge) => charge.lastAt)));
    for (const charge of stretch) {
      const { cost_nanos, charges, unpriced, input, output, reasoning_output, cache_read, cache_write } = charge;
      rows.add({ ...NO_REVIEW, ...charged(charge, paid, null),
        cost_nanos, charges, unpriced, input, output, reasoning_output, cache_read, cache_write });
    }
  }

  let counted: string | null = null;
  let owners: ReturnType<typeof runOwners> = [];
  let split = splitter([1]);
  for (const run of prepared(db, RUN_CHARGES).all(source, day) as unknown as RunCharge[]) {
    const main = run.runId !== counted;
    if (main) {
      counted = run.runId;
      owners = runOwners(db, source, run);
      split = splitter(owners.map(({ share }) => share));
      nameOf(db, "workflow", run.workflowId, run.workflowName, run.ts);
      nameOf(db, "judge", run.judgeKey, run.judgeName, run.ts);
    }
    const cost = split(run.cost_nanos);
    const tokens = TOKENS.map((column) => split(run[column]));
    for (const [index, { owner: paid, share }] of owners.entries()) {
      const [input, output, reasoning_output, cache_read, cache_write] = tokens.map((parts) => parts[index]!);
      rows.add({
        ...charged(run, paid, source),
        workflow_id: run.workflowId ?? "", workflow_run_id: run.workflowRunId ?? "",
        judge_key: run.judgeKey ?? "", round: run.round ?? 0,
        cost_nanos: cost[index]!, charges: share, unpriced: run.unpriced * share, runs: main ? share : 0,
        input: input!, output: output!, reasoning_output: reasoning_output!, cache_read: cache_read!, cache_write: cache_write!,
        passes: main && run.verdict === "pass" ? 1 : 0, fails: main && run.verdict === "fail" ? 1 : 0,
      });
    }
  }
  rows.replace(db, day, source);
}

/** Keep the name a workflow or judge had in the newest charge that mentions it. */
function nameOf(db: DatabaseSync, kind: "workflow" | "judge", key: string | null, name: string | null, at: number): void {
  if (!key || !name) return;
  prepared(db, `INSERT INTO cost_names (kind, key, name, named_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (kind, key) DO UPDATE SET name = excluded.name, named_at = excluded.named_at
    WHERE excluded.named_at >= named_at AND (excluded.name <> name OR excluded.named_at > named_at)`)
    .run(kind, key, name, at);
}
