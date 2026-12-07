// Achievements that count only from the day achievements are turned on, because no record of
// their history exists. Empty until they arrive; the sources index imports this list, so adding
// one never edits the index.

import type { AchievementSource } from "../tracker.ts";

export const LIVE_SOURCES: readonly AchievementSource[] = [];
