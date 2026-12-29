import type { DatabaseSync } from "node:sqlite";
import { automationTwinKey } from "../fleet-session-attribution.ts";
import { atomically } from "./statements.ts";

// The cost summary's tables, and the triggers that say which part of it is out of date.
//
// The triggers only mark. They run inside every write to the ledger, so they do as little as
// possible there, and the refresher recalculates a marked day from its raw rows afterwards.
// Repeats, corrections and repricing are therefore safe: the second pass replaces the first.
//
// Everything a reader needs is in the `cost_*` tables. The raw ledger is kept for 180 days and
// workflow history for less, and these outlive both.

/** The local calendar day of an epoch-millisecond SQL expression, as YYYY-MM-DD. */
export function costDaySql(ms: string): string {
  return `date(${ms} / 1000, 'unixepoch', 'localtime')`;
}

const TABLES = `
  -- Every distinct description a charge has had. A few thousand rows describe years of charges,
  -- so readers filter and group this table, and add up cost_daily by dim_id. Grouping cost_daily
  -- by the text itself sorts every row of it, which took longer than reading it.
  --
  -- An empty string means "not recorded" throughout, so every column groups without null cases.
  CREATE TABLE IF NOT EXISTS cost_dims (
    id            INTEGER PRIMARY KEY,
    part          TEXT NOT NULL,                -- COST_PARTS
    provider      TEXT NOT NULL,
    model         TEXT NOT NULL,
    effort        TEXT NOT NULL,
    effort_source TEXT NOT NULL,                -- recorded | estimated
    workflow_id   TEXT NOT NULL,
    judge_key     TEXT NOT NULL,
    round         INTEGER NOT NULL,             -- 0 when it has none
    link          TEXT NOT NULL,                -- exact | matched | shared, or '' for not linked
    UNIQUE (part, provider, model, effort, effort_source, workflow_id, judge_key, round, link)
  );

  -- One row per day, source, owner and description. A source is the ledger's note_key: a
  -- conversation, or a headless role. A day of a source is always replaced as a whole, and seq
  -- only tells its rows apart.
  --
  -- pr_key and task_id say who pays. A row with a pr_key belongs to that pull request. A row
  -- without one is split by its task's cost_allocations, and is unassigned when it has none.
  -- Planning rows never carry a pr_key, so a reader cannot count one twice. Every task_id and
  -- pr_key here has a row in cost_tasks or cost_prs, so a reader can start from those.
  CREATE TABLE IF NOT EXISTS cost_daily (
    day              TEXT NOT NULL,
    source           TEXT NOT NULL,
    seq              INTEGER NOT NULL,
    dim_id           INTEGER NOT NULL,          -- cost_dims
    task_id          TEXT NOT NULL,             -- '' for none
    pr_key           TEXT NOT NULL,             -- owner/repo#number in lower case, or ''
    workflow_run_id  TEXT NOT NULL,             -- '' for none
    cost_nanos       INTEGER NOT NULL,          -- billionths of a dollar, priced charges only
    -- Fractions, because a run shared across several pull requests is shared here too.
    charges          REAL NOT NULL,             -- ledger rows
    unpriced         REAL NOT NULL,             -- ledger rows with no known price
    runs             REAL NOT NULL,             -- headless runs, counted on the run's main model
    input            INTEGER NOT NULL,
    output           INTEGER NOT NULL,
    reasoning_output INTEGER NOT NULL,
    cache_read       INTEGER NOT NULL,
    cache_write      INTEGER NOT NULL,
    passes           INTEGER NOT NULL,          -- finished reviews that passed
    fails            INTEGER NOT NULL,
    PRIMARY KEY (day, source, seq)
  ) WITHOUT ROWID;
  -- Each answers its question without the table. By description, the rows come in the order a
  -- reader groups them, so a long period needs no sort. By owner, a reader looks each task or
  -- pull request up once and then reads its days. The last two hold every row once between them.
  CREATE INDEX IF NOT EXISTS idx_cost_daily_dim ON cost_daily(dim_id, day, cost_nanos, unpriced, runs,
    input, output, cache_read, cache_write, passes, fails);
  CREATE INDEX IF NOT EXISTS idx_cost_daily_task ON cost_daily(task_id, day, dim_id, cost_nanos, unpriced) WHERE pr_key = '';
  CREATE INDEX IF NOT EXISTS idx_cost_daily_pr ON cost_daily(pr_key, day, dim_id, cost_nanos, unpriced) WHERE pr_key <> '';

  -- The latest name of each workflow, judge and work stream, kept after its owner is deleted.
  CREATE TABLE IF NOT EXISTS cost_names (
    kind     TEXT NOT NULL,                     -- workflow | judge | work_stream
    key      TEXT NOT NULL,
    name     TEXT NOT NULL,
    named_at INTEGER NOT NULL,
    PRIMARY KEY (kind, key)
  ) WITHOUT ROWID;

  -- A copy of each task, kept after the task is deleted.
  CREATE TABLE IF NOT EXISTS cost_tasks (
    task_id        TEXT PRIMARY KEY,
    title          TEXT NOT NULL,
    kind           TEXT NOT NULL,
    repo_root      TEXT NOT NULL,
    repository     TEXT NOT NULL,               -- owner/repo, a folder name, or '' for none
    -- The planning task this one carries out, and a planning task's own id. '' for neither.
    plan_id        TEXT NOT NULL,
    work_stream_id TEXT NOT NULL                -- '' for no stream
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_cost_tasks_plan ON cost_tasks(plan_id) WHERE plan_id <> '';
  CREATE INDEX IF NOT EXISTS idx_cost_tasks_root ON cost_tasks(repo_root);

  -- Which conversations and pull requests belong together. Each row links two of the three, and
  -- a link is never removed: the live tables drop theirs when a task is deleted or rebound.
  CREATE TABLE IF NOT EXISTS cost_links (
    task_id      TEXT NOT NULL,
    conversation TEXT NOT NULL,
    pr_key       TEXT NOT NULL,
    linked_at    INTEGER NOT NULL,
    PRIMARY KEY (task_id, conversation, pr_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_cost_links_conversation ON cost_links(conversation, linked_at) WHERE conversation <> '';
  CREATE INDEX IF NOT EXISTS idx_cost_links_pr ON cost_links(pr_key, linked_at) WHERE pr_key <> '';

  -- Every pull request Mission Control follows, and its size once GitHub has been asked.
  CREATE TABLE IF NOT EXISTS cost_prs (
    pr_key              TEXT PRIMARY KEY,
    url                 TEXT NOT NULL,
    repository          TEXT NOT NULL,
    number              INTEGER NOT NULL,
    title               TEXT NOT NULL,
    state               TEXT NOT NULL,          -- open | merged | closed
    settled_at          INTEGER,                -- when it merged or closed
    settled_day         TEXT,
    -- NULL until GitHub has answered. Unknown is not the same as small.
    code_lines          INTEGER,
    documentation_lines INTEGER,
    ignored_lines       INTEGER,
    sized_at            INTEGER,
    size_failures       INTEGER NOT NULL DEFAULT 0,
    size_after          INTEGER NOT NULL DEFAULT 0, -- do not ask again before this
    exported_at         INTEGER                 -- when its cost went to exported telemetry, or was passed over
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_cost_prs_settled ON cost_prs(state, settled_day);
  CREATE INDEX IF NOT EXISTS idx_cost_prs_unsized ON cost_prs(size_after) WHERE sized_at IS NULL AND state <> 'open';
  -- What each one changed, so that new path rules apply without asking again. Its own table,
  -- because it is long and only that needs it.
  CREATE TABLE IF NOT EXISTS cost_pr_files (
    pr_key TEXT PRIMARY KEY,
    files  TEXT NOT NULL                        -- JSON PrFileLines[]
  );

  -- How a task's cost is split across pull requests. One task's shares add up to 1, or it has none.
  CREATE TABLE IF NOT EXISTS cost_allocations (
    task_id TEXT NOT NULL,
    pr_key  TEXT NOT NULL,
    share   REAL NOT NULL,
    PRIMARY KEY (task_id, pr_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_cost_allocations_pr ON cost_allocations(pr_key);

  -- What to recalculate: a source and day, or a task or pull request to copy again (day is '').
  CREATE TABLE IF NOT EXISTS cost_dirty (
    kind TEXT NOT NULL,                         -- task | pr | day
    day  TEXT NOT NULL,
    key  TEXT NOT NULL,
    PRIMARY KEY (kind, day, key)
  ) WITHOUT ROWID;

  -- For runs that finished before runs said what they were for: what each is shared across.
  CREATE TABLE IF NOT EXISTS spend_shares (
    role   TEXT NOT NULL,
    run_id TEXT NOT NULL,
    kind   TEXT NOT NULL,                       -- conversation | pr
    key    TEXT NOT NULL,
    share  REAL NOT NULL,
    PRIMARY KEY (role, run_id, kind, key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_spend_shares_key ON spend_shares(kind, key);
`;

