import type { TelemetryDeliveryState } from "@shared/telemetry.ts";
import { installJournalBacklog } from "./journal-backlog.ts";
import type { DatabaseSync } from "node:sqlite";

export function prObservationBytesSql(prefix = ""): string {
  return `LENGTH(${prefix}task_id) + LENGTH(${prefix}pr_key) + LENGTH(${prefix}pr_url)
      + LENGTH(${prefix}repo_key) + LENGTH(${prefix}repo_role) + LENGTH(${prefix}task_kind)
      + LENGTH(${prefix}context_json) + LENGTH(COALESCE(${prefix}session_id,'')) + 24`;
}

// Both delivery indexes persist this predicate. Rebuild them in the migration that changes it.
export const UNDELIVERED_STATES = ["pending", "retry", "leased"] as const satisfies readonly TelemetryDeliveryState[];
export const UNDELIVERED_STATES_SQL = `('${UNDELIVERED_STATES.join("','")}')`;

export const TERMINAL_STATES_SQL = "('accepted','rejected','expired')";

/**
 * The telemetry facility's tables, on the daemon database's own upgrade path.
 *
 * WHY `harness.db` rather than a second SQLite file, which P1 left open:
 *
 * The separate file buys one thing - an independently enforceable disk quota - and costs four.
 * It needs its own version/recovery/upgrade lifecycle, its own ownership story beside
 * `state-ownership`, its own backup inclusion, and it gives up the one property this whole
 * design leans on: that a projection checkpoint, its aggregate state and its output batch
 * commit in ONE transaction with the same writer that already serializes every other write in
 * this process. Splitting the file would not remove that requirement, it would just move it
 * onto a second connection with no shared transaction.
 *
 * The quota argument is also weaker than it looks. A logical quota in a shared file is not a
 * hard cap on the file or its WAL either way, and the measured physical envelope (recorded in
 * docs/observability.md) is small enough that an enforced 256 MiB logical budget plus the
 * retention sweep bounds it adequately. If a later phase needs a hard disk cap, the store
 * interface here is the seam to move; nothing above it names a file.
 *
 * Everything below is created on every open and must stay idempotent, exactly like the rest of
 * `upgradeDatabaseToCurrentSchema`. Forward migrations go in `migrateTelemetry` beside it.
 */
