// The dashboard's achievements state: the daemon's achievements view, kept current by the
// `achievements` event and re-read on every connect, because the view rides no reconnect snapshot.
//
// The event stream is the one writer (`useEventStream.ts`); surfaces read it through
// `useAchievements`. While the `achievements` flag is off the store holds nothing and asks the
// daemon nothing. It sends no telemetry: the read is a plain `fetch`, never `actionFetch`.

import { useSyncExternalStore } from "react";
import type { AchievementBatchView, AchievementsView } from "@shared/achievements.ts";

export interface AchievementsState {
  /** The daemon's view, or null while the flag is off or before the first read. */
  view: AchievementsView | null;
  /** The batch the most recent event unlocked, or null. Celebrations read the view's batches. */
  latestBatch: AchievementBatchView | null;
}

const EMPTY: AchievementsState = { view: null, latestBatch: null };

let state: AchievementsState = EMPTY;
let enabled = false;
/** Bumped by every write, so a read that started before a newer event never overwrites it. */
let revision = 0;
let inFlight: AbortController | null = null;
const listeners = new Set<() => void>();

function publish(next: AchievementsState): void {
  state = next;
  revision += 1;
  for (const listener of listeners) listener();
}

/** Apply an `achievements` event. Ignored while the flag is off. */
export function receiveAchievementsEvent(view: AchievementsView, batch: AchievementBatchView | null): void {
  if (!enabled) return;
  publish({ view, latestBatch: batch ?? state.latestBatch });
}

/**
 * Follow the flag: on, read the view (again on every connect); off, forget it. Called with the
 * flag's value from the snapshot and from every `feature_flags` event.
 */
export function syncAchievements(flagOn: boolean, options: { reload?: boolean } = {}): void {
  const turnedOn = flagOn && !enabled;
  enabled = flagOn;
  if (!flagOn) {
    inFlight?.abort();
    inFlight = null;
    if (state !== EMPTY) publish(EMPTY);
    return;
  }
  if (turnedOn || options.reload) void loadAchievements();
}

const LOAD_TIMEOUT_MS = 15_000;

/** Read `GET /api/achievements` into the store, unless an event moved it meanwhile. */
export async function loadAchievements(options: { timeoutMs?: number } = {}): Promise<void> {
  inFlight?.abort();
  const controller = new AbortController();
  inFlight = controller;
  const startedAt = revision;
  try {
    // A read that stalls gives up, so the store never waits on it past the next connect.
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? LOAD_TIMEOUT_MS)]);
    const response = await fetch("/api/achievements", { signal });
    if (!response.ok) return;
    const view = (await response.json()) as AchievementsView;
    if (inFlight !== controller || !enabled || revision !== startedAt) return;
    publish({ view, latestBatch: state.latestBatch });
  } catch {
    // Aborted or disconnected: the next connect reads again.
  } finally {
    if (inFlight === controller) inFlight = null;
  }
}

export function getAchievementsState(): AchievementsState {
  return state;
}

export function subscribeAchievements(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The current achievements state; re-renders on every change. */
export function useAchievements(): AchievementsState {
  return useSyncExternalStore(subscribeAchievements, getAchievementsState, getAchievementsState);
}
