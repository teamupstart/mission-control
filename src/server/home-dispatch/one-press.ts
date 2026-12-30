import { HEADLESS_MODE_FLAG_ID, ONE_PRESS_SHORTCUTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";

/**
 * Whether the mod gets one combination per screen and calls its right pane Sessions: the
 * `one-press-shortcuts` preview, which is nothing without Headless mode. The registration answer and
 * every inbox both say it, so they cannot disagree.
 */
export function onePressShortcutsEnabled(): boolean {
  return featureEnabled(HEADLESS_MODE_FLAG_ID) && featureEnabled(ONE_PRESS_SHORTCUTS_FLAG_ID);
}
