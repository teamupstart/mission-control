import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionResult } from "./api.ts";
import { newRequestId } from "./request-id.ts";
import type { DashboardVoiceCard } from "./voice-card-clock.ts";

export interface VoiceCardOperationHandle {
  busy: boolean;
  feedback: string;
  run(
    perform: () => Promise<ActionResult>,
    success?: string,
    failure?: string,
    retryAfterMs?: number,
  ): Promise<void>;
  getLaunchId(targetKey: string): string;
}

interface CardOperationEntry {
  busy: boolean;
  busyScope: { state: DashboardVoiceCard["state"]; deadline: number | null } | null;
  actionFeedback: { state: DashboardVoiceCard["state"]; message: string } | null;
  lastAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  launchIds: Map<string, string>;
}

export interface VoiceCardOperationsStore {
  getOperation(card: Pick<DashboardVoiceCard, "id" | "state"> & { deadline?: number | null }): VoiceCardOperationHandle;
  evictMissing(activeIds: ReadonlySet<string> | ReadonlyMap<string, unknown>): void;
  revive(): void;
  dispose(): void;
}

/**
 * Pure lifted per-card operation store keyed by `card.id`.
 *
 * Preserves in-flight `busy`, `actionFeedback`, retry timers, and per-target `Relaunch`
 * `launchIds` across `<VoiceCardHost>` moves and compact-lane consolidation/restoration,
 * releasing entries ONLY when `card.id` is evicted from `voiceCards`.
 */
interface CachedCardCallbacks {
  state: DashboardVoiceCard["state"];
  deadline: number | null;
  getLaunchId: VoiceCardOperationHandle["getLaunchId"];
  run: VoiceCardOperationHandle["run"];
}

export function createVoiceCardOperationsStore(
  onChange: () => void,
  idFactory: () => string = newRequestId,
): VoiceCardOperationsStore {
  const entries = new Map<string, CardOperationEntry>();
  const callbacks = new Map<string, CachedCardCallbacks>();
  let disposed = false;

  const ensureEntry = (cardId: string): CardOperationEntry => {
    let entry = entries.get(cardId);
    if (!entry) {
      entry = {
        busy: false,
        busyScope: null,
        actionFeedback: null,
        lastAttempt: 0,
        retryTimer: undefined,
        launchIds: new Map<string, string>(),
      };
      entries.set(cardId, entry);
    }
    return entry;
  };

  const clearEntry = (entry: CardOperationEntry): void => {
    entry.lastAttempt++;
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
  };

  const buildRun = (
    cardId: string,
    cardState: DashboardVoiceCard["state"],
    cardDeadline: number | null,
  ): VoiceCardOperationHandle["run"] =>
    async (
      perform: () => Promise<ActionResult>,
      success = "",
      failure = "",
      retryAfterMs?: number,
    ): Promise<void> => {
      if (disposed) return;
      const entry = ensureEntry(cardId);
      const attempt = ++entry.lastAttempt;
      if (entry.retryTimer !== undefined) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = undefined;
      }
      entry.busy = true;
      entry.busyScope = { state: cardState, deadline: cardDeadline };
      entry.actionFeedback = null;
      onChange();
      if (retryAfterMs !== undefined) {
        entry.retryTimer = setTimeout(() => {
          if (disposed || entries.get(cardId) !== entry || entry.lastAttempt !== attempt) return;
          entry.retryTimer = undefined;
          entry.actionFeedback = { state: cardState, message: failure + "Still waiting for the daemon." };
          entry.busy = false;
          entry.busyScope = null;
          onChange();
        }, retryAfterMs);
      }
      try {
        const result = await perform();
        if (disposed || entries.get(cardId) !== entry || entry.lastAttempt !== attempt) return;
        const message = result.ok
          ? success
          : failure + (result.error ?? "The card changed before that action completed.");
        entry.actionFeedback = { state: cardState, message };
      } catch {
        if (!disposed && entries.get(cardId) === entry && entry.lastAttempt === attempt) {
          entry.actionFeedback = {
            state: cardState,
            message: failure + "Mission Control could not complete that action.",
          };
        }
      } finally {
        if (!disposed && entries.get(cardId) === entry && entry.lastAttempt === attempt) {
          if (entry.retryTimer !== undefined) {
            clearTimeout(entry.retryTimer);
            entry.retryTimer = undefined;
          }
          entry.busy = false;
          entry.busyScope = null;
          onChange();
        }
      }
    };

  const getCallbacks = (
    cardId: string,
    cardState: DashboardVoiceCard["state"],
    cardDeadline: number | null,
  ): CachedCardCallbacks => {
    const cached = callbacks.get(cardId);
    if (cached && cached.state === cardState && cached.deadline === cardDeadline) return cached;
    const getLaunchId = cached?.getLaunchId ?? ((targetKey: string): string => {
      const entry = ensureEntry(cardId);
      const existingId = entry.launchIds.get(targetKey);
      if (existingId) return existingId;
      const created = idFactory();
      entry.launchIds.set(targetKey, created);
      return created;
    });
    const next: CachedCardCallbacks = {
      state: cardState,
      deadline: cardDeadline,
      getLaunchId,
      run: buildRun(cardId, cardState, cardDeadline),
    };
    callbacks.set(cardId, next);
    return next;
  };

  return {
    getOperation(card) {
      const cardDeadline = card.deadline ?? null;
      const existing = entries.get(card.id);
      const busy = Boolean(
        existing?.busy
        && existing.busyScope?.state === card.state
        && existing.busyScope.deadline === cardDeadline,
      );
      const feedback = existing?.actionFeedback?.state === card.state
        ? existing.actionFeedback.message
        : "";
      const { getLaunchId, run } = getCallbacks(card.id, card.state, cardDeadline);
      return { busy, feedback, getLaunchId, run };
    },
    evictMissing(activeIds) {
      let changed = false;
      for (const cardId of callbacks.keys()) {
        if (!activeIds.has(cardId)) callbacks.delete(cardId);
      }
      for (const [cardId, entry] of entries) {
        if (!activeIds.has(cardId)) {
          clearEntry(entry);
          entries.delete(cardId);
          changed = true;
        }
      }
      if (changed && !disposed) onChange();
    },
    revive() {
      disposed = false;
    },
    dispose() {
      disposed = true;
      callbacks.clear();
      for (const entry of entries.values()) clearEntry(entry);
      entries.clear();
    },
  };
}

/**
 * React hook wrapping `createVoiceCardOperationsStore` above partitioned `<VoiceCardHost>` trees.
 */
export function useVoiceCardOperations(
  cards: ReadonlyMap<string, DashboardVoiceCard>,
): VoiceCardOperationsStore {
  const [, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const storeRef = useRef<VoiceCardOperationsStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createVoiceCardOperationsStore(bump);
  }
  useEffect(() => {
    storeRef.current?.evictMissing(cards);
  }, [cards]);
  useEffect(() => {
    storeRef.current?.revive();
    return () => {
      storeRef.current?.dispose();
    };
  }, []);
  return storeRef.current;
}