export function createTelemetryTables(d: DatabaseSync): void {
  d.exec(`
    -- Bounded source checkpoints, not workflow history. No raw evidence or text.
    CREATE TABLE IF NOT EXISTS telemetry_source_state (
      namespace TEXT NOT NULL,
      id TEXT NOT NULL,
      version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, id)
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_source_state_expiry
      ON telemetry_source_state(expires_at);

    -- Immutable resource identity: what OTLP calls the producing entity. Content addressed,
    -- so two boots of the same build share one row and an upgrade mints a new one - which is
    -- exactly the behaviour that stops a replay after an upgrade restamping old batches with
    -- the new binary's service.version.
    CREATE TABLE IF NOT EXISTS telemetry_resources (
      id              TEXT PRIMARY KEY,
      attributes_json TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );

    -- Immutable execution/association context, referenced by journal rows rather than copied
    -- into them. Pruned only when nothing references it.
    CREATE TABLE IF NOT EXISTS telemetry_contexts (
      id              TEXT PRIMARY KEY,
      attributes_json TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );

    -- The canonical journal. One row per ACCEPTED semantic fact; commit here is what
    -- "accepted" means, and everything downstream is derived from it.
    --
    -- "seq" orders PROCESSING and is not event time: an out-of-order observation keeps its own
    -- occurred_at and still projects in arrival order, which is the only order a checkpoint
    -- can advance through.
    CREATE TABLE IF NOT EXISTS telemetry_journal (
      seq              INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id         TEXT NOT NULL UNIQUE,
      envelope_version INTEGER NOT NULL,
      name             TEXT NOT NULL,
      event_version    INTEGER NOT NULL,
      source_kind      TEXT NOT NULL,
      source_id        TEXT NOT NULL,
      source_revision  INTEGER NOT NULL,
      occurred_at      INTEGER NOT NULL,
      observed_at      INTEGER NOT NULL,
      resource_id      TEXT NOT NULL,
      context_id       TEXT NOT NULL,
      actor_json       TEXT NOT NULL,
      refs_json        TEXT NOT NULL,
      refs_omitted     INTEGER NOT NULL DEFAULT 0,
      context_omitted  INTEGER NOT NULL DEFAULT 0,
      facts_json       TEXT NOT NULL,
      -- Which profiles were eligible AT CAPTURE. Enabling a profile later cannot retroactively
      -- widen this row's audience; that is the whole "no historical sharing on opt-in" rule.
      profiles_json    TEXT NOT NULL,
      -- The consent epoch each eligible profile was in at capture, so a reset cannot mix
      -- pre-reset facts into a post-reset stream.
      epochs_json      TEXT NOT NULL,
      bytes            INTEGER NOT NULL,
      -- Set when the payload aged out. The ROW survives so its identity stays deduplicable;
      -- see telemetry_source_identities for the part that outlives even this.
      payload_pruned_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_journal_occurred
      ON telemetry_journal(occurred_at);
    CREATE INDEX IF NOT EXISTS telemetry_journal_payload_seq ON telemetry_journal(seq, observed_at)
      WHERE payload_pruned_at IS NULL;
    CREATE INDEX IF NOT EXISTS telemetry_journal_payload_age ON telemetry_journal(observed_at)
      WHERE payload_pruned_at IS NULL;
    CREATE INDEX IF NOT EXISTS telemetry_journal_row_age ON telemetry_journal(observed_at)
      WHERE payload_pruned_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS telemetry_journal_context ON telemetry_journal(context_id);
    CREATE INDEX IF NOT EXISTS telemetry_journal_resource ON telemetry_journal(resource_id);

    -- Durable dedupe, deliberately its own table rather than a unique index on the journal.
    --
    -- A unique key on a row that is later deleted is not durable deduplication: once retention
    -- prunes the journal row, the same source fact would be admitted again as fresh activity.
    -- These rows are tiny and outlive the payload by the reducer-state window.
    CREATE TABLE IF NOT EXISTS telemetry_source_identities (
      source_kind     TEXT NOT NULL,
      source_id       TEXT NOT NULL,
      source_revision INTEGER NOT NULL,
      event_id        TEXT NOT NULL,
      captured_at     INTEGER NOT NULL,
      PRIMARY KEY (source_kind, source_id, source_revision)
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_identities_captured
      ON telemetry_source_identities(captured_at);

    -- Per projection and per profile: how far it has consumed, and its own bounded state.
    --
    -- Namespaced by projection id so Phase 6's analytical reducers get their own rows and
    -- their own state version, and neither phase's migration touches the other's.
    CREATE TABLE IF NOT EXISTS telemetry_projection_state (
      projection    TEXT NOT NULL,
      profile       TEXT NOT NULL,
      state_version INTEGER NOT NULL,
      consumed_seq  INTEGER NOT NULL,
      state_json    TEXT NOT NULL,
      updated_at    INTEGER NOT NULL,
      PRIMARY KEY (projection, profile)
    );

    -- Durable cumulative aggregate state: one row per metric stream.
    --
    -- The key includes resource_id and policy_epoch, and both are load-bearing. A changed
    -- app version is a different OTLP resource and therefore a different stream with its own
    -- start time; a new consent epoch is a new baseline, so a fresh product opt-in cannot
    -- inherit the operator's cumulative pre-opt-in total.
    CREATE TABLE IF NOT EXISTS telemetry_series (
      profile         TEXT NOT NULL,
      policy_epoch    INTEGER NOT NULL,
      resource_id     TEXT NOT NULL,
      instrument      TEXT NOT NULL,
      dimensions_key  TEXT NOT NULL,
      dimensions_json TEXT NOT NULL,
      catalog_version INTEGER NOT NULL,
      kind            TEXT NOT NULL,      -- counter | histogram | gauge
      -- Stream start, preserved across restarts. This is what makes a cumulative counter
      -- survive a reboot instead of looking like a reset to the backend.
      start_time      INTEGER NOT NULL,
      last_time       INTEGER NOT NULL,
      value           REAL NOT NULL DEFAULT 0,
      hist_count      INTEGER,
      hist_sum        REAL,
      hist_min        REAL,
      hist_max        REAL,
      hist_buckets    TEXT,
      exported_value          REAL,
      exported_histogram_json TEXT,
      exported_end            INTEGER,
      exported_generation     INTEGER,
      PRIMARY KEY (profile, policy_epoch, resource_id, instrument, dimensions_key)
    );

    CREATE INDEX IF NOT EXISTS telemetry_series_resource ON telemetry_series(resource_id);

    -- Immutable export payloads. A retry re-sends THIS row; it never re-aggregates and never
    -- restamps, which is what keeps an ambiguous acknowledgement from double counting.
    CREATE TABLE IF NOT EXISTS telemetry_batches (
      id                     TEXT PRIMARY KEY,
      profile                TEXT NOT NULL,
      signal                 TEXT NOT NULL,
      destination_generation INTEGER NOT NULL,
      policy_epoch           INTEGER NOT NULL,
      catalog_version        INTEGER NOT NULL,
      envelope_version       INTEGER NOT NULL,
      payload_json           TEXT NOT NULL,
      digest                 TEXT NOT NULL,
      item_count             INTEGER NOT NULL,
      bytes                  INTEGER NOT NULL,
      created_at             INTEGER NOT NULL,
      oldest_event_at        INTEGER NOT NULL
    );

    -- Delivery state, separate from the payload so one destination's failure cannot rewrite a
    -- batch another destination already accepted.
    CREATE TABLE IF NOT EXISTS telemetry_delivery (
      batch_id         TEXT PRIMARY KEY,
      profile          TEXT NOT NULL,
      signal           TEXT NOT NULL,
      state            TEXT NOT NULL,
      attempts         INTEGER NOT NULL DEFAULT 0,
      lease_owner      TEXT,
      lease_expires_at INTEGER,
      next_attempt_at  INTEGER NOT NULL,
      accepted_items   INTEGER NOT NULL DEFAULT 0,
      rejected_items   INTEGER NOT NULL DEFAULT 0,
      late_points_accounted INTEGER NOT NULL DEFAULT 0,
      waiting_for_network INTEGER NOT NULL DEFAULT 0,
      last_error       TEXT,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_delivery_pending ON telemetry_delivery(profile, state)
      WHERE state IN ${UNDELIVERED_STATES_SQL};
    CREATE INDEX IF NOT EXISTS idx_telemetry_delivery_ready
      ON telemetry_delivery(profile, signal, state, next_attempt_at);

    -- Per-profile destination identity. The generation moves on every endpoint change and the
    -- policy epoch on every consent transition, so a queued batch can be matched against the
    -- destination it was built for and never silently follow a changed endpoint.
    CREATE TABLE IF NOT EXISTS telemetry_destinations (
      profile          TEXT PRIMARY KEY,
      generation       INTEGER NOT NULL DEFAULT 1,
      policy_epoch     INTEGER NOT NULL DEFAULT 1,
      -- A DIGEST of the endpoint, never the endpoint. Enough to detect a change, useless to
      -- anything that reads this table looking for somewhere to send data.
      endpoint_digest  TEXT NOT NULL DEFAULT '',
      paused_reason    TEXT,
      last_accepted_at INTEGER,
      last_error       TEXT,
      waiting_since    INTEGER,
      late_points_sent INTEGER NOT NULL DEFAULT 0,
      updated_at       INTEGER NOT NULL
    );

    -- Export credentials, resolved at SEND time and never at projection time.
    --
    -- Its own table rather than a field on the config blob, and that is the privacy contract
    -- rather than tidiness: "app_config" is enumerated by the settings backup service and
    -- returned by the config API, so a credential living there would be copied into every
    -- snapshot and echoed to every dashboard read.
    CREATE TABLE IF NOT EXISTS telemetry_secrets (
      profile      TEXT PRIMARY KEY,
      header_name  TEXT NOT NULL,
      header_value TEXT NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    -- Phase 3's observation-only pull request associations: the ONE place a verified
    -- delivery fact can survive its source ownership disappearing.
    --
    -- Why a telemetry table and not an archived operational binding:
    -- invalidateTaskOwnershipInTransaction deletes a task's current work-episode binding
    -- without archiving it, so mergedPrFor and taskPrPollTargets both lose the
    -- association and a merge landing afterwards is observed by nothing. Copying the
    -- invalidated binding into historical_task_work_episode_bindings would restore the
    -- observation AND make it eligible for operational task completion and dependency
    -- release, which is a policy change this phase has no business making. So the
    -- observation is kept over here instead, with no authority over anything.
    --
    -- pr_url is LOCAL POLLING METADATA and never leaves this table. Every exported record
    -- identifies the pull request by pr_key, a digest, which is what lets an operator
    -- count deliveries without publishing a repository's branch names.
    CREATE TABLE IF NOT EXISTS telemetry_pr_observations (
      task_id       TEXT NOT NULL,
      pr_key        TEXT NOT NULL,
      pr_url        TEXT NOT NULL,
      repo_key      TEXT NOT NULL,
      repo_role     TEXT NOT NULL,           -- primary | secondary
      task_kind     TEXT NOT NULL,
      -- The attribution FROZEN at first association, so a late merge is reported against the
      -- session and context that produced it rather than against whatever exists today.
      context_json  TEXT NOT NULL,
      session_id    TEXT,
      associated_at INTEGER NOT NULL,
      merged_at     INTEGER,
      -- When this observation stops being polled for and is swept. The late-outcome horizon,
      -- shared with the reducer-state window so the two cannot drift apart.
      expires_at    INTEGER NOT NULL,
      PRIMARY KEY (task_id, pr_key)
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_pr_observations_open
      ON telemetry_pr_observations(merged_at, expires_at);

    -- One source observation interval per task. Reopening rotates it even before another
    -- dispatch; terminal cleanup publications retain it. It has no operational authority.
    CREATE TABLE IF NOT EXISTS telemetry_task_outcome_state (
      task_id       TEXT PRIMARY KEY,
      interval_id   TEXT NOT NULL,
      dispatched_at INTEGER,
      terminal      INTEGER NOT NULL,
      observed_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_task_outcome_state_observed
      ON telemetry_task_outcome_state(observed_at);

    -- The hourly export ledger: which distinct series a budgeted destination has already
    -- exported in each UTC clock hour, and what each one costs. Keyed by profile and hour and
    -- deliberately NOT by consent epoch or export shape, because the backend that bills an hour
    -- keeps counting what it already received when either of those changes underneath it.
    CREATE TABLE IF NOT EXISTS telemetry_export_hours (
      profile       TEXT NOT NULL,
      hour_start    INTEGER NOT NULL,
      series_digest TEXT NOT NULL,
      weight        INTEGER NOT NULL,
      PRIMARY KEY (profile, hour_start, series_digest)
    );

    -- What could NOT be recorded, aggregated by kind so it is bounded by the vocabulary rather
    -- than by how bad the day was.
    CREATE TABLE IF NOT EXISTS telemetry_gaps (
      kind     TEXT PRIMARY KEY,
      count    INTEGER NOT NULL DEFAULT 0,
      first_at INTEGER NOT NULL,
      last_at  INTEGER NOT NULL,
      detail   TEXT NOT NULL DEFAULT ''
    );
  `);
}

