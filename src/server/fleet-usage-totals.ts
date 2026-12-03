import { bucketShifts, bucketStepBits } from "./fleet-bucket-hierarchy.ts";
import { NANODOLLARS_PER_USD, fleetContributionColumns, fleetRowContribution, sessionAmountFields, signedFleetAmounts } from "./fleet-ledger-contribution.ts";
import { automationTwinKey, installNoteBuckets, noteSpendDelta, refreshTwinTarget, scheduleFleetAttribution, sessionHasNoAutomationTwin } from "./fleet-session-attribution.ts";
import type { DatabaseSync } from "node:sqlite";

const fields = [...sessionAmountFields, "runs"];
const bucketColumns = "kind, shift, bucket, role, " + fields.join(", ");
const zeroAmounts = sessionAmountFields.map(() => "0").join(", ");
const columns = "ts, kind, role, " + fields.join(", ");

// One run spanning several model rows counts once in any window containing its
// latest row. A mutation that changes the maximum moves that one count.
function changeRunMaximum(row: string, sign: number) {
  return `INSERT INTO fleet_usage_delta (${columns})
    WITH prior AS (
      SELECT MAX(ts) AS previous FROM usage_ledger INDEXED BY idx_automation_run_latest WHERE spend_kind='automation'
        AND note_key=${row}.note_key AND window_end_ns=${row}.window_end_ns AND id<>${row}.id
    )
    SELECT stamp, 'automation', ${row}.note_key, ${zeroAmounts}, direction FROM (
      SELECT ${row}.ts AS stamp, ${sign} AS direction, previous FROM prior
      UNION ALL SELECT previous, ${-sign}, previous FROM prior WHERE previous IS NOT NULL
    ) WHERE previous IS NULL OR previous < ${row}.ts;`;
}

function changeSpend(row: string, sign: number) {
  return `INSERT INTO fleet_usage_delta (${columns})
    SELECT ${row}.ts, 'automation', ${row}.note_key,
      ${signedFleetAmounts(row, sign)}, 0
    WHERE ${row}.spend_kind='automation';
    ${noteSpendDelta(row, sign)}`;
}

function installGlobalBuckets(db: DatabaseSync): void {
  const contribution = fleetRowContribution();
  db.exec(`CREATE TABLE fleet_usage_buckets (
    kind TEXT NOT NULL, shift INTEGER NOT NULL, bucket INTEGER NOT NULL, role TEXT NOT NULL,
    entries INTEGER NOT NULL, cost INTEGER NOT NULL, unknown INTEGER NOT NULL, tokens INTEGER NOT NULL, runs INTEGER NOT NULL,
    PRIMARY KEY(kind, shift, bucket, role)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_automation_run_latest ON usage_ledger(note_key, window_end_ns, ts) WHERE spend_kind='automation';
  CREATE VIEW fleet_usage_delta (${columns}) AS SELECT NULL,NULL,NULL,${zeroAmounts},0 WHERE 0;
  CREATE TRIGGER fleet_usage_apply INSTEAD OF INSERT ON fleet_usage_delta BEGIN
    INSERT INTO fleet_usage_buckets (${bucketColumns})
    SELECT NEW.kind, column1, NEW.ts >> column1, NEW.role, ${fields.map(f => "NEW." + f).join(", ")}
      FROM (VALUES ${bucketShifts.map(s => `(${s})`).join(", ")}) WHERE 1
    ON CONFLICT(kind,shift,bucket,role) DO UPDATE SET ${fields.map(f => `${f}=${f}+excluded.${f}`).join(", ")};
  END;
  CREATE TRIGGER fleet_usage_empty AFTER UPDATE ON fleet_usage_buckets
    WHEN NEW.entries=0 AND NEW.runs=0 BEGIN
      DELETE FROM fleet_usage_buckets WHERE kind=NEW.kind AND shift=NEW.shift AND bucket=NEW.bucket AND role=NEW.role;
    END;
  INSERT INTO fleet_usage_buckets (${bucketColumns})
    WITH points(${columns}) AS (
      SELECT ts, spend_kind, CASE WHEN spend_kind='automation' THEN note_key ELSE '' END,
        ${sessionAmountFields.map(f => contribution[f]).join(", ")}, 0
      FROM usage_ledger WHERE spend_kind='automation' OR (spend_kind='session' AND ${sessionHasNoAutomationTwin("usage_ledger.note_key")})
      UNION ALL
      SELECT MAX(ts), 'automation', note_key, ${zeroAmounts},1
        FROM usage_ledger WHERE spend_kind='automation' GROUP BY note_key,window_end_ns
    )
    SELECT kind, 0, ts, role, ${fields.map(f => `SUM(${f})`).join(", ")} FROM points GROUP BY kind,ts,role;`);
  // Backfill each coarser layer once from its children, without replaying
  // every historical ledger mutation through the live write triggers.
  for (const shift of bucketShifts.slice(1)) {
    db.exec(`INSERT INTO fleet_usage_buckets (${bucketColumns}) SELECT kind, ${shift}, bucket >> ${bucketStepBits}, role,
      ${fields.map(f => `SUM(${f})`).join(", ")} FROM fleet_usage_buckets WHERE shift=${shift - bucketStepBits}
      GROUP BY kind, bucket >> ${bucketStepBits}, role`);
  }
}

