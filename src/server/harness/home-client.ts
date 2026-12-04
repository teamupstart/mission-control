import { MODV2_LAUNCHER_FLAG_ID, PI_HEADLESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import type { HomeSessionHarness } from "@shared/home-dispatch.ts";

/**
 * What gates each agent's home client, the surface a hand-run session draws from `/dispatch/*`.
 * Both need Headless mode, which the route group requires before any handler runs.
 *
 * - `gate`: the preview flag that must also be on before the daemon records a registration, or
 *   null when Headless mode alone admits the client. A refused registration answers the
 *   flag-off 404 naming this flag, so the client draws nothing.
 * - `launcher`: the flag that offers the first menu and lets the client register `start_dispatch`.
 */
export interface HomeClientPolicy {
  gate: FeatureFlagId | null;
  launcher: FeatureFlagId;
}

export function homeClientPolicy(harness: HomeSessionHarness): HomeClientPolicy {
  switch (harness) {
    case "claude":
      return { gate: null, launcher: MODV2_LAUNCHER_FLAG_ID };
    case "pi":
      // One flag for every Pi surface, the launcher included: it graduates as one.
      return { gate: PI_HEADLESS_FLAG_ID, launcher: PI_HEADLESS_FLAG_ID };
  }
}
