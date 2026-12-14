import { HEADLESS_MODE_FLAG_ID, PI_HEADLESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { HOME_SESSION_HARNESSES, type HomeSessionHarness } from "@shared/home-dispatch.ts";

/**
 * What gates each agent's home client, the surface a hand-run session draws from `/dispatch/*`.
 * Both need Headless mode, which the route group requires before any handler runs.
 *
 * - `gate`: the preview flag that must also be on before the daemon records a registration, or
 *   null when Headless mode alone admits the client. A refused registration answers the
 *   flag-off 404 naming this flag, so the client draws nothing.
 * - `launcher`: the flag that offers the first menu and lets the client register `start_dispatch`.
 * - `shortcuts`: the flag that turns on the `ctrl+x` keyboard shortcuts (`keyboardShortcuts`).
 */
export interface HomeClientPolicy {
  gate: FeatureFlagId | null;
  launcher: FeatureFlagId;
  shortcuts: FeatureFlagId;
}

export function homeClientPolicy(harness: HomeSessionHarness): HomeClientPolicy {
  switch (harness) {
    case "claude":
      // Headless mode alone: the route group already requires it, so it admits the client too.
      return { gate: null, launcher: HEADLESS_MODE_FLAG_ID, shortcuts: HEADLESS_MODE_FLAG_ID };
    case "pi":
      // One flag for every Pi surface, the launcher and the shortcuts included: it graduates as one.
      return { gate: PI_HEADLESS_FLAG_ID, launcher: PI_HEADLESS_FLAG_ID, shortcuts: PI_HEADLESS_FLAG_ID };
  }
}

/**
 * The policy for a stored home session's harness, or Claude's for a caller that is not one (the
 * `cli`) or a row written before Pi registered. The inbox route reads the shortcuts flag through it.
 */
export function homeClientPolicyFor(harness: string | null | undefined): HomeClientPolicy {
  return homeClientPolicy(HOME_SESSION_HARNESSES.find((known) => known === harness) ?? "claude");
}