const STATE_TABLE = `
  CREATE TABLE cost_state (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    generation      INTEGER NOT NULL DEFAULT 0,  -- goes up with every change a reader can see
    sealed_before   TEXT NOT NULL DEFAULT '',    -- days before this one are final
    -- The last ledger row written before this table existed. History is every row up to it.
    history_through INTEGER NOT NULL,
    copies_marked   INTEGER NOT NULL DEFAULT 0,
    ledger_cursor   INTEGER NOT NULL DEFAULT 0,
    shares_cursor   INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO cost_state (id, history_through) SELECT 1, COALESCE(MAX(id), 0) FROM usage_ledger;
`;

/** `INSERT OR IGNORE` would take its conflict rule from the statement that fired the trigger. */
const ONCE = "ON CONFLICT DO NOTHING";

function markDays(rows: string): string {
  return `INSERT INTO cost_dirty (kind, day, key) ${rows} ${ONCE};`;
}

const UNSEALED = ">= (SELECT sealed_before FROM cost_state)";

function changed(columns: readonly string[]): string {
  return columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(" OR ");
}

function onChange(name: string, table: string, columns: readonly string[], when: string, body: string): string {
  return `CREATE TRIGGER ${name} AFTER UPDATE OF ${columns.join(", ")} ON ${table}
    WHEN ${when}(${changed(columns)}) BEGIN ${body} END;`;
}

