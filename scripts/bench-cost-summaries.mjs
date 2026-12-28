// Measures the cost summary against its budget, on a synthetic database in a temporary folder.
//
//   node --import tsx scripts/bench-cost-summaries.mjs
//
// - Reads: three years of summary (427,000 rows), asked the questions the dashboard asks.
//   Budget at the 95th percentile: 50 ms for 90 days, 300 ms for three years.
// - Refresher: a month of raw charges, first as history and then arriving live.
//   Budget: 10 ms for an average transaction.
// - What the triggers add to storing one charge, and the summary's size on disk.
//
// Exits 1 when a budget is missed. No operator data is read.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const home = mkdtempSync(join(tmpdir(), "mission-cost-bench-"));
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { refreshSlice } = await import("../src/server/cost-summary/refresher.ts");
const { atomically } = await import("../src/server/cost-summary/statements.ts");

const DAYS = 1096;
const ROWS_PER_DAY = 390;
const TASKS_PER_DAY = 12;
const RAW_DAYS = 30;
const RAW_PER_DAY = 2_700;
const REPEATS = 40;
const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-27T18:00:00Z");

let seed = 1;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const pick = (list) => list[Math.floor(random() * list.length)];
const dayOf = (index) => new Date(NOW - index * DAY_MS).toISOString().slice(0, 10);
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const ms = (value) => `${value.toFixed(value < 1 ? 3 : 1)} ms`;

const MODELS = [["claude", "claude-opus-5-6"], ["claude", "claude-sonnet-5-6"], ["claude", "claude-haiku-5-5"],
  ["codex", "gpt-6.3-astra"], ["codex", "gpt-5.6-sol"]];
const EFFORTS = ["low", "medium", "high", "xhigh", ""];
const WORKFLOWS = Array.from({ length: 6 }, () => randomUUID());
// A judge runs on the few models it was set up with over the years, at one effort each.
const JUDGES = Array.from({ length: 14 }, () => ({ key: randomUUID(), setups: Array.from({ length: 4 }, () => [...pick(MODELS), pick(EFFORTS)]) }));
const STREAMS = Array.from({ length: 12 }, () => randomUUID());

const db = openDb();
const pages = () => Number(db.prepare("PRAGMA page_count").get().page_count) - Number(db.prepare("PRAGMA freelist_count").get().freelist_count);
const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size);
const inserter = (table, columns) => {
  const statement = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  return (...values) => statement.run(...values);
};

let missed = false;
function report(name, value, budget) {
  const over = budget !== undefined && value > budget;
  missed ||= over;
  console.log(`${name.padEnd(58)} ${ms(value).padStart(10)}${budget === undefined ? "" : `   budget ${budget} ms ${over ? "MISSED" : "met"}`}`);
}

