import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AttentionSnooze, AttentionSnoozeRule } from "@shared/protocol.ts";
import type { ReviewSnoozeDelayId } from "@shared/review-snooze.ts";
import type { SnoozeCleanupRequest } from "@shared/worktree-automatic-cleanup.ts";
import { api, snoozeCleanup as postCleanupSnooze } from "./lib/api.ts";
import { readRetryDelay, shouldRetryRead } from "./lib/attention-dismissal-state.ts";

export interface AttentionSnoozesState {
  /**
   * The rows set aside for a time (a Stuck row, a workflow stop, worktree cleanup), item id to the
   * rule each hides and its return time. Feed it to `foldAttention` as `snoozes`.
   *
   * NULL while unknown: before the first read lands, and always while no flag that uses it is on. Unknown is not "nothing snoozed", for the reason `useAttentionDismissals`
   * gives: folding over an empty map would draw every snoozed row until the read caught up.
   */
  snoozes: ReadonlyMap<string, { rule: AttentionSnoozeRule; until: number }> | null;
  /** Snooze one Stuck row for the rule it shows. Resolves to null when stored, or to an error. */
  snooze: (itemId: string, rule: AttentionSnoozeRule, delay: ReviewSnoozeDelayId) => Promise<string | null>;
  /** **Show now**: clear the row's snooze so it is listed again. Null when done, or an error. */
  showNow: (itemId: string) => Promise<string | null>;
  /** Hide the worktree cleanup card or some cases for a period, or bring them back with null. */
  snoozeCleanup: (target: SnoozeCleanupRequest["target"], delay: SnoozeCleanupRequest["delay"]) => Promise<string | null>;
}

/**
 * The attention snoozes, read from the daemon and kept current while any flag that uses them is on.
 *
 * Re-read whenever `revision` moves (`attentionDismissalsRevision`: every reconnect and every
 * `attention_dismissals_changed`). That refetch is the browser's whole expiry mechanism: the
 * daemon's snooze sweep deletes an expired snooze and broadcasts the change, so a row comes back
 * within one sweep with no browser timer. The fold's own `now < until` check is only a guard.
 *
 * Reads are numbered as they start and only a newer one replaces the copy, and a failed read
 * keeps the last known copy and is retried with backoff, as the dismissals hook does.
 */
export function useAttentionSnoozes(revision: number, enabled: boolean): AttentionSnoozesState {
  const [read, setRead] = useState<{ number: number; snoozes: readonly AttentionSnooze[] } | null>(null);
  const readsStarted = useRef(0);
  const newestApplied = useRef(0);
  const failuresInARow = useRef(0);
  const retry = useRef<{ timer: ReturnType<typeof setTimeout>; after: number } | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const refresh = useCallback((): void => {
    if (!enabledRef.current) return;
    const number = ++readsStarted.current;
    void api.listAttentionSnoozes().then((body) => {
      if (!body) {
        if (!shouldRetryRead(number, newestApplied.current, retry.current !== null)) return;
        const timer = setTimeout(() => {
          retry.current = null;
          refresh();
        }, readRetryDelay(failuresInARow.current++));
        retry.current = { timer, after: number };
        return;
      }
      if (number < newestApplied.current) return;
      failuresInARow.current = 0;
      newestApplied.current = number;
      if (retry.current && number > retry.current.after) {
        clearTimeout(retry.current.timer);
        retry.current = null;
      }
      setRead({ number, snoozes: body.snoozes });
    });
  }, []);

  useEffect(() => {
    if (enabled) refresh();
  }, [revision, enabled, refresh]);
  useEffect(() => () => {
    if (retry.current) clearTimeout(retry.current.timer);
  }, []);

  const snooze = useCallback(async (itemId: string, rule: AttentionSnoozeRule, delay: ReviewSnoozeDelayId) => {
    const result = await api.snoozeAttentionItem({ itemId, rule, delay });
    // Not left to the change event alone, so a dropped stream still sees its own snooze.
    refresh();
    return result.ok ? null : `Could not snooze: ${result.error ?? "the daemon refused"}`;
  }, [refresh]);

  const showNow = useCallback(async (itemId: string) => {
    const result = await api.clearAttentionSnooze(itemId);
    refresh();
    return result.ok ? null : `Could not show it now: ${result.error ?? "the daemon refused"}`;
  }, [refresh]);

  const snoozeCleanup = useCallback<AttentionSnoozesState["snoozeCleanup"]>(async (target, delay) => {
    const result = await postCleanupSnooze({ target, delay });
    refresh();
    return result.ok ? null : `Could not ${delay ? "dismiss" : "show"} it: ${result.error || "the daemon refused"}`;
  }, [refresh]);

  const snoozes = useMemo(
    () => (enabled && read ? new Map(read.snoozes.map((s) => [s.itemId, { rule: s.rule, until: s.until }])) : null),
    [enabled, read],
  );
  // One object per change: worktree cleanup reads it from a context, above most of the app.
  return useMemo(() => ({ snoozes, snooze, showNow, snoozeCleanup }), [snoozes, snooze, showNow, snoozeCleanup]);
}
