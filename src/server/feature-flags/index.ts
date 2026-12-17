import type { Context, MiddlewareHandler } from "hono";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { FEATURE_FLAGS, FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  applyFeatureFlagIntent as applyIntent, FEATURE_FLAGS_DEFAULTS, FeatureFlagsConfigSchema,
  isFeatureFlagReleased, resolveFeatureFlags, sameFeatureFlagsConfig,
  type FeatureFlagDefinition, type FeatureFlagId, type FeatureFlagIntent,
  type FeatureFlagIntentResult, type FeatureFlagsConfig,
} from "@shared/feature-flags.ts";
import { VOICE_FLAG, VOICE_SURFACE_PLACEMENT_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { getAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";
import { readProofEpochFenceStrict } from "../voice/reply-durability.ts";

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
const MAX_DISABLED_REPLY_IDS = 512;

function voiceRepliesActive(resolved: Record<string, boolean>): boolean {
  return resolved[VOICE_FLAG] === true
    && resolved[VOICE_SPOKEN_REPLIES_FLAG] === true
    && resolved[VOICE_INBOX_REPLIES_FLAG] === true;
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(message);
}

/**
 * Persist durable rollback/disable fences in `app_config` inside the same SQLite transaction as a
 * feature-flag change so turning off `focused-inbox` or `voice-inbox-replies` can never leave
 * stale held proofs or pre-toggle unfiled Replies eligible after a restart.
 */
function recordVoiceReplyToggleFence(
  prevResolved: Record<string, boolean>,
  nextResolved: Record<string, boolean>,
): void {
  const repliesTurnedOff = voiceRepliesActive(prevResolved) && !voiceRepliesActive(nextResolved);
  const focusedTurnedOff = prevResolved[FOCUSED_INBOX_FLAG_ID] === true && nextResolved[FOCUSED_INBOX_FLAG_ID] !== true;
  if (!repliesTurnedOff && !focusedTurnedOff) return;

  const d = openDb();
  const current = getAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence) ?? {
    proofEpoch: 0,
    disabledRequestIds: [],
    disabledBeforeAt: null,
    completedHeld: [],
  };
  let dbHoldEpoch = 0;
  try {
    const state = d.prepare("SELECT proof_epoch FROM voice_call_hold_state WHERE id = 1").get() as { proof_epoch: number | null } | undefined;
    dbHoldEpoch = Number(state?.proof_epoch ?? 0);
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    dbHoldEpoch = 0;
  }
  const sidecarFence = readProofEpochFenceStrict();
  let sidecarEpoch = 0;
  if (sidecarFence.kind === "ok") {
    sidecarEpoch = sidecarFence.epoch;
  } else if (sidecarFence.kind === "error") {
    console.warn("[feature-flags] could not read voice reply rollback fence sidecar during flag toggle");
  }
  const nextEpoch = Math.max(current.proofEpoch, dbHoldEpoch, sidecarEpoch) + 1;
  let disabledRequestIds = [...current.disabledRequestIds];
  let disabledBeforeAt = current.disabledBeforeAt;
  if (repliesTurnedOff) {
    try {
      const rows = d.prepare(
        "SELECT request_id, COALESCE(confirmed_at, staged_at) AS ts FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome')",
      ).all() as Array<{ request_id: string; ts: number | null }>;
      if (rows.length > 0) {
        const merged = new Set(disabledRequestIds);
        let maxTs = disabledBeforeAt ?? 0;
        for (const row of rows) {
          merged.add(row.request_id);
          if (typeof row.ts === "number" && row.ts > maxTs) maxTs = row.ts;
        }
        const list = [...merged];
        if (list.length <= MAX_DISABLED_REPLY_IDS) {
          disabledRequestIds = list;
        } else {
          disabledRequestIds = list.slice(list.length - MAX_DISABLED_REPLY_IDS);
          disabledBeforeAt = maxTs > 0 ? maxTs : Date.now();
        }
      }
    } catch (error) {
      /* Table may not exist in minimal unit fixtures; surface unexpected SQL errors to roll back the toggle. */
      if (!isMissingTableError(error)) throw error;
    }
  }
  setAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence, {
    proofEpoch: nextEpoch,
    disabledRequestIds,
    disabledBeforeAt,
    completedHeld: current.completedHeld.filter(entry => entry.proofEpoch >= nextEpoch),
  });
}

export function getFeatureFlagsConfig(): FeatureFlagsConfig { return withPreReleaseConfigGate(store().config); }
export function reloadFeatureFlags(): FeatureFlagsConfig {
  const prevResolved = store().resolved;
  const next = readConfig();
  const nextResolved = resolveFeatureFlags(next);
  try {
    recordVoiceReplyToggleFence(prevResolved, nextResolved);
  } catch {
    /* Reload may run against a read-only connection; ReplyManager also handles live cleanup. */
  }
  return withPreReleaseConfigGate(publish(next));
}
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
  const prevConfig = store().config;
  const prevResolved = resolveFeatureFlags(prevConfig);
  const result = applyIntent(prevConfig, intent);
  if (!result.ok) return result;
  // Enforce the stored bound too: a single new choice can grow a full overrides record.
  const config = FeatureFlagsConfigSchema.parse(result.config);
  const nextResolved = resolveFeatureFlags(config);
  inTransaction(() => {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, config);
    recordVoiceReplyToggleFence(prevResolved, nextResolved);
  });
  return { ok: true, config: withPreReleaseConfigGate(publish(config)) };
}
export function disabledFeatureResponse(c: Context, id: FeatureFlagId) {
  if (!featureEnabled(id)) return c.json({ error: "This feature is disabled.", feature: id }, 404);
}

export function requireFeature(id: FeatureFlagId): MiddlewareHandler {
  return async (c, next) => disabledFeatureResponse(c, id) ?? next();
}
