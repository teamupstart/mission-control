import type { IntentNoticeStatus } from "@shared/intent.ts";
import { markIntentNotice } from "../db.ts";

/**
 * The intent notice (docs/plans/editable-intent, contract C4): the one sender of a turn with origin
 * `intent`. A session whose intent was changed by the operator's click, a revert or a carry-over
 * seed is told the new intent and its version. The text comes from `src/shared/intent.ts`.
 *
 * It rides the composer's outbox (`PendingTurnManager.submitIntentNotice`), so a busy session gets
 * the notice queued behind its current turn and an idle one receives it at once, through the same
 * drain, transport and authorship ledger as any queued message. The row id's prefix marks it as
 * the daemon's (`intent`), so the Goal pipeline never captures it as the operator's instruction.
 */

/** The outbox this module queues into. Bound once at daemon startup; tests bind a fake. */
export interface IntentNoticeOutbox {
  submitIntentNotice(sessionId: string, text: string): { ok: boolean; error?: string };
}

let outbox: IntentNoticeOutbox | null = null;

/** Bind (or, with null, unbind) the outbox notices are queued into. */
export function bindIntentNoticeOutbox(next: IntentNoticeOutbox | null): void {
  outbox = next;
}

/**
 * Send one intent notice. `sent` once the outbox queued it; `skipped` when there is no outbox yet
 * or the session cannot be messaged at all. Given a change-log row id, records the outcome on that
 * row (`markIntentNotice`), once. Never throws: the intent change it reports has already committed.
 */
export function sendIntentNotice(sessionId: string, text: string, changeId?: number): IntentNoticeStatus {
  let status: IntentNoticeStatus = "skipped";
  try {
    status = outbox?.submitIntentNotice(sessionId, text).ok ? "sent" : "skipped";
  } catch (error) {
    console.error(`[intent] notice for ${sessionId} was not queued:`, error instanceof Error ? error.message : String(error));
  }
  if (changeId !== undefined) {
    try {
      markIntentNotice(changeId, status);
    } catch (error) {
      console.error(`[intent] could not record the notice on change ${changeId}:`, error instanceof Error ? error.message : String(error));
    }
  }
  return status;
}
