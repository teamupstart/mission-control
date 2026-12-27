import type { Context, MiddlewareHandler } from "hono";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  applyFeatureFlagIntent as applyIntent, FEATURE_FLAGS_DEFAULTS, FeatureFlagsConfigSchema,
  resolveFeatureFlags, sameFeatureFlagsConfig,
  type FeatureFlagId, type FeatureFlagIntent,
  type FeatureFlagIntentResult, type FeatureFlagsConfig,
} from "@shared/feature-flags.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { getAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";
import { readProofEpochFenceStrict } from "../voice/reply-durability.ts";

// A connection owns its cached config and listeners. Closing/reopening a database cannot
// inherit either, and isolated test workers never share an operator's settings.
type BeforeDisable = () => void | (() => void);
const stores = new WeakMap<ReturnType<typeof openDb>, {
  config: FeatureFlagsConfig;
  resolved: Record<string, boolean>;
  listeners: Set<(config: FeatureFlagsConfig) => void>;
  pending: Array<{ config: FeatureFlagsConfig; listeners: Array<(config: FeatureFlagsConfig) => void> }>;
  publishing: boolean;
  beforeDisable: Map<FeatureFlagId, Set<BeforeDisable>>;
}>();
function immutable(config: FeatureFlagsConfig): FeatureFlagsConfig {
  Object.freeze(config.overrides);
  return Object.freeze(config);
}
function readConfig(): FeatureFlagsConfig {
  const parsed = FeatureFlagsConfigSchema.safeParse(getAppConfig(APP_CONFIG_ENTRIES.featureFlags) ?? {});
  if (!parsed.success) return immutable({ ...FEATURE_FLAGS_DEFAULTS });
  return immutable(parsed.data);
}
function store() {
  const db = openDb();
  let state = stores.get(db);
  if (!state) {
    const config = readConfig();
    state = { config, resolved: resolveFeatureFlags(config), listeners: new Set(), beforeDisable: new Map(), pending: [], publishing: false };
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
      for (const listener of next.listeners) {
        try { listener(next.config); }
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
  if (sidecarFence.kind === "error") {
    throw new Error("Could not read voice reply rollback fence sidecar during flag toggle");
  }
  const sidecarEpoch = sidecarFence.kind === "ok" ? sidecarFence.epoch : 0;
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

export function getFeatureFlagsConfig(): FeatureFlagsConfig { return store().config; }
export function reloadFeatureFlags(): FeatureFlagsConfig {
  const prevResolved = store().resolved;
  const next = readConfig();
  const nextResolved = resolveFeatureFlags(next);
  inTransaction(() => {
    recordVoiceReplyToggleFence(prevResolved, nextResolved);
  });
  return publish(next);
}
export function featureEnabled(id: FeatureFlagId): boolean {
  const resolved = store().resolved;
  return Object.hasOwn(resolved, id) && resolved[id] === true;
}
export function onFeatureFlagsChanged(listener: (config: FeatureFlagsConfig) => void): () => void {
  const listeners = store().listeners;
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** A failed durable removal request must abort the flag write. Post-commit
 * listeners are best effort and cannot provide that guarantee. */
export function beforeFeatureDisable(id: FeatureFlagId, record: BeforeDisable): () => void {
  const hooks = store().beforeDisable;
  const listeners = hooks.get(id) ?? new Set<BeforeDisable>();
  listeners.add(record);
  hooks.set(id, listeners);
  return () => { listeners.delete(record); };
}
export function applyFeatureFlagIntent(intent: FeatureFlagIntent): FeatureFlagIntentResult {
  const prevConfig = store().config;
  const prevResolved = resolveFeatureFlags(prevConfig);
  const result = applyIntent(prevConfig, intent);
  if (!result.ok) return result;
  // Enforce the stored bound too: a single new choice can grow a full overrides record.
  const config = FeatureFlagsConfigSchema.parse(result.config);
  const nextResolved = resolveFeatureFlags(config);
  const rollback: Array<() => void> = [];
  try {
    inTransaction(() => {
      setAppConfig(APP_CONFIG_ENTRIES.featureFlags, config);
      recordVoiceReplyToggleFence(prevResolved, nextResolved);
      for (const [id, listeners] of store().beforeDisable) {
        if (!prevResolved[id] || nextResolved[id]) continue;
        for (const record of listeners) {
          const undo = record();
          if (undo) rollback.push(undo);
        }
      }
    });
  } catch (error) {
    for (const undo of rollback.reverse()) {
      try { undo(); } catch (failure) { console.error("Could not undo feature disable:", failure); }
    }
    throw error;
  }
  return { ok: true, config: publish(config) };
}
export function disabledFeatureResponse(c: Context, id: FeatureFlagId) {
  if (!featureEnabled(id)) return c.json({ error: "This feature is disabled.", feature: id }, 404);
}

export function requireFeature(id: FeatureFlagId): MiddlewareHandler {
  return async (c, next) => disabledFeatureResponse(c, id) ?? next();
}
