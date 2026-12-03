import type { DatabaseSync } from "node:sqlite";

/** Keep card reads proportional to their pricing metadata, even for long-lived sessions. */
export function installSessionUsageTotals(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_usage_totals'").get()) return;
  const keys = ["note_key", "cost_basis", "model_id", "pricing_version"];
  const amounts = ["cost_usd", "input", "output", "reasoning_output", "cache_read", "cache_write"];
  const columns = [...keys, "entries", "unknown", ...amounts].join(", ");
  const oldKey = keys.map(k => `${k} = OLD.${k}`).join(" AND ");
  const subtract = `
    UPDATE session_usage_totals SET entries = entries - 1, unknown = unknown - (OLD.cost_known <> 1),
      ${amounts.map(k => `${k} = ${k} - OLD.${k}`).join(", ")}
      WHERE ${oldKey} AND OLD.spend_kind = 'session';
    DELETE FROM session_usage_totals WHERE ${oldKey} AND entries = 0;`;
  const add = `
    INSERT INTO session_usage_totals (${columns})
    SELECT ${keys.map(k => `NEW.${k}`).join(", ")}, 1, NEW.cost_known <> 1,
           ${amounts.map(k => `NEW.${k}`).join(", ")} WHERE NEW.spend_kind = 'session'
    ON CONFLICT (${keys.join(", ")}) DO UPDATE SET entries = entries + 1, unknown = unknown + excluded.unknown,
      ${amounts.map(k => `${k} = ${k} + excluded.${k}`).join(", ")};`;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE session_usage_totals (
        note_key TEXT NOT NULL, cost_basis TEXT NOT NULL, model_id TEXT NOT NULL, pricing_version TEXT NOT NULL,
        entries INTEGER NOT NULL, unknown INTEGER NOT NULL, cost_usd REAL NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL, reasoning_output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
        PRIMARY KEY (${keys.join(", ")})
      ) WITHOUT ROWID;
      CREATE INDEX idx_session_usage_latest ON usage_ledger(note_key, ts) WHERE spend_kind = 'session';
      INSERT INTO session_usage_totals (${columns})
      SELECT ${keys.join(", ")}, COUNT(*), SUM(cost_known <> 1), ${amounts.map(k => `SUM(${k})`).join(", ")}
        FROM usage_ledger WHERE spend_kind = 'session' GROUP BY ${keys.join(", ")};
      CREATE TRIGGER session_usage_insert AFTER INSERT ON usage_ledger WHEN NEW.spend_kind = 'session'
      BEGIN ${add} END;
      CREATE TRIGGER session_usage_delete AFTER DELETE ON usage_ledger WHEN OLD.spend_kind = 'session'
      BEGIN ${subtract} END;
      CREATE TRIGGER session_usage_update AFTER UPDATE OF ${[...keys, ...amounts, "spend_kind", "cost_known"].join(", ")}
      ON usage_ledger WHEN OLD.spend_kind = 'session' OR NEW.spend_kind = 'session'
      BEGIN ${subtract} ${add} END;
      COMMIT;`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
