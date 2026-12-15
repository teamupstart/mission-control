import type { CallHoldList, CallHoldSummary } from "@shared/voice-call-holds.ts";

/** A quiet call still shows the banner. Read lines stay available until the next call. */
export function showHeldReplies(summary?: CallHoldSummary): summary is CallHoldSummary {
  return !!summary && (summary.active || summary.total > 0);
}

/**
 * Which held list the panel shows when another arrives: a read of the list, or an action's answer.
 *
 * Only the daemon the voice state names (`liveSource`, from the latest `callHold` summary) is
 * believed. A list from any other source is a late answer from a daemon that has since restarted,
 * and it is ignored even when nothing is shown yet. Within the live source, a newer revision wins
 * and an older one is ignored, since answers can land out of order. A list from the live source
 * always replaces one from a retired source, although its revision, counted from zero again after
 * the restart, is lower.
 */
export function acceptHeldList(current: CallHoldList | null, next: CallHoldList, liveSource: string | undefined): CallHoldList | null {
  if (liveSource !== undefined && next.summary.source !== liveSource) return current;
  if (current && current.summary.source === next.summary.source && current.summary.revision > next.summary.revision) return current;
  return next;
}
