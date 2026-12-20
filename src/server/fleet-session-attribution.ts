import { bucketShifts, bucketStepBits } from "./fleet-bucket-hierarchy.ts";
import { fleetRowContribution, sessionAmountFields, signedFleetAmounts } from "./fleet-ledger-contribution.ts";
import type { DatabaseSync } from "node:sqlite";
import { REVIEW_CORRECTION_SPEND_SUFFIX } from "../shared/llm-spend.ts";

const noteBucketColumns = `note, shift, bucket, included, ${sessionAmountFields.join(", ")}`;

/** A correction has its own turn key, while the provider may report usage under a shared session. */
export function automationTwinKey(row: string): string {
  return `COALESCE(${row}.otel_session_id, ${row}.window_end_ns)`;
}

/** A rejected resume can name an unrelated session. Its ID is provenance only. */
function coversOtelSession(row: string): string {
  return `(${row}.otel_session_id IS NULL OR ${row}.window_end_ns = ${row}.otel_session_id || '${REVIEW_CORRECTION_SPEND_SUFFIX}')`;
}

/**
 * The probe is wrapped in unary `+` so it carries no affinity. An expression index stores its
 * values without affinity, and comparing it against a TEXT column would apply TEXT affinity to
 * the indexed side, which SQLite cannot seek. The planner then scans every automation row once
 * per probed row: the schema 167 bucket rebuild took six minutes on a 256k-row ledger that
 * way, and well under a second with the seek. Both sides are TEXT, so the result is unchanged.
 */
export function sessionHasNoAutomationTwin(noteKeySql: string, exceptId?: string): string {
  return `NOT EXISTS (SELECT 1 FROM usage_ledger AS automation INDEXED BY idx_ledger_automation_twin
    WHERE automation.spend_kind='automation' AND ${automationTwinKey("automation")}=+(${noteKeySql})
      AND ${coversOtelSession("automation")}${exceptId ? " AND automation.id<>" + exceptId : ""})`;
}

export function restoreMismatchedSessionSpend(db: DatabaseSync): void {
  // Older triggers could exclude this session's retained buckets. Queue their
  // normal reconciliation only when no other automation report covers them.
  db.exec(`INSERT INTO fleet_attribution_pending(note,target)
    SELECT DISTINCT r.otel_session_id,1 FROM usage_ledger r
    WHERE r.spend_kind='automation' AND NOT ${coversOtelSession("r")}
      AND ${sessionHasNoAutomationTwin("r.otel_session_id")}
    ON CONFLICT(note) DO UPDATE SET target=1`);
}

// Each note bucket records whether its contribution is currently in the global
// bucket. A membership change sets one target. Reads correct the outstanding
// buckets immediately; the daemon folds them into the global totals in slices.
export function installNoteBuckets(db: DatabaseSync): void {
  const contribution = fleetRowContribution();
  const apply = (values: string[], when: string) => `
    INSERT INTO fleet_usage_buckets(kind,shift,bucket,role,${sessionAmountFields.join(",")},runs)
    SELECT 'session',NEW.shift,NEW.bucket,'',${values.join(",")},0 WHERE ${when}
    ON CONFLICT(kind,shift,bucket,role) DO UPDATE SET
      ${sessionAmountFields.map(f => `${f}=${f}+excluded.${f}`).join(",")};`;
  db.exec(`CREATE TABLE fleet_note_buckets (
    note TEXT NOT NULL, shift INTEGER NOT NULL, bucket INTEGER NOT NULL, included INTEGER NOT NULL,
    entries INTEGER NOT NULL, cost INTEGER NOT NULL, unknown INTEGER NOT NULL, tokens INTEGER NOT NULL,
    PRIMARY KEY(note,shift,bucket)
  ) WITHOUT ROWID;
  CREATE INDEX fleet_note_membership ON fleet_note_buckets(note,included,shift,bucket);
  CREATE TABLE fleet_attribution_pending(note TEXT NOT NULL UNIQUE, target INTEGER NOT NULL);
  INSERT INTO fleet_note_buckets (${noteBucketColumns})
    SELECT note_key,0,ts, ${sessionHasNoAutomationTwin("usage_ledger.note_key")},
      ${sessionAmountFields.map(f => `SUM(${contribution[f]})`).join(", ")}
      FROM usage_ledger WHERE spend_kind='session' GROUP BY note_key,ts;`);
  for (const shift of bucketShifts.slice(1)) {
    db.exec(`INSERT INTO fleet_note_buckets (${noteBucketColumns}) SELECT note,${shift},bucket >> ${bucketStepBits},included,
      ${sessionAmountFields.map(f => `SUM(${f})`).join(",")} FROM fleet_note_buckets WHERE shift=${shift - bucketStepBits}
      GROUP BY note,bucket >> ${bucketStepBits},included`);
  }
  // The global backfill already includes these rows. Install propagation only after seeding.
  db.exec(`CREATE TRIGGER fleet_note_insert AFTER INSERT ON fleet_note_buckets WHEN NEW.included BEGIN
    ${apply(sessionAmountFields.map(f => `NEW.${f}`), "1")} END;
    CREATE TRIGGER fleet_note_update AFTER UPDATE ON fleet_note_buckets BEGIN
    ${apply(sessionAmountFields.map(f => `NEW.included*NEW.${f} - OLD.included*OLD.${f}`), "NEW.included OR OLD.included")}
    DELETE FROM fleet_note_buckets WHERE NEW.entries=0 AND note=NEW.note AND shift=NEW.shift AND bucket=NEW.bucket;
    END;`);
}

