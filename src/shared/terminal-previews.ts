import { HERDR_DESKTOP_FLAG_ID } from "./feature-flag-registry.ts";
import type { FeatureFlagId } from "./feature-flags.ts";
import type { TerminalBackendId } from "./terminal.ts";

// Previewed terminal backends and the flag that admits each. Absent from every chooser and
// Setup row, and refused by every pane action, while the flag is off.
export const TERMINAL_PREVIEW_FLAGS: Partial<Record<TerminalBackendId, FeatureFlagId>> = {
  "herdr-app": HERDR_DESKTOP_FLAG_ID,
};

export function terminalPreviewHidden(
  id: TerminalBackendId,
  flagOn: (flag: FeatureFlagId) => boolean,
): boolean {
  const flag = TERMINAL_PREVIEW_FLAGS[id];
  return flag !== undefined && !flagOn(flag);
}

/**
 * One string that changes whenever any terminal preview is switched: what the dashboard's
 * read of the daemon's terminal rows refetches on.
 */
export function terminalPreviewsKey(flagOn: (flag: FeatureFlagId) => boolean): string {
  return Object.entries(TERMINAL_PREVIEW_FLAGS)
    .map(([id, flag]) => `${id}:${flag && flagOn(flag) ? "on" : "off"}`)
    .join(",");
}