// `cost_day` is set here rather than by the five ledger writers, so a sixth cannot forget it.
// `ts` counts even within one day, because it decides which task a charge belongs to.
const LEDGER_COLUMNS = [
  "ts", "cost_usd", "cost_known", "cost_basis", "input", "output", "reasoning_output", "cache_read", "cache_write",
  "agent", "model_id", "effort", "effort_source", "session_id", "cost_day",
];

function ledgerTriggers(): string {
  const day = (row: string) => `SELECT 'day', ${row}.cost_day, ${row}.note_key WHERE ${row}.cost_day ${UNSEALED}`;
  return `
    CREATE TRIGGER cost_ledger_day AFTER INSERT ON usage_ledger WHEN NEW.cost_day IS NULL BEGIN
      UPDATE usage_ledger SET cost_day = ${costDaySql("NEW.ts")} WHERE id = NEW.id;
    END;
    -- A row that has no day yet belongs to the history step, which also has its effort to fill.
    CREATE TRIGGER cost_ledger_moved AFTER UPDATE OF ts ON usage_ledger
      WHEN NEW.ts <> OLD.ts AND OLD.cost_day IS NOT NULL BEGIN
      UPDATE usage_ledger SET cost_day = ${costDaySql("NEW.ts")} WHERE id = NEW.id;
    END;
    ${onChange("cost_ledger_changed", "usage_ledger", LEDGER_COLUMNS, "NEW.cost_day IS NOT NULL AND ",
      markDays(day("NEW")) + markDays(`${day("OLD")} AND OLD.cost_day <> NEW.cost_day`))}
    -- A headless run also exports the session copy of its own spend. Whichever lands second,
    -- the copy's days have to be worked out again without it.
    CREATE TRIGGER cost_ledger_twin AFTER INSERT ON usage_ledger WHEN NEW.spend_kind = 'automation' BEGIN
      ${markDays(`SELECT DISTINCT 'day', cost_day, note_key FROM usage_ledger INDEXED BY idx_ledger_key
        WHERE note_key = ${automationTwinKey("NEW")} AND spend_kind = 'session' AND cost_day ${UNSEALED}`)}
    END;`;
}

