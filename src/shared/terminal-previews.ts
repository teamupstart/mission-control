import { HEADLESS_MODE_FLAG_ID } from "./feature-flag-registry.ts";
import type { FeatureFlagId } from "./feature-flags.ts";
import type { TerminalBackendId } from "./terminal.ts";

/**
 * Terminal backends still in preview, each with the flag that lists it.
 *
 * A previewed backend is absent everywhere a person could meet it - the terminal chooser,
 * Setup's terminal rows and dispatch - until its flag is on. Those surfaces live in the daemon
 * and in the dashboard, so the one declaration of WHICH backends are gated, and by what, is
 * here where both can read it. Retiring a preview is deleting its line.
 */
export const TERMINAL_PREVIEW_FLAGS: Partial<Record<TerminalBackendId, FeatureFlagId>> = {
  "herdr-app": HEADLESS_MODE_FLAG_ID,
};

/** Whether `id` is a previewed terminal backend at all, whatever its flag says right now. */
export function isTerminalPreview(id: string): id is TerminalBackendId {
  return Object.hasOwn(TERMINAL_PREVIEW_FLAGS, id);
}

/** True when `id` is a previewed backend whose flag is off. */
export function terminalPreviewHidden(id: TerminalBackendId, flagOn: (flag: FeatureFlagId) => boolean): boolean {
  const flag = TERMINAL_PREVIEW_FLAGS[id];
  return flag !== undefined && !flagOn(flag);
}

/**
 * One string that changes whenever any terminal preview is switched: what a dashboard read of
 * the daemon's terminals re-fetches on, since the daemon's answer changes with it.
 */
export function terminalPreviewsKey(flagOn: (flag: FeatureFlagId) => boolean): string {
  return Object.entries(TERMINAL_PREVIEW_FLAGS)
    .map(([id, flag]) => `${id}:${flag && flagOn(flag) ? "on" : "off"}`)
    .join(",");
}
