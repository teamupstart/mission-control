import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useUiConfig } from "../lib/uiConfig.ts";

/**
 * Whether achievements are shown: the `achievements` preview flag is on and Settings >
 * Achievements has not turned them off. The ✦ glyph, its Display > Title bar row and the palette
 * row follow this. The page and the Settings category follow the flag alone: the page shows its
 * off state, and the category keeps the switch.
 */
export function achievementsShown(flagOn: boolean, enabled: boolean): boolean {
  return flagOn && enabled;
}

export function useAchievementsShown(): boolean {
  const flagOn = useFeatureFlag(ACHIEVEMENTS_FLAG_ID);
  const enabled = useUiConfig().achievementsEnabled;
  return achievementsShown(flagOn, enabled);
}
