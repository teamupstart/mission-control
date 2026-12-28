import { DatabaseSync } from "node:sqlite";
import { APP_CONFIG_ENTRIES, type AppConfigEntry, type AppConfigValue } from "../shared/app-config-entries.ts";
import { databasePath } from "./config.ts";

/** Shared by the daemon and the offline reader. Only a missing row is unset. */
export function readConfigRow<Entry extends AppConfigEntry>(db: DatabaseSync, entry: Entry): AppConfigValue<Entry> | undefined {
  const row = db.prepare("SELECT value FROM app_config WHERE key = ?").get(entry.key);
  if (!row) return undefined;
  if (typeof row.value !== "string") throw new SyntaxError("Expected JSON text in app_config");
  return JSON.parse(row.value) as AppConfigValue<Entry>;
}

/** Never create or migrate the database when recovering an offline service. */
export function readOfflineFeatureFlags(state: string) {
  const entry = APP_CONFIG_ENTRIES.featureFlags;
  const db = new DatabaseSync(databasePath(state), { readOnly: true });
  try {
    const value = readConfigRow(db, entry);
    return entry.schema.parse(value === undefined ? {} : value);
  } finally {
    db.close();
  }
}
