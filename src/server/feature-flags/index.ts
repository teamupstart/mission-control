import type { Context, MiddlewareHandler } from "hono";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { FEATURE_FLAGS } from "@shared/feature-flag-registry.ts";
import {
  applyFeatureFlagIntent as applyIntent, FEATURE_FLAGS_DEFAULTS, FeatureFlagsConfigSchema,
  isFeatureFlagReleased, resolveFeatureFlags, sameFeatureFlagsConfig,
  type FeatureFlagDefinition, type FeatureFlagId, type FeatureFlagIntent,
  type FeatureFlagIntentResult, type FeatureFlagsConfig,
} from "@shared/feature-flags.ts";
import { VOICE_SURFACE_PLACEMENT_FLAG } from "@shared/voice.ts";
import { getAppConfig, openDb, setAppConfig } from "../db.ts";

const FLAG_DEFINITIONS_BY_ID = new Map<string, FeatureFlagDefinition>(
  (FEATURE_FLAGS as readonly FeatureFlagDefinition[]).map((flag) => [flag.id, flag]),
);

export function featureFlagGateOpen(id: string): boolean {
  const definition = FLAG_DEFINITIONS_BY_ID.get(id);
  if (!definition) return false;
  if (isFeatureFlagReleased(definition)) return true;
  return id === VOICE_SURFACE_PLACEMENT_FLAG && process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST === "1";
}

export function voiceSurfacePlacementGateOpen(): boolean {
  return featureFlagGateOpen(VOICE_SURFACE_PLACEMENT_FLAG);
}

function withPreReleaseConfigGate(config: FeatureFlagsConfig): FeatureFlagsConfig {
  let overrides: Record<string, boolean> | undefined;
  for (const id of Object.keys(config.overrides)) {
    const definition = FLAG_DEFINITIONS_BY_ID.get(id);
    if (definition && !featureFlagGateOpen(id)) {
      if (!overrides) overrides = { ...config.overrides };
      delete overrides[id];
    }
  }
  return overrides ? immutable({ enableAll: config.enableAll, overrides }) : config;
}

// A connection owns its cached config and listeners. Closing/reopening a database cannot
// inherit either, and isolated test workers never share an operator's settings.
const stores = new WeakMap<ReturnType<typeof openDb>, {
  config: FeatureFlagsConfig;
  resolved: Record<string, boolean>;
  listeners: Set<(config: FeatureFlagsConfig) => void>;
  pending: Array<{ config: FeatureFlagsConfig; listeners: Array<(config: FeatureFlagsConfig) => void> }>;
  publishing: boolean;
}>();
function immutable(config: FeatureFlagsConfig): FeatureFlagsConfig {
  Object.freeze(config.overrides);
  return Object.freeze(config);
}
function readConfig(): FeatureFlagsConfig {
  const parsed = FeatureFlagsConfigSchema.safeParse(getAppConfig(APP_CONFIG_ENTRIES.featureFlags) ?? {});
  return immutable(parsed.success ? parsed.data : { ...FEATURE_FLAGS_DEFAULTS });
}
function store() {
  const db = openDb();
  let state = stores.get(db);
  if (!state) {
    const config = readConfig();
    state = { config, resolved: resolveFeatureFlags(config), listeners: new Set(), pending: [], publishing: false };
    stores.set(db, state);
  }
  return state;
}
function publish(config: FeatureFlagsConfig): FeatureFlagsConfig {
  const state = store();
  const changed = !sameFeatureFlagsConfig(state.config, config);
  state.config = immutable(config);
  state.resolved = resolveFeatureFlags(state.config);
  // Capture both the committed value and membership. A listener may write again, including
  // during Registry's broadcast to windows. Finish delivering A everywhere before B;
  // recursive delivery would let a later window receive B followed by stale A.
  if (changed) state.pending.push({ config: state.config, listeners: [...state.listeners] });
  if (state.publishing) return state.config;
  state.publishing = true;
  try {
    for (let next = state.pending.shift(); next; next = state.pending.shift()) {
      const published = withPreReleaseConfigGate(next.config);
      for (const listener of next.listeners) {
        try { listener(published); }
        catch (error) { console.warn("[feature-flags] change listener failed:", error); }
      }
    }
  } finally {
    state.publishing = false;
  }
  return state.config;
}
export function getFeatureFlagsConfig(): FeatureFlagsConfig { return withPreReleaseConfigGate(store().config); }
export function reloadFeatureFlags(): FeatureFlagsConfig { return withPreReleaseConfigGate(publish(readConfig())); }
export function featureEnabled(id: FeatureFlagId): boolean {
  if (!featureFlagGateOpen(id)) return false;
  const resolved = store().resolved;
  return Object.hasOwn(resolved, id) && resolved[id] === true;
}
export function onFeatureFlagsChanged(listener: (config: FeatureFlagsConfig) => void): () => void {
  const listeners = store().listeners;
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function applyFeatureFlagIntent(intent: FeatureFlagIntent): FeatureFlagIntentResult {
  if (intent.kind === "flag" && !featureFlagGateOpen(intent.id)) {
    return { ok: false, error: "unknown_flag" };
  }
  const result = applyIntent(store().config, intent);
  if (!result.ok) return result;
  // Enforce the stored bound too: a single new choice can grow a full overrides record.
  const config = FeatureFlagsConfigSchema.parse(result.config);
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, config);
  return { ok: true, config: withPreReleaseConfigGate(publish(config)) };
}
export function disabledFeatureResponse(c: Context, id: FeatureFlagId) {
  if (!featureEnabled(id)) return c.json({ error: "This feature is disabled.", feature: id }, 404);
}

export function requireFeature(id: FeatureFlagId): MiddlewareHandler {
  return async (c, next) => disabledFeatureResponse(c, id) ?? next();
}
