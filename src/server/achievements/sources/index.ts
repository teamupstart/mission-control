// Every registered achievement source. A source's id is persisted in `backfilled_sources`, so a
// source added in a later release backfills, on its own, the first time the flag is on after it
// ships. Sources are added to their own list, never here.

import type { AchievementSource } from "../tracker.ts";
import { LIVE_SOURCES } from "./live.ts";
import { OUTCOME_SOURCES } from "./outcomes.ts";
import { RECORD_SOURCES } from "./records.ts";

export const ACHIEVEMENT_SOURCES: readonly AchievementSource[] = [...OUTCOME_SOURCES, ...RECORD_SOURCES, ...LIVE_SOURCES];