/**
 * Forward migrations for the tables above, run on every open after the CREATEs.
 *
 * Each addition must be idempotent: this runs on every start. An index over an added column is
 * created here, after the column exists, never in the CREATE above.
 */
export function migrateTelemetry(d: DatabaseSync): void {
  d.exec("SAVEPOINT telemetry_schema");
  try {
    migrateTelemetryColumns(d);
    installTelemetryByteTotal(d);
    installDeliveryTotals(d);
    // batch_created_at tracks payload presence, including batches with zero bytes.
    d.exec(`CREATE INDEX IF NOT EXISTS telemetry_terminal_payload_age ON telemetry_delivery(updated_at)
              WHERE state IN ${TERMINAL_STATES_SQL} AND batch_created_at IS NOT NULL;
            CREATE INDEX IF NOT EXISTS telemetry_terminal_row_age ON telemetry_delivery(updated_at)
              WHERE state IN ${TERMINAL_STATES_SQL} AND batch_created_at IS NULL`);
    installJournalBacklog(d);
    d.exec("RELEASE telemetry_schema");
  } catch (error) {
    d.exec("ROLLBACK TO telemetry_schema; RELEASE telemetry_schema");
    throw error;
  }
}

function migrateTelemetryColumns(d: DatabaseSync): void {
  addTelemetryColumn(d, "telemetry_series", "exported_value", "REAL");
  addTelemetryColumn(d, "telemetry_series", "exported_histogram_json", "TEXT");
  addTelemetryColumn(d, "telemetry_series", "exported_end", "INTEGER");
  addTelemetryColumn(d, "telemetry_series", "exported_generation", "INTEGER");
  addTelemetryColumn(d, "telemetry_destinations", "waiting_since", "INTEGER");
  addTelemetryColumn(
    d,
    "telemetry_destinations",
    "late_points_sent",
    "INTEGER NOT NULL DEFAULT 0",
  );
  addTelemetryColumn(
    d,
    "telemetry_delivery",
    "late_points_accounted",
    "INTEGER NOT NULL DEFAULT 0",
  );
  addTelemetryColumn(
    d,
    "telemetry_delivery",
    "waiting_for_network",
    "INTEGER NOT NULL DEFAULT 0",
  );
  d.exec(`CREATE INDEX IF NOT EXISTS idx_telemetry_series_heartbeat
    ON telemetry_series(profile, policy_epoch, exported_end)`);
  // The pass clock of a series' latest contribution or export, which is what "live" means to
  // an export shape's series budget. Backfilled from the newest time the row already records.
  if (addTelemetryColumn(d, "telemetry_series", "last_activity", "INTEGER")) {
    d.exec(`UPDATE telemetry_series SET last_activity = MAX(last_time, COALESCE(exported_end, 0))
             WHERE last_activity IS NULL`);
  }
  // Set while a point waits for the next clock hour under the hourly export ledger.
  addTelemetryColumn(d, "telemetry_series", "deferred_at", "INTEGER");
  d.exec(`CREATE INDEX IF NOT EXISTS idx_telemetry_series_live
    ON telemetry_series(profile, policy_epoch, last_activity)`);
}

