import { PLUGIN_STORAGE_MAX_BYTES } from "@shared/plugin-api/v1/messages.ts";
import { inTransaction, openDb } from "../db.ts";

/**
 * What each plugin keeps for itself: small named texts, up to 1 MB together. The only writer of
 * `ui_plugin_storage`. A plugin's rows are its own and go when it is removed.
 */

/** Bytes, not characters, so the limit is the same whatever language a plugin stores. */
const BYTES = "length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))";

export function readPluginStorage(pluginId: string, key: string): string | null {
  const row = openDb().prepare("SELECT value FROM ui_plugin_storage WHERE plugin_id = ? AND key = ?")
    .get(pluginId, key) as { value: string } | undefined;
  return row?.value ?? null;
}

/** False when it would take the plugin past its limit. Nothing is written then. */
export function writePluginStorage(pluginId: string, key: string, value: string, limit = PLUGIN_STORAGE_MAX_BYTES): boolean {
  return inTransaction(() => {
    const { others } = openDb().prepare(`SELECT coalesce(sum(${BYTES}), 0) AS others FROM ui_plugin_storage WHERE plugin_id = ? AND key != ?`)
      .get(pluginId, key) as { others: number };
    if (others + Buffer.byteLength(key) + Buffer.byteLength(value) > limit) return false;
    openDb().prepare(
      "INSERT INTO ui_plugin_storage (plugin_id, key, value) VALUES (?, ?, ?) ON CONFLICT (plugin_id, key) DO UPDATE SET value = excluded.value",
    ).run(pluginId, key, value);
    return true;
  });
}

export function deletePluginStorage(pluginId: string, key: string): void {
  openDb().prepare("DELETE FROM ui_plugin_storage WHERE plugin_id = ? AND key = ?").run(pluginId, key);
}
