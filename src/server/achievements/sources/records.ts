// Discovery and craft achievements derivable from records the daemon already keeps. Empty until
// they arrive; the sources index imports this list, so adding one never edits the index.

import type { AchievementSource } from "../tracker.ts";

export const RECORD_SOURCES: readonly AchievementSource[] = [];
