// The tour-in-progress window: while any dashboard runs a guided tour, no hands-on achievement
// unlocks (Tour guide excepted), and every dashboard holds its celebrations.
//
// Memory only, and daemon-wide. Each tour run is keyed by the random `runId` its dashboard made
// when it opened: `started` adds or refreshes a run, `finished` or `exited` removes that run and
// no other, and a run with no signal for `ACHIEVEMENT_TOUR_EXPIRY_MS` expires on its own. The
// window is open while at least one run is active, so one dashboard's tour ending never closes
// it under another's. A restart clears every run; each dashboard's periodic `started` registers
// its own again, so a stuck run cannot hold the window shut for long.
//
// Its transitions write nothing to the store, so listeners (the tracker) are told of every one
// and announce the view themselves. A repeated `started`, or a run joining or leaving while
// another keeps the window open, is no transition.

import { ACHIEVEMENT_TOUR_EXPIRY_MS, type AchievementTourSignal } from "@shared/achievement-tours.ts";

interface TourRun {
  tourId: string;
  timer: ReturnType<typeof setTimeout>;
}

const runs = new Map<string, TourRun>();
const listeners = new Set<(open: boolean) => void>();

/** Whether a guided tour is running in any dashboard. */
export function tourWindowOpen(): boolean {
  return runs.size > 0;
}

/** Hear every open and close of the window. */
export function onTourWindowChanged(listener: (open: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function announce(open: boolean): void {
  for (const listener of listeners) {
    try {
      listener(open);
    } catch (error) {
      console.warn("[achievements] a tour window listener failed:", error);
    }
  }
}

function remove(runId: string): void {
  const run = runs.get(runId);
  if (!run) return;
  clearTimeout(run.timer);
  runs.delete(runId);
  if (runs.size === 0) announce(false);
}

/**
 * Apply one tour signal. Returns whether the window opened or closed because of it.
 * `expiryMs` is a seam for tests; the daemon always uses `ACHIEVEMENT_TOUR_EXPIRY_MS`.
 */
export function applyTourSignal(
  signal: Pick<AchievementTourSignal, "tourId" | "runId" | "state">,
  expiryMs = ACHIEVEMENT_TOUR_EXPIRY_MS,
): { changed: boolean } {
  const wasOpen = runs.size > 0;
  if (signal.state === "started") {
    const existing = runs.get(signal.runId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => remove(signal.runId), expiryMs);
    (timer as { unref?: () => void }).unref?.();
    runs.set(signal.runId, { tourId: signal.tourId, timer });
    if (!wasOpen) announce(true);
    return { changed: !wasOpen };
  }
  remove(signal.runId);
  return { changed: wasOpen && runs.size === 0 };
}

/** Forget every run without announcing anything. Tests only. */
export function resetTourWindowForTests(): void {
  for (const run of runs.values()) clearTimeout(run.timer);
  runs.clear();
}
