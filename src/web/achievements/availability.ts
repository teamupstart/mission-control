import { useContext } from "react";

import { achievementsShown } from "@shared/achievements.ts";
import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import type { TopbarItemContext } from "@shared/topbar-items-settings.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { useUiConfig } from "../lib/uiConfig.ts";

/**
 * What a gated title-bar item reads in the dashboard: the resolved flags and the UI config. The
 * server owner builds the same context from its own flag store, so `topbarItemAvailable` answers
 * the panel and `mission_settings` alike.
 */
export function useTopbarItemContext(): TopbarItemContext {
  const flags = useContext(FeatureFlagsContext);
  const { achievementsEnabled } = useUiConfig();
  return { flagOn: (id) => resolveFeatureFlag(id, flags), achievementsEnabled };
}

/** `achievementsShown` (`@shared/achievements.ts`) for the dashboard's flag and UI config. */
export function useAchievementsShown(): boolean {
  const { flagOn, achievementsEnabled } = useTopbarItemContext();
  return achievementsShown(flagOn(ACHIEVEMENTS_FLAG_ID), achievementsEnabled);
}
