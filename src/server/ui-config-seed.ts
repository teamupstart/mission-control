import type { UiConfig } from "@shared/protocol.ts";

// Store only one-time history. Materializing preference defaults here would block
// adoption of pre-rename browser preferences and change first-run onboarding.
export function freshUiConfigSeed(releasedCardIds: string[]) {
  return { whatsNewSeen: releasedCardIds } satisfies Partial<UiConfig>;
}

export function readUiConfigSeed(stored: unknown): Partial<UiConfig> | undefined {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return undefined;
  if (!("whatsNewSeen" in stored) || Object.keys(stored).length !== 1) return undefined;

  // Keep recoverable dismissals without treating damaged history as saved preferences.
  const history = stored.whatsNewSeen;
  return freshUiConfigSeed(Array.isArray(history) ? history.filter(id => typeof id === "string") : []);
}