// A delivery can outlive its payload. Keep counting that delivery while removing
// its bytes and age, just as the original left join did. All changes, including
// retention and rollback, go through the same writer transaction.
function installDeliveryTotals(d: DatabaseSync): void {
  if (d.prepare("SELECT 1 FROM sqlite_schema WHERE name='telemetry_delivery_totals'").get()) return;
  const add = (row: "OLD" | "NEW", sign: number) => `
    INSERT INTO telemetry_delivery_totals(profile,state,deliveries,bytes)
      VALUES (${row}.profile,${row}.state,${sign},${sign}*COALESCE(${row}.batch_bytes,0))
      ON CONFLICT(profile,state) DO UPDATE SET
        deliveries=deliveries+excluded.deliveries, bytes=bytes+excluded.bytes;`;
  const copyBatch = `UPDATE telemetry_delivery SET (batch_bytes,batch_created_at) =
    (SELECT bytes,created_at FROM telemetry_batches WHERE id=NEW.batch_id) WHERE batch_id=NEW.batch_id;`;
  d.exec(`
    ALTER TABLE telemetry_delivery ADD COLUMN batch_bytes INTEGER;
    ALTER TABLE telemetry_delivery ADD COLUMN batch_created_at INTEGER;
    UPDATE telemetry_delivery SET (batch_bytes,batch_created_at) =
      (SELECT bytes,created_at FROM telemetry_batches WHERE id=telemetry_delivery.batch_id);
    CREATE INDEX telemetry_delivery_oldest ON telemetry_delivery(profile,batch_created_at)
      WHERE state IN ${UNDELIVERED_STATES_SQL} AND batch_created_at IS NOT NULL;
    CREATE TABLE telemetry_delivery_totals (
      profile TEXT NOT NULL, state TEXT NOT NULL, deliveries INTEGER NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY(profile,state)
    ) WITHOUT ROWID;
    INSERT INTO telemetry_delivery_totals
      SELECT profile,state,COUNT(*),SUM(COALESCE(batch_bytes,0)) FROM telemetry_delivery GROUP BY profile,state;

    CREATE TRIGGER telemetry_delivery_total_insert AFTER INSERT ON telemetry_delivery BEGIN
      ${add("NEW", 1)} ${copyBatch} END;
    CREATE TRIGGER telemetry_delivery_total_delete AFTER DELETE ON telemetry_delivery BEGIN
      ${add("OLD", -1)} END;
    CREATE TRIGGER telemetry_delivery_total_update AFTER UPDATE OF profile,state,batch_bytes ON telemetry_delivery
      WHEN NEW.profile<>OLD.profile OR NEW.state<>OLD.state OR NEW.batch_bytes IS NOT OLD.batch_bytes
      BEGIN ${add("OLD", -1)} ${add("NEW", 1)} END;
    CREATE TRIGGER telemetry_delivery_move AFTER UPDATE OF batch_id ON telemetry_delivery
      WHEN NEW.batch_id<>OLD.batch_id BEGIN ${copyBatch} END;

    CREATE TRIGGER telemetry_batch_delivery_insert AFTER INSERT ON telemetry_batches BEGIN
      UPDATE telemetry_delivery SET batch_bytes=NEW.bytes,batch_created_at=NEW.created_at WHERE batch_id=NEW.id;
    END;
    CREATE TRIGGER telemetry_batch_delivery_delete AFTER DELETE ON telemetry_batches BEGIN
      UPDATE telemetry_delivery SET batch_bytes=NULL,batch_created_at=NULL WHERE batch_id=OLD.id;
    END;
    CREATE TRIGGER telemetry_batch_delivery_update AFTER UPDATE OF id,bytes,created_at ON telemetry_batches BEGIN
      UPDATE telemetry_delivery SET batch_bytes=NULL,batch_created_at=NULL WHERE batch_id=OLD.id AND OLD.id<>NEW.id;
      UPDATE telemetry_delivery SET batch_bytes=NEW.bytes,batch_created_at=NEW.created_at WHERE batch_id=NEW.id;
    END;
  `);
}

