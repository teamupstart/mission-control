// This dashboard's side of the achievements tour window: it tells the daemon when one of its
// guided tours opens, keeps telling it while the tour runs, and says how the tour ended.
//
// Each opening gets a fresh random run id, so two dashboards (even running the same tour) are
// told apart. While a tour runs, `started` is sent again every `ACHIEVEMENT_TOUR_HEARTBEAT_MS`
// and after every reconnect of the event stream, so a daemon restart mid-tour reopens the window
// within one interval. Nothing is sent while the `achievements` flag is off. The request is a
// plain `fetch`, never `actionFetch`: achievements send no telemetry.

import {
  ACHIEVEMENT_TOUR_HEARTBEAT_MS,
  type AchievementTourSignal,
  type AchievementTourState,
} from "@shared/achievement-tours.ts";

interface ActiveRun {
  tourId: string;
  runId: string;
}

let enabled = false;
let active: ActiveRun | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;

function newRunId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function send(run: ActiveRun, state: AchievementTourState): void {
  if (!enabled) return;
  const body: AchievementTourSignal = { tourId: run.tourId, runId: run.runId, state };
  void fetch("/api/achievements/tour", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    // A tour closed as the page unloads still reaches the daemon.
    keepalive: true,
  }).catch(() => {
    // Offline or restarting: the heartbeat and the reconnect re-send cover a lost `started`,
    // and a lost `finished` or `exited` expires on the daemon's own clock.
  });
}

function stopHeartbeat(): void {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
}

let unloadHooked = false;

/** A page closed or reloaded mid-tour ends its run now, rather than on the daemon's expiry. */
function hookUnload(): void {
  if (unloadHooked || typeof window === "undefined") return;
  unloadHooked = true;
  window.addEventListener("pagehide", () => { if (active) tourClosed("exited"); });
}

/** A guided tour opened in this dashboard. */
export function tourOpened(tourId: string): void {
  hookUnload();
  if (active) tourClosed("exited");
  const run = { tourId, runId: newRunId() };
  active = run;
  send(run, "started");
  stopHeartbeat();
  heartbeat = setInterval(() => { if (active === run) send(run, "started"); }, ACHIEVEMENT_TOUR_HEARTBEAT_MS);
}

/**
 * This dashboard's tour ended: `finished` on its last step, `exited` any other way. With `tourId`,
 * only a run of that tour ends: a page that cleans up after another tour has already opened (voice
 * practice, left for a tour started from the palette) must not close the newer one.
 */
export function tourClosed(state: Exclude<AchievementTourState, "started">, tourId?: string): void {
  if (tourId !== undefined && active?.tourId !== tourId) return;
  const run = active;
  active = null;
  stopHeartbeat();
  if (run) send(run, state);
}

/**
 * Follow the `achievements` flag, and re-announce a running tour after the event stream
 * reconnects (`reconnected`) or the flag turns on mid-tour.
 */
export function syncTourSignal(flagOn: boolean, options: { reconnected?: boolean } = {}): void {
  const turnedOn = flagOn && !enabled;
  enabled = flagOn;
  if (active && (turnedOn || (flagOn && options.reconnected))) send(active, "started");
}
