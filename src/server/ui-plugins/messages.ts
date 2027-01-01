import type { TranscriptMessage } from "@shared/types.ts";
import type { PluginRef } from "@shared/ui-plugins.ts";
import { openDb } from "../db.ts";
import type { DeliveryConversation } from "../delivery-binding.ts";
import { pluginLedger } from "../delivery-ledgers.ts";

/**
 * Which plugin the operator sent a message with, durably and per delivery.
 *
 * The same record as a delegated message's (`delegated-turns.ts`), in a table of its own because
 * the two mean opposite things: that one says another session wrote the turn, and this one leaves
 * it the operator's.
 */

/** Record a message BEFORE it is sent. Returns its id for `releasePluginMessage`. */
export const reservePluginMessage = (conversation: DeliveryConversation, text: string, plugin: PluginRef, now = Date.now()): string =>
  pluginLedger.reserve(conversation, text, (base) => ({ ...base, plugin }), now).id;

/** Give back a message with positive evidence that nothing landed. */
export const releasePluginMessage = (noteKey: string, id: string): void => pluginLedger.release(noteKey, id);

/** The plugin behind each turn in `messages`, by message id. A turn that could be another send's has none. */
export function pluginTurns(conversation: DeliveryConversation | null | undefined, messages: readonly TranscriptMessage[]): Map<string, PluginRef> {
  return new Map([...pluginLedger.bound(conversation, messages).rows].map(([id, row]) => [id, row.plugin]));
}

/**
 * Move a session's messages once it has its native id, as review deliveries move
 * (`followNativeConversationKey`). A move between two native ids is another conversation.
 */
export function followPluginMessages(sessionId: string, fromKey: string, toKey: string): void {
  if (fromKey !== sessionId || fromKey === toKey) return;
  const moved = openDb().prepare("UPDATE ui_plugin_messages SET note_key = ? WHERE note_key = ?").run(toKey, fromKey).changes;
  if (Number(moved) > 0) pluginLedger.forgetCaches();
}

/** Drop rows of conversations no live session holds. Null live keys mean nobody knows yet, and drop nothing. */
export function prunePluginMessages(liveKeys: Iterable<string> | null, olderThan: number): number {
  if (liveKeys === null) return 0;
  const removed = Number(openDb().prepare(
    "DELETE FROM ui_plugin_messages WHERE delivered_at < ? AND note_key NOT IN (SELECT value FROM json_each(?))",
  ).run(olderThan, JSON.stringify([...new Set(liveKeys)])).changes);
  if (removed > 0) pluginLedger.forgetCaches();
  return removed;
}
