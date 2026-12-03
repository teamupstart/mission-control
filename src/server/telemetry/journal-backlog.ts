import type { DatabaseSync } from "node:sqlite";

// Sequence numbers are SQLite integers. Each level counts 256 adjacent groups
// from the level below it. Level zero is the journal's integer primary key.
const step = 8;
const mask = 2 ** step - 1;
const levels = Array.from({ length: Math.ceil(64 / step) - 1 }, (_, i) => (i + 1) * step);

export function installJournalBacklog(d: DatabaseSync): void {
  if (d.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='telemetry_journal_counts'").get()) return;
  const buckets = "telemetry_journal_counts";
  const add = `INSERT INTO ${buckets}(level,bucket,n)
    SELECT column1, NEW.seq >> column1, 1 FROM (VALUES ${levels.map(level => `(${level})`).join(",")})
    WHERE NEW.payload_pruned_at IS NULL
    ON CONFLICT(level,bucket) DO UPDATE SET n=n+1;`;
  const remove = levels.map(level => {
    const key = `level=${level} AND bucket=(OLD.seq >> ${level})`;
    return `UPDATE ${buckets} SET n=n-1 WHERE OLD.payload_pruned_at IS NULL AND ${key};
      DELETE FROM ${buckets} WHERE ${key} AND n=0;`;
  }).join("\n");

  d.exec("SAVEPOINT journal_backlog");
  try {
    d.exec(`CREATE TABLE ${buckets}(level INTEGER NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY(level,bucket)) WITHOUT ROWID;
      INSERT INTO ${buckets} SELECT ${step},seq >> ${step},COUNT(*) FROM telemetry_journal
        WHERE payload_pruned_at IS NULL GROUP BY seq >> ${step};`);
    for (const level of levels.slice(1)) {
      d.exec(`INSERT INTO ${buckets} SELECT ${level},bucket >> ${step},SUM(n) FROM ${buckets}
        WHERE level=${level-step} GROUP BY bucket >> ${step}`);
    }
    d.exec(`CREATE TRIGGER telemetry_journal_count_insert AFTER INSERT ON telemetry_journal
        WHEN NEW.payload_pruned_at IS NULL BEGIN ${add} END;
      CREATE TRIGGER telemetry_journal_count_delete AFTER DELETE ON telemetry_journal
        WHEN OLD.payload_pruned_at IS NULL BEGIN ${remove} END;
      CREATE TRIGGER telemetry_journal_count_update AFTER UPDATE ON telemetry_journal
        WHEN OLD.seq<>NEW.seq OR (OLD.payload_pruned_at IS NULL)<>(NEW.payload_pruned_at IS NULL)
        BEGIN ${remove} ${add} END;
      RELEASE journal_backlog`);
  } catch (error) {
    d.exec("ROLLBACK TO journal_backlog; RELEASE journal_backlog");
    throw error;
  }
}

// Count the remaining siblings of the checkpoint at each level. The ranges
// are disjoint, and each probe visits at most 255 keys even at checkpoint zero.
const backlogSql = `SELECT SUM(n) AS n FROM (
  SELECT COUNT(*) AS n FROM telemetry_journal WHERE seq > $seq AND seq <= ($seq | ${mask}) AND payload_pruned_at IS NULL
  ${levels.map(level => `UNION ALL SELECT n FROM telemetry_journal_counts
    WHERE level=${level} AND bucket > ($seq >> ${level})
      ${level === levels.at(-1) ? "" : `AND bucket <= (($seq >> ${level}) | ${mask})`}`).join("\n")}
)`;

export function journalBacklog(d: DatabaseSync, consumedSeq: number): number {
  return Number(d.prepare(backlogSql).get({ seq: consumedSeq })!.n);
}