export function installFleetUsageTotals(db: DatabaseSync, refreshTriggers = false): void {
  const currentBuckets = db.prepare("SELECT 1 FROM pragma_table_info('fleet_note_buckets') WHERE name='cost' AND type='INTEGER'").get();
  if (currentBuckets && !refreshTriggers) return;
  const operations = [
    ["insert", "AFTER INSERT", "NEW", 1], ["delete", "AFTER DELETE", "OLD", -1],
    ["update_old", "AFTER UPDATE", "OLD", -1], ["update_new", "AFTER UPDATE", "NEW", 1],
  ] as const;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fleet_usage_buckets'").get()) {
      for (const [operation] of operations) {
        db.exec(`DROP TRIGGER IF EXISTS fleet_spend_${operation}; DROP TRIGGER IF EXISTS fleet_run_${operation};
          DROP TRIGGER IF EXISTS fleet_twin_${operation};`);
      }
      if (!currentBuckets) {
        // Old USD buckets need a backfill from individual fixed-precision charges.
        db.exec(`DROP TRIGGER IF EXISTS fleet_adoption_insert; DROP TRIGGER IF EXISTS fleet_adoption_delete;
          DROP TRIGGER IF EXISTS fleet_adoption_move; DROP TABLE IF EXISTS fleet_attribution_pending;
          DROP TABLE IF EXISTS fleet_note_buckets; DROP VIEW fleet_usage_delta; DROP TABLE fleet_usage_buckets;`);
      }
    }
    if (!currentBuckets) {
      installGlobalBuckets(db);
      installNoteBuckets(db);
    }
    for (const [operation, timing, row, sign] of operations) {
      const update = operation.startsWith("update");
      const spendTiming = timing + (update ? ` OF ts, spend_kind, note_key, window_end_ns, ${fleetContributionColumns.join(", ")}` : "");
      const runTiming = timing + (update ? " OF ts, spend_kind, note_key, window_end_ns" : "");
      const twin = automationTwinKey(row);
      const whenChanged = update ? ` AND (OLD.spend_kind<>NEW.spend_kind OR ${automationTwinKey("OLD")}<>${automationTwinKey("NEW")})` : "";
      db.exec(`CREATE TRIGGER fleet_spend_${operation} ${spendTiming} ON usage_ledger BEGIN ${changeSpend(row, sign)} END;
        CREATE TRIGGER fleet_run_${operation} ${runTiming} ON usage_ledger WHEN ${row}.spend_kind='automation'
        BEGIN ${changeRunMaximum(row, sign)} END;
        CREATE TRIGGER fleet_twin_${operation} ${timing} ON usage_ledger WHEN ${row}.spend_kind='automation'${whenChanged}
          AND NOT EXISTS (SELECT 1 FROM usage_ledger AS other INDEXED BY idx_ledger_automation_twin WHERE spend_kind='automation'
            AND ${automationTwinKey("other")}=${twin} AND other.id<>${row}.id)
        BEGIN ${refreshTwinTarget(twin)} END;`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// PR adoption is a separate series in the same timestamp hierarchy. Both the
// daily strip and the rolling seven-day Line can therefore use exact cutoffs.
export function installPrAdoptionTotals(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='fleet_adoption_insert'").get()) return;
  const amounts = (entries: string | number) => sessionAmountFields.map(f => f === "entries" ? entries : 0).join(", ");
  const change = (row: "NEW" | "OLD", delta: number) => `
    INSERT INTO fleet_usage_delta (${columns}) VALUES (${row}.adopted_at,'pr_adoption','',${amounts(delta)},0);`;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`INSERT INTO fleet_usage_buckets (${bucketColumns})
      SELECT 'pr_adoption',0,adopted_at,'',${amounts("COUNT(*)")},0 FROM inspector_prs GROUP BY adopted_at`);
    for (const shift of bucketShifts.slice(1)) {
      db.exec(`INSERT INTO fleet_usage_buckets (${bucketColumns})
        SELECT 'pr_adoption',${shift},bucket >> ${bucketStepBits},'',${amounts("SUM(entries)")},0 FROM fleet_usage_buckets
        WHERE kind='pr_adoption' AND shift=${shift - bucketStepBits} GROUP BY bucket >> ${bucketStepBits}`);
    }
    db.exec(`CREATE TRIGGER fleet_adoption_insert AFTER INSERT ON inspector_prs BEGIN ${change("NEW", 1)} END;
      CREATE TRIGGER fleet_adoption_delete AFTER DELETE ON inspector_prs BEGIN ${change("OLD", -1)} END;
      CREATE TRIGGER fleet_adoption_move AFTER UPDATE OF adopted_at ON inspector_prs WHEN OLD.adopted_at<>NEW.adopted_at
        BEGIN ${change("OLD", -1)} ${change("NEW", 1)} END;`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function fleetWindowQuery(correctPending: boolean): string {
  // At each layer take the suffix up to the next aligned boundary, then
  // continue there using the next layer. Arithmetic stays in SQLite's int64.
  const ranges = bucketShifts.map((shift, i) => {
    const first = shift === 0 ? "$start" : `(($start >> ${shift}) + (($start & ${(1n << BigInt(shift)) - 1n}) <> 0))`;
    const end = i === bucketShifts.length - 1 ? "" : ` AND bucket < (((${first} + ${2 ** bucketStepBits - 1}) >> ${bucketStepBits}) << ${bucketStepBits})`;
    const global = `SELECT role,${fields.join(",")} FROM fleet_usage_buckets WHERE kind=$kind AND shift=${shift}
      AND bucket >= ${first}${end}`;
    if (!correctPending) return global;
    // The membership index visits only outstanding buckets in this suffix.
    // Each pending transition contributes at most 256 rows per layer regardless
    // of the lifetime or event density of the affected session.
    return global + ` UNION ALL SELECT '' AS role,
      ${sessionAmountFields.map(f => `(p.target-b.included)*b.${f} AS ${f}`).join(",")},0 AS runs
      FROM fleet_attribution_pending p CROSS JOIN fleet_note_buckets b INDEXED BY fleet_note_membership
      WHERE b.note=p.note AND b.included=1-p.target AND b.shift=${shift} AND bucket >= ${first}${end}`;
  });
  return `SELECT role, SUM(entries) AS entries, SUM(cost) / ${NANODOLLARS_PER_USD}.0 AS cost, SUM(unknown) AS unknown, SUM(tokens) AS tokens, SUM(runs) AS runs
    FROM (${ranges.join(" UNION ALL ")}) GROUP BY role ORDER BY cost DESC,tokens DESC,role`;
}

const WINDOW_QUERY = fleetWindowQuery(false);
const CORRECTED_SESSION_WINDOW_QUERY = fleetWindowQuery(true);

type FleetBucket = { role: string; entries: number; cost: number; unknown: number; tokens: number; runs: number };

function fleetWindow(db: DatabaseSync, kind: "automation" | "pr_adoption", start: number) {
  return db.prepare(WINDOW_QUERY).all({ $start: Math.ceil(start), $kind: kind }) as unknown as FleetBucket[];
}

export function automationRoles(db: DatabaseSync, start: number) {
  return fleetWindow(db, "automation", start).map(r => ({
    role: r.role, costUsd: r.unknown ? null : r.cost, tokens: r.tokens, runs: r.runs,
  }));
}

export function sessionWindow(db: DatabaseSync, start: number) {
  const bucket = db.prepare(CORRECTED_SESSION_WINDOW_QUERY).get({
    $start: Math.ceil(start), $kind: "session",
  }) as FleetBucket | undefined;
  return { costUsd: bucket?.unknown ? null : bucket?.cost ?? 0, tokens: bucket?.tokens ?? 0 };
}

export function automationWindow(db: DatabaseSync, start: number) {
  const roles = automationRoles(db, start);
  return {
    estimatedCostToday: roles.some(r => r.costUsd === null) ? null : roles.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
    tokensToday: roles.reduce((sum, r) => sum + r.tokens, 0),
    roles,
  };
}

// The second row is the dispatch threshold. Never enumerate the backlog on the writer.
export function pendingFleetAttributions(db: DatabaseSync): number {
  const count = db.prepare("SELECT note FROM fleet_attribution_pending LIMIT 2").all().length;
  if (count) scheduleFleetAttribution(db);
  return count;
}

export function adoptedPrCount(db: DatabaseSync, start: number): number {
  return fleetWindow(db, "pr_adoption", start)[0]?.entries ?? 0;
}

export function readFleetLedger(db: DatabaseSync, dayStart: number, hourStart: number) {
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec("BEGIN");
  try {
    const today = sessionWindow(db, dayStart);
    const figures = {
      estimatedCostToday: today.costUsd,
      estimatedBurnPerHour: sessionWindow(db, hourStart).costUsd,
      tokensToday: today.tokens,
      prsToday: adoptedPrCount(db, dayStart),
      automation: automationWindow(db, dayStart),
    };
    if (ownsTransaction) db.exec("COMMIT");
    return figures;
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
