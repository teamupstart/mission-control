import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import {
  VOICE_BACKEND_CHOICES,
  applyVoiceConfigPatch,
  VOICE_CONFIG_DEFAULTS,
  VOICE_PROVIDER_EDIT_TIMEOUT_MS,
  VoiceConfigSchema,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceProviderIntent,
} from "@shared/voice.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import { VOICE_WAKE_WORD_FLAG, wakeWordChangeProblem } from "@shared/voice-wake-word.ts";
import { getAppConfig, setAppConfig } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";

// The daemon's one owner of `app_config.voice`: a schema-checked blob, read with defaults applied
// so a key an older build never wrote needs no migration, and written through one function that
// tells the voice state about it. The voice state is the only listener today; it recomputes the
// mode, which reads `muted` and `autoMuteDuringCalls`.

const ENTRY = APP_CONFIG_ENTRIES.voice;
type Listener = (config: VoiceConfig) => void;
const listeners = new Set<Listener>();
const instance = randomUUID();
const ticketKey = randomBytes(32);
let issued = 0;
let receiptNonce = randomUUID();
let latestIntentAt = performance.now();
let applied = 0;
let lastOptOut = 0;
let reservation: {
  order: number; appliedAtReservation: number; writer: string; edit: number; otherWriterOrder: number; optOut: boolean;
  gesture: VoiceProviderIntent["gesture"]; otherGroupOrder: number; expiresAt: number;
} | undefined;
let lastWriter: string | undefined;
let writerBase = 0;

export function providerRevision(): string {
  return `${instance}:${applied}`;
}

export function providerIntentReceipt(): string {
  return `${instance}:${issued}:${receiptNonce}`;
}

function issueProviderOrder(): number {
  latestIntentAt = performance.now();
  receiptNonce = randomUUID();
  return ++issued;
}

function hasPendingReservation(): boolean {
  return reservation !== undefined && reservation.order > applied && performance.now() < reservation.expiresAt;
}

/** A gesture may retry only across an interval with no intervening selection. */
export function providerIntentWindow() {
  return { token: `${instance}:${issued}:${applied}`, receipt: providerIntentReceipt(),
    quietForMs: performance.now() - latestIntentAt, pendingSelection: hasPendingReservation() };
}

function canApply(writer: string, base: number): boolean {
  // A window can supersede its own unacknowledged PUT. Any intervening writer or restore
  // ends that sequence, including a write which picked the same provider again.
  return base === applied || (writer === lastWriter && base >= writerBase && base < applied);
}

function signTicket(payload: string): string {
  return createHmac("sha256", ticketKey).update(payload).digest("base64url");
}

/** Reserve the order of a dashboard selection before its config write can be delayed. */
export function reserveProviderWrite(intent: VoiceProviderIntent): string | null {
  const { writer, observedRevision: revision, optOut = false, edit = 0, unchangedSince, observedIntent, gesture } = intent;
  const remaining = intent.expiresAt === undefined ? VOICE_PROVIDER_EDIT_TIMEOUT_MS :
    Math.min(VOICE_PROVIDER_EDIT_TIMEOUT_MS, intent.expiresAt - Date.now());
  if (remaining <= 0) return null;
  const expiresAt = performance.now() + remaining;
  const base = Number(revision.slice(instance.length + 1));
  if (revision !== `${instance}:${base}` || !Number.isSafeInteger(base) || base < 0 || base > applied) return null;
  const previous = reservation?.gesture;
  const sameGroup = gesture && previous && gesture.group === previous.group;
  if (sameGroup && gesture.order <= previous.order) return null;
  // Browser order only compares gestures sharing one local counter. An intervening
  // selection from another browser or a direct config write still needs to be observed.
  const otherGroupOrder = sameGroup && reservation?.order === issued ? reservation.otherGroupOrder : issued;
  const followsGesture = sameGroup && otherGroupOrder <= base;
  const observedLatest = observedIntent === providerIntentReceipt();
  if (unchangedSince !== undefined && unchangedSince !== providerIntentWindow().token && !(optOut && observedLatest)) return null;
  if (reservation && hasPendingReservation() && !unchangedSince && !observedLatest && !followsGesture && (edit > 0 || reservation.edit > 0 || reservation.optOut)) {
    if (writer !== reservation.writer || edit <= reservation.edit || reservation.otherWriterOrder > applied) return null;
  }
  if (!canApply(writer, base) && !followsGesture) {
    // The click saw the pending selection at its old revision. That same
    // selection committing before the request arrives keeps their order intact.
    const sawCommit = observedLatest && reservation?.order === applied && applied === issued &&
      base === reservation.appliedAtReservation;
    if (!sawCommit && !(optOut && unchangedSince && observedLatest)) return null;
  }
  // A receipt establishes that this gesture followed the observed reservation,
  // even if that reservation's PUT has not updated the config yet.
  const observedOrder = observedLatest || followsGesture ? issued : base;
  const order = issueProviderOrder();
  const own = reservation?.writer === writer ? reservation : undefined;
  reservation = { order, appliedAtReservation: applied, writer, optOut, gesture, otherGroupOrder, expiresAt,
    edit: Math.max(own?.edit ?? 0, edit),
    otherWriterOrder: own?.otherWriterOrder ?? reservation?.order ?? 0 };
  const payload = `${order}:${writer}:${observedOrder}:${optOut ? "off" : "switch"}:${expiresAt}`;
  return `${payload}:${signTicket(payload)}`;
}