export function noteSpendDelta(row: string, sign: number): string {
  return `INSERT INTO fleet_note_buckets (${noteBucketColumns})
    SELECT ${row}.note_key,column1,${row}.ts >> column1,
      ${sessionHasNoAutomationTwin(row + ".note_key")},
      ${signedFleetAmounts(row, sign)}
    FROM (VALUES ${bucketShifts.map(s => `(${s})`).join(",")}) WHERE ${row}.spend_kind='session'
    ON CONFLICT(note,shift,bucket) DO UPDATE SET
      ${sessionAmountFields.map(f => `${f}=${f}+excluded.${f}`).join(",")};`;
}

// The tuple lookup bounds the UPDATE itself. Even a nearly reconciled note
// reaches the remaining mismatches directly through the membership index.
function moveBuckets(note: string, limit: number): string {
  return `UPDATE fleet_note_buckets SET included=1-included WHERE (note,shift,bucket) IN (
    SELECT b.note,b.shift,b.bucket FROM fleet_attribution_pending p
      CROSS JOIN fleet_note_buckets b INDEXED BY fleet_note_membership
     WHERE p.note=${note} AND b.note=p.note AND b.included=1-p.target
     ORDER BY b.shift DESC,b.bucket DESC LIMIT ${limit})`;
}

function dropFinished(note: string): string {
  return `DELETE FROM fleet_attribution_pending WHERE note=${note} AND NOT EXISTS (
    SELECT 1 FROM fleet_note_buckets b INDEXED BY fleet_note_membership WHERE b.note=fleet_attribution_pending.note
      AND b.included=1-fleet_attribution_pending.target)`;
}

export function refreshTwinTarget(note: string): string {
  // Recompute from post-write state. Replays, multiple models for the same run,
  // and an adoption reversed while its buckets are moving all use this rule.
  return `DELETE FROM fleet_attribution_pending WHERE note=${note};
    INSERT INTO fleet_attribution_pending(note,target)
    SELECT ${note},target FROM (
      SELECT ${sessionHasNoAutomationTwin(note)} AS target
    ) WHERE EXISTS (SELECT 1 FROM fleet_note_buckets INDEXED BY fleet_note_membership WHERE note=${note} AND included=1-target);
    ${moveBuckets(note, 16)};
    ${dropFinished(note)};`;
}

/** Move at most one slice in one transaction. A restart resumes from the persisted membership index. */
export function reconcileFleetAttributionSlice(db: DatabaseSync): boolean {
  const pending = db.prepare("SELECT note FROM fleet_attribution_pending ORDER BY rowid LIMIT 1").get();
  if (!pending) return false;
  db.exec("SAVEPOINT fleet_attribution_slice");
  try {
    db.prepare(moveBuckets("$note", 64)).run(pending);
    db.prepare(dropFinished("$note")).run(pending);
    db.exec("RELEASE fleet_attribution_slice");
    return true;
  } catch (error) {
    db.exec("ROLLBACK TO fleet_attribution_slice; RELEASE fleet_attribution_slice");
    throw error;
  }
}

const scheduled = new WeakSet<DatabaseSync>();

export function scheduleFleetAttribution(db: DatabaseSync): void {
  if (scheduled.has(db)) return;
  scheduled.add(db);
  const drain = () => {
    try {
      if (db.isOpen && reconcileFleetAttributionSlice(db)) {
        setImmediate(drain).unref();
        return;
      }
    } catch (error) {
      console.error("[fleet-cost] attribution reconciliation failed", error);
    }
    scheduled.delete(db);
  };
  setImmediate(drain).unref();
}
