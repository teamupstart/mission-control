import { FeatureFlagsConfigSchema, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { envVar } from "../config.ts";

/**
 * The feature-flag choices a fresh state database starts with, from `MISSION_FEATURE_FLAGS_SEED`
 * (`{ "overrides": { "<id>": false } }`), or null when it is unset, empty or not a valid seed.
 * Read once, by the fresh-database branch of the schema upgrade, so it never changes an existing
 * install's choices. It stores choices exactly as the Feature flags panel would; resolution still
 * reads only the stored config. See `docs/configuration.md`.
 *
 * A seed may only switch flags off. Switching one on, or Enable all, is refused, so an environment
 * variable can never turn on a flag whose policy says only the operator may.
 */
export function freshFeatureFlagsSeed(raw: string | undefined = envVar("FEATURE_FLAGS_SEED")): FeatureFlagsConfig | null {
  if (!raw?.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    console.warn("[feature-flags] MISSION_FEATURE_FLAGS_SEED is not JSON; the fresh database starts with no choices.");
    return null;
  }
  const object = value !== null && typeof value === "object" && !Array.isArray(value);
  const parsed = object
    ? FeatureFlagsConfigSchema.safeParse({ enableAll: false, overrides: {}, ...(value as Record<string, unknown>) })
    : null;
  if (!parsed?.success) {
    console.warn("[feature-flags] MISSION_FEATURE_FLAGS_SEED is not a valid feature-flag config; the fresh database starts with no choices.");
    return null;
  }
  if (parsed.data.enableAll || Object.values(parsed.data.overrides).some((enabled) => enabled !== false)) {
    console.warn("[feature-flags] MISSION_FEATURE_FLAGS_SEED may only switch flags off; the fresh database starts with no choices.");
    return null;
  }
  return parsed.data;
}
