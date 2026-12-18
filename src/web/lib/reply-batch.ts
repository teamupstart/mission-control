import { chunkReplyBatch } from "@shared/inbox/reply-groups.ts";
import type { VoiceReplyItem } from "@shared/voice-replies.ts";

export interface ReplyBatchSendResult {
  ok: boolean;
  clearedIds?: string[];
  alreadyHandledIds?: string[];
  code?: string;
  error?: string;
}

export interface ReplyBatchOutcome {
  ok: boolean;
  clearedCount: number;
  totalCaptured: number;
  remaining: readonly VoiceReplyItem[];
  error: string | null;
  code?: string;
}

/** The sentence a failed batch is reported with: how many cleared, how many captured Replies remain, and why. */
export function replyBatchFailureText(outcome: ReplyBatchOutcome): string {
  if (outcome.clearedCount > 0) {
    const left = outcome.remaining.length;
    return `Marked ${outcome.clearedCount} of ${outcome.totalCaptured} replies read. ${left} captured ${left === 1 ? "reply" : "replies"} could not be marked read: ${outcome.error}`;
  }
  return outcome.error ?? "These replies could not be marked read.";
}

/**
 * Refusals that mean the captured set itself is no longer valid (the view changed under it), so
 * only a fresh view can act again. They match the `code` union `markReadBatch` returns.
 */
const REPLY_BATCH_REFRESH_CODES: ReadonlySet<string> = new Set(["stale-snapshot", "expired", "group-mismatch", "protected", "hidden"]);

/**
 * Whether "Retry remaining" is offered after a failed batch: captured Replies are still unread and
 * the failure was not a refusal that requires a refresh. A transport or generic failure carries no
 * refusal code and may be retried for the outstanding captured IDs only.
 */
export function canRetryRemainingReplies(outcome: ReplyBatchOutcome | null): boolean {
  return outcome !== null
    && !outcome.ok
    && outcome.remaining.length > 0
    && !(outcome.code !== undefined && REPLY_BATCH_REFRESH_CODES.has(outcome.code));
}

/**
 * Mark an explicit captured subset of Replies in one conversation group read, chunking at most
 * 1,000 IDs per request with per-chunk snapshot tokens. Stops at the first refused chunk and
 * returns the exact outstanding captured Replies so Retry targets only those IDs and never clears
 * fresh arrivals.
 */
export async function markReplyGroupRead(
  groupKey: string,
  capturedReplies: readonly VoiceReplyItem[],
  send: (batch: { ids: string[]; groupKey: string; snapshotToken: string }) => Promise<ReplyBatchSendResult>,
): Promise<ReplyBatchOutcome> {
  const chunks = chunkReplyBatch(groupKey, capturedReplies);
  const totalCaptured = chunks.reduce((sum, chunk) => sum + chunk.members.length, 0);
  if (totalCaptured === 0) {
    return { ok: true, clearedCount: 0, totalCaptured: 0, remaining: [], error: null };
  }
  let clearedCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const result = await send({
      ids: chunk.ids,
      groupKey: chunk.groupKey,
      snapshotToken: chunk.snapshotToken,
    });
    if (!result.ok) {
      const remaining = chunks.slice(i).flatMap((pending) => pending.members);
      return {
        ok: false,
        clearedCount,
        totalCaptured,
        remaining,
        error: result.error ?? "Could not mark these replies read.",
        ...(result.code ? { code: result.code } : {}),
      };
    }
    const handled = (result.clearedIds?.length ?? 0) + (result.alreadyHandledIds?.length ?? 0);
    clearedCount += handled > 0 ? handled : chunk.members.length;
  }
  return { ok: true, clearedCount, totalCaptured, remaining: [], error: null };
}
