import type { DaemonHandle } from "./daemon.ts";
import { withDaemonDb } from "./daemon-db.ts";

/** Every table the achievements tracker keeps its state in. Records it counts from live elsewhere. */
const ACHIEVEMENT_STATE_TABLES = [
  "achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta", "achievement_pr_observations",
] as const;

async function setAchievementsFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "achievements", enabled }),
  });
  if (!response.ok) throw new Error(`the achievements flag write answered ${response.status}`);
}

/**
 * Start the tracker on `seed`'s history as an installation that predates achievements: the first
 * start an upgraded daemon makes, when it finds history and no achievement state.
 *
 * Achievements are on by default, so the fixture daemon's tracker already started on an empty
 * database and recorded every source as backfilled. This stops it (the flag switched off), clears
 * its state, seeds the history, and starts it again (the flag switched back on), so its next start
 * is a first one again and backfills what `seed` wrote.
 */
export async function startOnHistory(daemon: DaemonHandle, seed: () => void): Promise<void> {
  await setAchievementsFlag(daemon, false);
  withDaemonDb(daemon, (db) => {
    for (const table of ACHIEVEMENT_STATE_TABLES) db.exec(`DELETE FROM ${table}`);
  });
  seed();
  await setAchievementsFlag(daemon, true);
}