/** The current config, with schema defaults applied over whatever was stored. */
function storedConfig(): VoiceConfig {
  const parsed = VoiceConfigSchema.safeParse(getAppConfig(ENTRY) ?? {});
  if (parsed.success) return parsed.data;
  // A value this build cannot read reads as the defaults; the next write replaces it whole.
  console.warn("[voice] stored config does not parse; using defaults:", parsed.error.issues[0]?.message);
  return structuredClone(VOICE_CONFIG_DEFAULTS);
}

function effectiveConfig(config: VoiceConfig): VoiceConfig {
  const override = VOICE_BACKEND_CHOICES.find(choice => choice === process.env.MISSION_VOICE_BACKEND);
  return override ? { ...config, backend: override } : config;
}

export function getVoiceConfig(): VoiceConfig {
  return effectiveConfig(storedConfig());
}

function notify(config: VoiceConfig): void {
  for (const listener of Array.from(listeners)) {
    try { listener(config); }
    catch (error) { console.warn("[voice] config listener failed:", error); }
  }
}

/** Merge a patch over the current config, persist it, and tell the listeners. */
export function setVoiceConfig(patch: VoiceConfigPatch): VoiceConfig;
export function setVoiceConfig(patch: VoiceConfigPatch, ticket: string | undefined): VoiceConfig | null;
export function setVoiceConfig(patch: VoiceConfigPatch, ticket?: string): VoiceConfig | null {
  let order: number | undefined;
  let writer: string | undefined;
  if (ticket !== undefined) {
    const end = ticket.lastIndexOf(":");
    const payload = ticket.slice(0, end);
    if (end < 0 || signTicket(payload) !== ticket.slice(end + 1)) return null;
    const [number, author, observed, mode, expiresAt] = payload.split(":");
    if (!author || !(performance.now() < Number(expiresAt))) return null;
    order = Number(number);
    const observedOrder = Number(observed);
    if (patch.decisionProvider === undefined || (mode === "off" && patch.decisionProvider !== "off") || order <= applied) return null;
    // Tickets order explicit switches across windows. Remember an intervening Off
    // even if another opt-in has since changed the displayed provider.
    if (patch.decisionProvider !== "off" && observedOrder < lastOptOut && !canApply(author, observedOrder)) return null;
    writer = author;
  }
  const next = applyVoiceConfigPatch(storedConfig(), patch);
  setAppConfig(ENTRY, next);
  if (patch.decisionProvider !== undefined) {
    if (writer !== lastWriter) writerBase = applied;
    lastWriter = writer;
    applied = order ?? issueProviderOrder();
    if (patch.decisionProvider === "off") lastOptOut = applied;
  }
  const config = effectiveConfig(next);
  notify(config);
  return config;
}

/**
 * The wake word while its flag and its switch are both on, whatever the listening mode: the word a new
 * agent name must not sound like. Whether speech needs it is `VoiceStateStore.wakeWordGate()`.
 */
export function requiredWakeWord(): string | undefined {
  if (!featureEnabled(VOICE_WAKE_WORD_FLAG)) return undefined;
  const { wakeWord, wakeWordRequired } = getVoiceConfig();
  return wakeWordRequired ? wakeWord : undefined;
}

/**
 * Why `patch` cannot be saved beside the current settings and the agents voice knows, or null. A clash
 * that arrives another way, such as a restored backup, leaves the wake word working: it is matched
 * before any name.
 */
export function wakeWordConfigProblem(patch: VoiceConfigPatch, roster: readonly Pick<SpokenName, "name">[]): string | null {
  return featureEnabled(VOICE_WAKE_WORD_FLAG)
    ? wakeWordChangeProblem(getVoiceConfig(), patch, roster.map(({ name }) => name)) : null;
}

/** A settings restore rewrote the row: tell the listeners what it holds now. */
export function reloadVoiceConfig(): VoiceConfig {
  const config = getVoiceConfig();
  applied = issueProviderOrder();
  lastWriter = undefined;
  notify(config);
  return config;
}

export function onVoiceConfigChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