function runTriggers(table: string, columns: readonly string[]): string {
  const body = markDays(`SELECT DISTINCT 'day', cost_day, note_key FROM usage_ledger INDEXED BY idx_automation_run_latest
    WHERE spend_kind = 'automation' AND note_key = NEW.role AND window_end_ns = NEW.run_id AND cost_day ${UNSEALED}`);
  return `
    CREATE TRIGGER cost_${table}_insert AFTER INSERT ON ${table} BEGIN ${body} END;
    ${onChange(`cost_${table}_changed`, table, columns, "", body)}`;
}

/** Copy the row again when one of these columns changes. A deletion marks nothing, so the copy stays. */
function copyTriggers(table: string, kind: "task" | "pr", key: string, columns: readonly string[]): string {
  const body = markDays(`SELECT '${kind}', '', NEW.${key} WHERE NEW.${key} IS NOT NULL`);
  return `
    CREATE TRIGGER cost_${table}_insert AFTER INSERT ON ${table} BEGIN ${body} END;
    ${onChange(`cost_${table}_changed`, table, [key, ...columns], "", body)}`;
}

function triggers(): string {
  const binding = ["agent_session_id", "pr_url", "merged_at"];
  const nameStream = `INSERT INTO cost_names (kind, key, name, named_at)
    VALUES ('work_stream', NEW.id, NEW.name, NEW.updated_at)
    ON CONFLICT (kind, key) DO UPDATE SET name = excluded.name, named_at = excluded.named_at;`;
  return [
    ledgerTriggers(),
    runTriggers("spend_context", ["link", "task_id", "conversation_key", "pr_url", "workflow_id", "workflow_name",
      "workflow_run_id", "round", "judge_key", "judge_name", "verdict"]),
    runTriggers("spend_shares", ["share"]),
    copyTriggers("tasks", "task", "id", ["title", "kind", "repo_root", "workspace_kind", "work_stream_id",
      "dependencies", "plan_inputs"]),
    copyTriggers("task_work_episode_bindings", "task", "task_id", binding),
    copyTriggers("historical_task_work_episode_bindings", "task", "task_id", binding),
    copyTriggers("work_episode_prs", "task", "task_id", ["pr_url", "merged_at"]),
    copyTriggers("work_episode_sibling_prs", "task", "task_id", ["pr_url", "merged_at", "closed_at"]),
    copyTriggers("inspector_prs", "pr", "key", ["state", "observed_state", "merged_at", "title", "note_key", "session_id"]),
    `CREATE TRIGGER cost_work_streams_insert AFTER INSERT ON work_streams BEGIN ${nameStream} END;
     CREATE TRIGGER cost_work_streams_changed AFTER UPDATE OF name ON work_streams BEGIN ${nameStream} END;`,
  ].join("\n");
}

/**
 * Replace the triggers when any is missing or differs from this build's, so a changed one reaches
 * existing databases and a rebuilt table gets back the ones it lost.
 */
function installTriggers(db: DatabaseSync): void {
  const wanted = triggers();
  const installed = db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'cost\\_%' ESCAPE '\\'`)
    .all() as unknown as { name: string; sql: string }[];
  // SQLite keeps the text of a trigger exactly as it was given.
  if (installed.length === wanted.split("CREATE TRIGGER ").length - 1 && installed.every(({ sql }) => wanted.includes(sql))) return;
  atomically(db, () => {
    for (const { name } of installed) db.exec(`DROP TRIGGER ${name}`);
    db.exec(wanted);
  });
}

/**
 * Create the summary, empty. The refresher fills it after startup, so an upgrade is not slowed
 * by the size of the ledger. Runs after every table it watches exists with its current columns.
 */
export function installCostSummaries(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cost_state'").get()) createTables(db);
  installTriggers(db);
}

function createTables(db: DatabaseSync): void {
  atomically(db, () => {
    db.exec(TABLES);
    db.exec(STATE_TABLE);
    db.exec(`
      -- For finding the runs a new link changes.
      CREATE INDEX IF NOT EXISTS idx_spend_context_pr ON spend_context(lower(pr_url)) WHERE pr_url IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_spend_context_conversation
        ON spend_context(conversation_key) WHERE conversation_key IS NOT NULL;
      INSERT INTO cost_names (kind, key, name, named_at) SELECT 'work_stream', id, name, updated_at FROM work_streams;`);
  });
}
