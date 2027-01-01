import { PLUGIN_CHANGES_PER_MINUTE, type PluginOperationName } from "@shared/plugin-api/v1/operations.ts";
import type { UiPluginActivity, UiPluginOperationReply } from "@shared/ui-plugins.ts";
import { inTransaction, openDb } from "../db.ts";

/**
 * What each plugin did, and the one thing that stops a retry doing it twice. The only writer of
 * `ui_plugin_activity`.
 *
 * A row is written before the change is made and given its result after. So a request id that has
 * a row was already handled, whatever became of it, and is never handled again.
 */

/** Newest rows kept per plugin. Far above what the limit allows in the minute a page may retry. */
export const PLUGIN_ACTIVITY_KEPT = 500;
const MINUTE_MS = 60_000;

/** What the operations route answers: the reply, and the HTTP status it travels with. */
export interface PluginOutcome {
  status: number;
  reply: UiPluginOperationReply;
}

const UNKNOWN: PluginOutcome = {
  status: 504,
  reply: { ok: false, code: "unknown", error: "Mission Control cannot say whether this happened. Look before you try again." },
};

interface StoredRow { state: UiPluginActivity["state"]; result: string | null }

export class PluginActivity {
  /** Calls this daemon is running now, by plugin and request id. */
  private readonly running = new Map<string, Promise<PluginOutcome>>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * What an earlier call with this request id came to, or null when there was none. Waits for a
   * call still running. A row without a result that no call here is working on was left by a
   * daemon that stopped in between, so nobody knows whether the change was made.
   */
  earlier(pluginId: string, requestId: string): Promise<PluginOutcome> | null {
    const running = this.running.get(`${pluginId}\0${requestId}`);
    if (running) return running;
    const row = openDb().prepare("SELECT state, result FROM ui_plugin_activity WHERE plugin_id = ? AND request_id = ?")
      .get(pluginId, requestId) as StoredRow | undefined;
    if (!row) return null;
    return Promise.resolve(row.result === null ? UNKNOWN : JSON.parse(row.result) as PluginOutcome);
  }

  overLimit(pluginId: string): boolean {
    const { recent } = openDb().prepare("SELECT count(*) AS recent FROM ui_plugin_activity WHERE plugin_id = ? AND at > ?")
      .get(pluginId, this.now() - MINUTE_MS) as { recent: number };
    return recent >= PLUGIN_CHANGES_PER_MINUTE;
  }

  /** Record a change, make it with `change`, and record what came of it. */
  run(pluginId: string, requestId: string, operation: PluginOperationName, target: string | null, change: () => Promise<PluginOutcome>): Promise<PluginOutcome> {
    const key = `${pluginId}\0${requestId}`;
    inTransaction(() => {
      openDb().prepare("INSERT INTO ui_plugin_activity (plugin_id, request_id, operation, target, state, at) VALUES (?, ?, ?, ?, 'started', ?)")
        .run(pluginId, requestId, operation, target, this.now());
      openDb().prepare(
        "DELETE FROM ui_plugin_activity WHERE plugin_id = ? AND id NOT IN (SELECT id FROM ui_plugin_activity WHERE plugin_id = ? ORDER BY id DESC LIMIT ?)",
      ).run(pluginId, pluginId, PLUGIN_ACTIVITY_KEPT);
    });
    const running = (async () => {
      let outcome: PluginOutcome;
      // A handler that fails part way may have made the change.
      try { outcome = await change(); } catch (error) {
        console.error(`[plugins] ${operation} failed: ${error instanceof Error ? error.message : String(error)}`);
        outcome = UNKNOWN;
      }
      const state = outcome.reply.ok ? "done" : outcome.reply.code === "unknown" ? "unknown" : "refused";
      openDb().prepare("UPDATE ui_plugin_activity SET state = ?, result = ? WHERE plugin_id = ? AND request_id = ?")
        .run(state, JSON.stringify(outcome), pluginId, requestId);
      return outcome;
    })().finally(() => { this.running.delete(key); });
    this.running.set(key, running);
    return running;
  }

  /** The newest first. */
  list(pluginId: string): UiPluginActivity[] {
    const rows = openDb().prepare("SELECT request_id, operation, target, state, result, at FROM ui_plugin_activity WHERE plugin_id = ? ORDER BY id DESC LIMIT ?")
      .all(pluginId, PLUGIN_ACTIVITY_KEPT) as unknown as Array<StoredRow & { request_id: string; operation: PluginOperationName; target: string | null; at: number }>;
    return rows.map((row) => {
      const reply = row.result === null ? null : (JSON.parse(row.result) as PluginOutcome).reply;
      // A row nobody is working on will never have a result.
      const lost = row.state === "started" && !this.running.has(`${pluginId}\0${row.request_id}`);
      return {
        id: row.request_id, operation: row.operation, target: row.target, state: lost ? "unknown" : row.state,
        reason: reply?.ok === false ? reply.error : null, at: row.at,
      };
    });
  }
}
