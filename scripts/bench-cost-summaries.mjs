// Measures the cost summary against its budget, on a synthetic database in a temporary folder.
//
//   node --import tsx scripts/bench-cost-summaries.mjs
//
// - Reads: three years of summary (427,000 rows), asked the questions the dashboard asks.
//   Budget at the 95th percentile: 50 ms for 90 days, 300 ms for three years. The first read on
//   a new connection has nothing in memory yet, so it is also given by itself.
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
const { answerCost } = await import("../src/server/cost-summary/questions.ts");
const { DEFAULT_PR_SIZE_LIMITS } = await import("../src/shared/cost-parts.ts");
const { CostBreakdownQuerySchema, CostPrsQuerySchema, CostQuerySchema, costRange } = await import("../src/shared/cost-query.ts");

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

  // The dashboard's own reads. Each breakdown is a table a person can ask for.
  const today = dayOf(0), sizes = DEFAULT_PR_SIZE_LIMITS;
  const breakdown = (by, basis) => (period) => ["breakdown", CostBreakdownQuerySchema.parse({ period, by, basis })];
  const QUESTIONS = {
    "headline and trend": (period) => ["overview", CostQuerySchema.parse({ period })],
    "spending, reviews and quality": (period) => ["spending", CostQuerySchema.parse({ period })],
    "pull requests, most expensive": (period) => ["prs", CostPrsQuerySchema.parse({ period })],
    "merged, by model and effort": breakdown(["model", "effort"], "merged"),
    "merged, by judge and model": breakdown(["judge", "model"], "merged"),
    "spent, by model and effort": breakdown(["model", "effort"], "spent"),
    "spent, by work stream and model": breakdown(["workStream", "model"], "spent"),
    // At least 90 days, whatever the page shows.
    "insights": (period) => ["insights", CostQuerySchema.parse({ period })],
    "status and filter values": (period) => ["status", { period }],
  };
  // The dashboard reads on a connection of its own, in a worker that closes when idle. The cache
  // holds the indexes of a long period, so that each read does not fetch them again.
  let reader;
  const open = () => {
    reader?.close();
    const opened = new DatabaseSync(join(home, "harness.db"), { readOnly: true });
    opened.exec("PRAGMA cache_size = -65536");
    return opened;
  };
  console.log(`Summary: ${(DAYS * ROWS_PER_DAY).toLocaleString("en-US")} rows over ${DAYS} days, ${number.toLocaleString("en-US")} pull requests, ${dims.size.toLocaleString("en-US")} descriptions, ${(size / 1e6).toFixed(0)} MB on disk\n`);
  console.log(`95th percentile of ${REPEATS} reads`);
  for (const [name, period, budget] of [["90 days", "90d", 50], ["three years", "all", 300]]) {
    for (const [asked, ask] of Object.entries(QUESTIONS)) {
      const [kind, query] = ask(period), scope = { range: costRange(query, today), sizes }, times = [];
      for (let repeat = 0; repeat < REPEATS; repeat++) {
        if (repeat === 0) reader = open();
        const start = performance.now();
        answerCost(reader, { kind, query, scope });
        times.push(performance.now() - start);
      }
      const [first] = times;
      report(`  ${name}: ${asked}`, percentile(times.sort((a, b) => a - b), 0.95), budget);
      report("    the first, on a new connection", first);
    }
  }

  reader?.close();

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