// Each expression is the logical budget charge for one row. The same formula seeds
// existing installations and maintains the total in the transaction that changed a row.
function installTelemetryByteTotal(d: DatabaseSync): void {
  if (d.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='telemetry_byte_total'").get()) return;
  const charges: Record<string, (prefix: string) => string> = {
    journal: p => `CASE WHEN ${p}payload_pruned_at IS NULL THEN ${p}bytes ELSE 0 END`,
    batches: p => `${p}bytes`,
    projection_state: p => `LENGTH(CAST(${p}state_json AS BLOB))`,
    source_state: p => `${p}bytes`,
    task_outcome_state: p => `LENGTH(${p}task_id) + LENGTH(${p}interval_id) + 24`,
    pr_observations: prObservationBytesSql,
    delivery: p => `LENGTH(COALESCE(${p}last_error,'')) + 96`,
    series: p => `LENGTH(${p}dimensions_json) + LENGTH(COALESCE(${p}exported_histogram_json,'')) + 96`,
    source_identities: p => `LENGTH(${p}source_kind) + LENGTH(${p}source_id) + LENGTH(${p}event_id) + 24`,
    contexts: p => `LENGTH(${p}attributes_json)`,
    resources: p => `LENGTH(${p}attributes_json)`,
    export_hours: p => `LENGTH(${p}profile) + LENGTH(${p}series_digest) + 16`,
  };
  d.exec("CREATE TABLE telemetry_byte_total (bytes INTEGER NOT NULL)");
  d.exec("INSERT INTO telemetry_byte_total VALUES (0)");
  for (const [suffix, charge] of Object.entries(charges)) {
    const table = `telemetry_${suffix}`;
    d.exec(`UPDATE telemetry_byte_total SET bytes = bytes + (SELECT COALESCE(SUM(${charge("")}),0) FROM ${table})`);
    const added = `(${charge("NEW.")})`;
    const removed = `(${charge("OLD.")})`;
    for (const [event, delta] of Object.entries({ insert: added, update: `${added} - ${removed}`, delete: `-${removed}` })) {
      d.exec(`CREATE TRIGGER ${table}_bytes_${event} AFTER ${event} ON ${table}
        BEGIN UPDATE telemetry_byte_total SET bytes = bytes + ${delta}; END`);
    }
  }
}

/** The idempotent column add the migrations above use. Mirrors `db.ts`'s private helper. */
export function addTelemetryColumn(
  d: DatabaseSync,
  table: string,
  column: string,
  decl: string,
): boolean {
  const columns = d.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  if (columns.some((c) => c.name === column)) return false;
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl};`);
  return true;
}
