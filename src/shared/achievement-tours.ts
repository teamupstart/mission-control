// The browser-to-daemon tour signal behind the achievements tour window.
//
// Whether a guided tour is running is known only to the dashboard that runs it, so each tour run
// tells the daemon it started, keeps telling it while it runs, and says how it ended. The daemon
// holds the window open while any run is active (`src/server/achievements/tour-window.ts`).
// Browser-safe: no `node:` imports.

import { z } from "zod";

/** How a tour run reports itself: opened (or still open), finished on its last step, or exited. */
export const ACHIEVEMENT_TOUR_STATES = ["started", "finished", "exited"] as const;
export type AchievementTourState = (typeof ACHIEVEMENT_TOUR_STATES)[number];

/** How often a dashboard re-sends `started` while its tour runs. */
export const ACHIEVEMENT_TOUR_HEARTBEAT_MS = 2 * 60_000;

/** A run the daemon has heard nothing from for this long has ended on its own. */
export const ACHIEVEMENT_TOUR_EXPIRY_MS = 10 * 60_000;

/**
 * `POST /api/achievements/tour`. `runId` is a random id the dashboard makes each time a tour
 * opens, so two dashboards running tours, even the same tour, are told apart. Neither id is
 * shown anywhere or stored: they only key the daemon's in-memory set of runs.
 */
export const AchievementTourSignalSchema = z
  .object({
    tourId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    runId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    state: z.enum(ACHIEVEMENT_TOUR_STATES),
  })
  .strict();
export type AchievementTourSignal = z.infer<typeof AchievementTourSignalSchema>;
