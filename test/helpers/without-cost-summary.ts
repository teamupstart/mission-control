import type { DatabaseSync } from "node:sqlite";

/**
 * Put a current database back to the version before the cost summary, keeping its rows. A test
 * that makes an older database by dropping columns calls this first: the summary's triggers name
 * those columns, and no older database has them.
 */
export function withoutCostSummary(db: DatabaseSync): void {
  const names = (type: string) => db.prepare(`SELECT name FROM sqlite_schema WHERE type = ?
    AND (name LIKE 'cost\\_%' ESCAPE '\\' OR name = 'spend_shares')`).all(type).map((row) => String(row.name));
  for (const name of names("trigger")) db.exec(`DROP TRIGGER ${name}`);
  for (const name of names("table")) db.exec(`DROP TABLE ${name}`);
  db.exec(`DROP INDEX IF EXISTS idx_spend_context_pr; DROP INDEX IF EXISTS idx_spend_context_conversation;
    ALTER TABLE usage_ledger DROP COLUMN cost_day; PRAGMA user_version = 187;`);
}