try {
  // ---- Three years of summary ------------------------------------------------------------
  const emptyPages = pages();
  const dimColumns = ["part", "provider", "model", "effort", "effort_source", "workflow_id", "judge_key", "round", "link"];
  const dim = inserter("cost_dims", dimColumns), dims = new Map();
  const dimId = (...values) => {
    const key = values.join("|");
    if (!dims.has(key)) dims.set(key, Number(dim(...values).lastInsertRowid));
    return dims.get(key);
  };
  const daily = inserter("cost_daily", ["day", "source", "seq", "dim_id", "task_id", "pr_key", "workflow_run_id", "cost_nanos", "charges", "unpriced", "runs", "input", "output",
    "reasoning_output", "cache_read", "cache_write", "passes", "fails"]);
  const task = inserter("cost_tasks", ["task_id", "title", "kind", "repo_root", "repository", "plan_id", "work_stream_id"]);
  const link = inserter("cost_links", ["task_id", "conversation", "pr_key", "linked_at"]);
  const pr = inserter("cost_prs", ["pr_key", "url", "repository", "number", "title", "state", "settled_at", "settled_day",
    "code_lines", "documentation_lines", "ignored_lines", "sized_at"]);
  const prFiles = inserter("cost_pr_files", ["pr_key", "files"]);
  const allocation = inserter("cost_allocations", ["task_id", "pr_key", "share"]);
  const files = (count) => JSON.stringify(Array.from({ length: count }, (_, index) =>
    ({ path: `src/server/some-module/file-${index}.ts`, added: 40, removed: 12 })));
  let number = 0;
  for (let index = DAYS - 1; index >= 0; index--) {
    const day = dayOf(index);
    atomically(db, () => {
      const tasks = Array.from({ length: TASKS_PER_DAY }, () => {
        const id = randomUUID(), conversation = randomUUID(), run = randomUUID(), key = `example-org/example-repository#${++number}`;
        const kind = random() < 0.05 ? "plan" : "ship";
        const lines = Math.floor(random() ** 3 * 4000);
        task(id, `Synthetic task number ${number} with a usual title`, kind, "/Users/someone/workspace/example-repository",
          "example-org/example-repository", kind === "plan" ? id : "", pick(STREAMS));
        link(id, conversation, "", NOW - index * DAY_MS);
        link(id, "", key, NOW - index * DAY_MS);
        const state = random() < 0.92 ? "merged" : "closed";
        pr(key, `https://github.com/${key.replace("#", "/pull/")}`, "example-org/example-repository", number, `feat: change ${number}`,
          state, NOW - index * DAY_MS, day, lines, 20, 5, NOW);
        prFiles(key, files(12));
        allocation(id, key, 1);
        return { id, conversation, run, key, kind };
      });
      for (let seq = 0; seq < ROWS_PER_DAY; seq++) {
        const owner = pick(tasks), roll = random();
        const part = owner.kind === "plan" ? "planning" : roll < 0.2 ? "coding" : roll < 0.8 ? "reviews" : roll < 0.95 ? "foreman" : "overhead";
        const judged = part === "reviews", direct = judged && random() < 0.3, failed = random() < 0.3;
        const judge = judged ? pick(JUDGES) : null, [provider, model, effort] = judge ? pick(judge.setups) : [...pick(MODELS), pick(EFFORTS)];
        const described = dimId(part, provider, model, effort, "recorded", judge ? pick(WORKFLOWS) : "", judge?.key ?? "",
          judged ? 1 + Math.floor(random() ** 3 * 4) : 0, part === "overhead" ? "" : random() < 0.9 ? "exact" : "shared");
        daily(day, part === "coding" ? owner.conversation : judged ? "workflow:persona" : part === "foreman" ? "foreman:verify" : "job:goal", seq,
          described, part === "overhead" ? "" : owner.id, direct ? owner.key : "", judged ? owner.run : "",
          Math.floor(random() * 3e9), 3, 0, 1, 40_000, 2_000, 500, 900_000, 60_000,
          judged && !failed ? 1 : 0, judged && failed ? 1 : 0);
      }
    });
  }
  db.exec("ANALYZE cost_daily; PRAGMA wal_checkpoint(TRUNCATE)");
  const size = (pages() - emptyPages) * pageSize;

  // Everything ever spent on each pull request merged in the period.
  const PER_PR = `(SELECT p.pr_key, p.settled_day, d.dim_id, d.cost_nanos AS nanos FROM cost_prs p
        CROSS JOIN cost_daily d INDEXED BY idx_cost_daily_pr ON d.pr_key = p.pr_key AND d.pr_key <> ''
        WHERE p.state = 'merged' AND p.settled_day >= ?1
      UNION ALL SELECT p.pr_key, p.settled_day, d.dim_id, d.cost_nanos * a.share FROM cost_prs p
        CROSS JOIN cost_allocations a ON a.pr_key = p.pr_key
        CROSS JOIN cost_daily d INDEXED BY idx_cost_daily_task ON d.task_id = a.task_id AND d.pr_key = ''
        WHERE p.state = 'merged' AND p.settled_day >= ?1) d CROSS JOIN cost_dims k ON k.id = d.dim_id`;
  // What was spent in the period, added up by description in the order of the index.
  const BY_DIM = `(SELECT dim_id, SUM(cost_nanos) AS nanos, SUM(input + output + cache_read + cache_write) AS tokens,
      SUM(runs) AS runs, SUM(passes) AS passes, SUM(fails) AS fails
    FROM cost_daily INDEXED BY idx_cost_daily_dim WHERE day >= ?1 GROUP BY dim_id) d CROSS JOIN cost_dims k ON k.id = d.dim_id`;
  // What was spent in the period, with one value of the task or pull request that pays. Each
  // owner is looked up once, and then its days are read. A short period is quicker when the
  // owners active in it are found first, and a long one when they are all visited.
  const active = (id, days) => days > 180 ? "" : `WHERE ${id} IN (SELECT ${id.slice(2)} FROM cost_daily WHERE day >= ?1)`;
  const byOwner = (ofTask, ofPr) => `(SELECT owner.value, owner.share, d.dim_id, d.cost_nanos AS nanos
        FROM (${ofTask}) owner CROSS JOIN cost_daily d INDEXED BY idx_cost_daily_task ON d.task_id = owner.id AND d.pr_key = '' AND d.day >= ?1
      UNION ALL SELECT owner.value, 1, d.dim_id, d.cost_nanos
        FROM (${ofPr}) owner CROSS JOIN cost_daily d INDEXED BY idx_cost_daily_pr ON d.pr_key = owner.id AND d.pr_key <> '' AND d.day >= ?1
      UNION ALL SELECT '', 1, dim_id, cost_nanos FROM cost_daily INDEXED BY idx_cost_daily_task WHERE task_id = '' AND pr_key = '' AND day >= ?1)`;
  const QUERIES = {
    "cost per merged PR, weekly, by part": `SELECT strftime('%Y-%W', day) AS week, part, SUM(nanos) FROM (
      SELECT d.settled_day AS day, k.part, SUM(d.nanos) AS nanos FROM ${PER_PR} GROUP BY 1, 2) GROUP BY 1, 2`,
    "pull requests, the 50 that cost most": `SELECT d.pr_key, SUM(d.nanos) AS nanos FROM ${PER_PR}
      WHERE k.part IN ('coding', 'reviews', 'foreman') GROUP BY 1 ORDER BY 2 DESC LIMIT 50`,
    "breakdown by model and effort": `SELECT k.model, k.effort, SUM(d.nanos) AS nanos, SUM(d.tokens), SUM(d.runs) FROM ${BY_DIM}
      GROUP BY 1, 2 ORDER BY nanos DESC LIMIT 200`,
    "reviews by workflow and judge": `SELECT k.workflow_id, k.judge_key, k.model, SUM(d.nanos), SUM(d.passes), SUM(d.fails) FROM ${BY_DIM}
      WHERE k.part = 'reviews' GROUP BY 1, 2, 3`,
    "breakdown by work stream and model": (days) => `SELECT d.value, k.model, SUM(d.nanos) FROM (SELECT value, dim_id, SUM(nanos) AS nanos FROM ${byOwner(
      `SELECT t.task_id AS id, t.work_stream_id AS value, 1 AS share FROM cost_tasks t ${active("t.task_id", days)}`,
      `SELECT p.pr_key AS id, COALESCE((SELECT t.work_stream_id FROM cost_links l JOIN cost_tasks t ON t.task_id = l.task_id
        WHERE l.pr_key = p.pr_key AND l.pr_key <> '' ORDER BY l.linked_at LIMIT 1), '') AS value FROM cost_prs p ${active("p.pr_key", days)}`)} GROUP BY 1, 2) d
      CROSS JOIN cost_dims k ON k.id = d.dim_id GROUP BY 1, 2`,
    "where the money went": (days) => `SELECT CASE WHEN k.part IN ('planning', 'overhead', 'pipelines') THEN k.part ELSE d.value END AS line,
      SUM(d.nanos) FROM (SELECT value, dim_id, SUM(nanos * share) AS nanos FROM ${byOwner(
      `SELECT t.task_id AS id, COALESCE(p.state, 'none') AS value, COALESCE(a.share, 1) AS share FROM cost_tasks t
        LEFT JOIN cost_allocations a ON a.task_id = t.task_id LEFT JOIN cost_prs p ON p.pr_key = a.pr_key ${active("t.task_id", days)}`,
      `SELECT p.pr_key AS id, p.state AS value FROM cost_prs p ${active("p.pr_key", days)}`)} GROUP BY 1, 2) d
      CROSS JOIN cost_dims k ON k.id = d.dim_id GROUP BY 1`,
  };
  // The dashboard reads on a connection of its own, in a worker that closes when idle. The cache
  // holds the indexes of a long period, so that each read does not fetch them again.
  const reader = new DatabaseSync(join(home, "harness.db"), { readOnly: true });
  reader.exec("PRAGMA cache_size = -65536");
  console.log(`Summary: ${(DAYS * ROWS_PER_DAY).toLocaleString("en-US")} rows over ${DAYS} days, ${number.toLocaleString("en-US")} pull requests, ${dims.size.toLocaleString("en-US")} descriptions, ${(size / 1e6).toFixed(0)} MB on disk\n`);
  console.log(`95th percentile of ${REPEATS} reads`);
  for (const [period, days, budget] of [["90 days", 90, 50], ["three years", DAYS, 300]]) {
    for (const [name, sql] of Object.entries(QUERIES)) {
      const statement = reader.prepare(typeof sql === "function" ? sql(days) : sql), times = [];
      for (let repeat = 0; repeat < REPEATS; repeat++) {
        const start = performance.now();
        if (statement.all(dayOf(days - 1)).length === 0) throw new Error(`"${name}" found nothing`);
        times.push(performance.now() - start);
      }
      report(`  ${period}: ${name}`, percentile(times.sort((a, b) => a - b), 0.95), budget);
    }
  }

  reader.close();

  // ---- The refresher ---------------------------------------------------------------------
  const conversations = Array.from({ length: 60 * RAW_DAYS }, () => randomUUID());
  const ledger = inserter("usage_ledger", ["note_key", "window_end_ns", "ts", "agent", "model_id", "spend_kind", "cost_usd", "input", "output", "cache_read", "cache_write"]);
  let windowId = 0;
  const store = (ts, day) => {
    const headless = random() < 0.4, [agent, model] = pick(MODELS);
    ledger(headless ? pick(["workflow:persona", "foreman:verify", "inspector:review"]) : conversations[day * 60 + Math.floor(random() * 60)],
      `${++windowId}`, ts, agent, model, headless ? "automation" : "session", random(), 1000, 200, 90_000, 4_000);
  };
  const drain = () => {
    const times = [];
    for (let more = true; more;) {
      const start = performance.now();
      more = refreshSlice(db);
      times.push(performance.now() - start);
    }
    return times;
  };
  const summarize = (name, times) => {
    const sorted = times.toSorted((a, b) => a - b), total = times.reduce((sum, time) => sum + time, 0);
    report(`  ${name}: average of ${times.length} transactions`, total / times.length, 10);
    report(`  ${name}: 95th percentile`, percentile(sorted, 0.95));
    report(`  ${name}: longest`, sorted.at(-1));
  };
  console.log(`\nRefresher, over ${(RAW_DAYS * RAW_PER_DAY).toLocaleString("en-US")} raw charges`);
  for (let day = 0; day < RAW_DAYS; day++) {
    atomically(db, () => { for (let index = 0; index < RAW_PER_DAY; index++) store(NOW - day * DAY_MS - index * 20_000, day); });
  }
  // As an upgrade finds them: no day, and history still to read.
  db.exec(`UPDATE usage_ledger SET cost_day = NULL; DELETE FROM cost_dirty;
    UPDATE cost_state SET history_through = (SELECT MAX(id) FROM usage_ledger)`);
  summarize("history", drain());
  const liveTimes = [];
  for (let wake = 0; wake < 200; wake++) {
    for (let index = 0; index < 5; index++) store(NOW + wake * 2_000, 0);
    liveTimes.push(...drain());
  }
  summarize("live", liveTimes);

  // ---- What the triggers cost ------------------------------------------------------------
  const storeMany = () => {
    const start = performance.now();
    atomically(db, () => { for (let index = 0; index < 20_000; index++) store(NOW, 0); });
    return (performance.now() - start) / 20_000;
  };
  storeMany();
  const marked = storeMany();
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'cost\\_%' ESCAPE '\\'").all()) db.exec(`DROP TRIGGER ${name}`);
  const plain = storeMany();
  console.log("\nStoring one charge");
  report("  without the summary's triggers", plain);
  report("  with them", marked);
  console.log(missed ? "\nA budget was missed." : "\nEvery budget was met.");
  process.exitCode = missed ? 1 : 0;
} finally {
  closeDb();
  rmSync(home, { recursive: true, force: true });
}
