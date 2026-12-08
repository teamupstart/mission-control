// Achievements earned during Away mode, for the "While you were away" card and the away card's
// summary of the window still open.
//
// A batch created while away is `digest` (see the tracker). Its lines are never kept anywhere but
// the store: every digest read rebuilds them from the batches still `digest`, and only the
// dashboard's receipt (`claimDigestBatches`) settles them. So a lost response, a failed build or a
// restart never hides them; the next read finds them again.

import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { achievementDigestLines, unlockDid, unlockName } from "@shared/achievement-celebrations.ts";
import type { Alert } from "@shared/alerts.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getUiConfig } from "../ui-config.ts";
import { getAwayConfig } from "../away/config.ts";
import type { DigestAchievements } from "../away/digest.ts";
import { digestBatches } from "./store.ts";

/** Whether achievements are shown at all: the preview flag is on and the off switch is on. */
export function achievementsShownNow(): boolean {
  return featureEnabled(ACHIEVEMENTS_FLAG_ID) && getUiConfig(false).achievementsEnabled;
}

/**
 * The digest's achievement lines, rebuilt from every batch still `digest`, with the ids of those
 * batches for the dashboard's receipt. Null when there are none, or while achievements are not
 * shown (the batches stay `digest` and appear once they are). Reading changes no status.
 */
export function readAchievementDigest(): DigestAchievements | null {
  if (!achievementsShownNow()) return null;
  const batches = digestBatches();
  if (batches.length === 0) return null;
  const { lines, rollup } = achievementDigestLines(batches);
  return { lines, rollup, batchIds: batches.map((batch) => batch.id) };
}

/**
 * One `achievement` alert per unlock in a batch still `digest`, for the Away watcher to fold into
 * the open window, so the away card's summary counts them. Rebuilt from the store each pass, so a
 * daemon restarted while away counts them again in its new window. Only batches made since this
 * Away window began (`awaySince`, which a restart keeps) count: one an earlier window's card never
 * rendered is still waiting, and the return digest still shows it, but it is not this window's
 * activity. Never delivered as a notification, and dropped from the return digest, which reads
 * the store instead.
 */
export function achievementAwayAlerts(): Alert[] {
  if (!achievementsShownNow()) return [];
  const since = getAwayConfig().awaySince ?? 0;
  return digestBatches().filter((batch) => batch.createdAt >= since).flatMap((batch) => batch.keys.map((key): Alert => ({
    id: `achievement:${key}`,
    kind: "achievement",
    title: `Achievement unlocked: ${unlockName(key)}`,
    body: unlockDid(key),
    sessionId: null,
    severity: "info",
  })));
}
