import { INBOX_DIRECT_ANSWERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { OpenCardsSchema, VOICE_DASHBOARD_CONFIRM_MS, VOICE_CALIBRATING_HEADER, VOICE_CONFIRM_FOCUS_HEADER, VOICE_CARDS_EARLIEST_HEADER, VOICE_CARDS_OBSERVED_HEADER, VOICE_FOCUS_TIME_HEADER, VOICE_MONOTONIC_TIME_HEADER, VOICE_OBSERVATION_ID_HEADER, VOICE_REPORT_REVISION_HEADER } from "@shared/voice-answers.ts";
import type { VoiceQuestions } from "./questions.ts";
import { desktopVoiceVerifier } from "./desktop-verifier.ts";
import { verifySupervisorReport, VOICE_SUPERVISOR_PROOF_HEADER } from "./supervisor-auth.ts";
import { askAloudPossible, askSentence, focusLinePossible, SpeechInstanceSchema, VOICE_INSTANCE_HEADER } from "@shared/voice-speech.ts";
import { SPEAKER_OVERLAY_FLAGS } from "@shared/voice-announcements.ts";
import { spokenNameLabel } from "@shared/voice-names.ts";
import { matchWakeWord, nothingAfterWakeWord, VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";
import { VOICE_FOCUS_RESULTS } from "@shared/voice-commands.ts";
import { focusBackgroundLine, focusConfirmationLine } from "@shared/voice-focus-lines.ts";
import { z } from "zod";
import { isUnaddressedInboxCommand, TYPED_CAPTURE_PREFIX, VoiceListenerUtteranceSchema, VoiceUtteranceSchema, type VoiceCard, type VoiceUtterance } from "@shared/voice-routing.ts";
import { speechCaptureKey } from "./conversation-capture.ts";
import { joinPhrases, type KeptPhrase } from "./wake-phrases.ts";
import { VoiceRouter, type VoiceDeliverer, type WakeOutcome } from "./router.ts";
import { settingsLookup } from "@shared/voice-form-navigation.ts";
import { settingsForm, VoiceFormExchange } from "@shared/voice-form-targets.ts";
import { VoiceFormOwner } from "./form-owner.ts";
import { voiceFormConversations } from "./form-conversation.ts";
import { VoiceHeardLog } from "./heard-log.ts";
import { heardLogQueryRequested, HeardLogQuerySchema } from "@shared/voice-heard-log.ts";
import { turnComplete, defaultVoiceDecider, voiceModelRoutingAllowed, type VoiceDecider } from "./decide.ts";
import { decisionKeyAvailability, decisionKeyRevisions, removeDecisionKey, saveDecisionKey, savedDecisionKeys } from "./decision-key.ts";
import {
  VoiceEndpointSchema, VoiceDecisionKeyProviderSchema,
  VoiceDecisionKeyPutSchema,
  voiceDecisionKeyReport,
  type VoiceKeyAvailability,
  type VoiceKeyProvider,
} from "@shared/voice-decide.ts";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { endedOnShutdown, openEndedRequests } from "../http-shutdown.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { createMiddleware } from "hono/factory";
import {
  VOICE_CONVERSATION_FLAG, ConversationCancellationSchema, ConversationMutationSchema, ConversationFinishSchema, ConversationPlaybackSchema, ConversationInterruptionSchema,
  heardCaptureMode,
  VOICE_FLAG, VOICE_FORM_FILL_FLAG, VOICE_SURFACE_PLACEMENT_FLAG,
  VOICE_BACKENDS,
  VOICE_CAPTURE_LOCK_HEADER, VOICE_CAPTURE_PID_HEADER,
  VOICE_CAPTURE_END_HEADER,
  VOICE_CAPTURE_START_HEADER,
  VOICE_DICTATION_OPEN_HEADER,
  VOICE_CUT_OFF_HEADER,
  VOICE_DICTATION_SEQ_HEADER,
  VOICE_SPEECH_OPEN_HEADER,
  VOICE_DRAINING_REVISIONS_HEADER,
  VOICE_STOP_LISTENING_HEADER,
  VOICE_REVOKE_REASON_HEADER,
  VOICE_FOCUS_UNCONFIRMED_HEADER,
  VOICE_FORM_CAPTURE_HEADER,
  VOICE_FORM_CAPTURE_VERSION,
  VOICE_FORM_ONSET_HEADER,
  VOICE_HOLD_BLOCK_TEXT,
  VOICE_HOLD_KEPT_TEXT,
  VOICE_HOLD_NOT_SENT_STEM,
  VOICE_RESEND_INSTRUCTION,
  voiceResendInstruction,
  VOICE_SAY_IT_AGAIN,
  VOICE_SHELL_REPORT_LAPSE_MS,
  VOICE_HELD_REVISION_HEADER,
  VOICE_LISTENER_ID_HEADER,
  VOICE_RELEASE_REVISION_HEADER,
  VOICE_RELEASE_TIME_HEADER,
  VOICE_RECORDING_ID_HEADER,
  VOICE_SPEECH_START_HEADER,
  VoiceUiConfigPatchSchema,
  VoiceSurfacePlacementsPatchSchema,
  TRANSCRIPT_WORD_LIMIT,
  TranscriptSampleSchema,
  VoiceConfigPatchSchema,
  callRepliesConflict,
  VoiceFormActivitySchema,
  VoiceFormCoverageSchema,
  VoiceIndicatorSelectionSchema,
  VoiceListenerHelloSchema,
  VoiceMuteRequestSchema,
  VoiceProviderIntentSchema,
  VoiceRevisionSchema,
  VoiceShellHoldersSchema,
  VoiceShellReportSchema,
  type VoiceRevision,
  type VoicePlaybackWaitResponse,
} from "@shared/voice.ts";
import { getTask } from "../db.ts";
import { checkToken } from "../auth.ts";
import { disabledFeatureResponse, featureEnabled, getFeatureFlagsConfig, requireFeature } from "../feature-flags/index.ts";
import { settingsControls } from "@shared/settings-controls.ts";
import { parseBody } from "../http-body.ts";
import { VoicePracticeUtteranceSchema } from "@shared/voice-practice.ts";
import { randomUUID } from "node:crypto";
import { publicVoiceUi, setVoiceConfirmation, setVoiceIndicator, setVoicePlacements, storedVoiceUi, voiceIndicatorVersion } from "../ui-config.ts";
import { getVoiceConfig, providerIntentReceipt, providerIntentWindow, providerRevision, reserveProviderWrite, setVoiceConfig, wakeWordConfigProblem } from "./config.ts";
import { speechModelManager, voiceModelManager, type VoiceModelManager } from "./models.ts";
import { voiceStateStore as defaultVoiceStateStore, type VoiceStateStore } from "./state.ts";
import { correctHeardText, correctHeardTranscript } from "./custom-words.ts";

/**
 * A hello lists at most 64 devices of two bounded strings each, and a shell report at most 32
 * capabilities; both fit well inside this. Refused while streaming, after the flag's gate, so a
 * disabled route still answers 404 before any body is read.
 */
const VOICE_BODY_MAX_BYTES = 128 * 1024;

function writeExpired(value?: string): boolean {
  if (value === undefined) return false;
  const expiry = Number(value);
  return !Number.isSafeInteger(expiry) || expiry <= Date.now();
}

function keyWriteConflict(c: Context, provider: VoiceKeyProvider) {
  if (writeExpired(c.req.header("x-voice-key-expires-at"))) {
    return { error: "expired_key_write", reason: "The key change expired. Check its current source and try again." };
  }
  const observed = c.req.header("x-voice-key-revision");
  if (observed !== undefined && observed !== decisionKeyRevisions()[provider]) {
    return { error: "stale_key", reason: "The key changed since this row was read. Check its current source and try again." };
  }
  return null;
}

const limitBody = bodyLimit({
  maxSize: VOICE_BODY_MAX_BYTES,
  onError: (c) => c.json({ error: "request_too_large", reason: "The request body is too large." }, 413),
});

/** Observe a part or display change independently of caption text and listening mode. */
async function waitForPlaybackChange(store: VoiceStateStore, revision: number, signal: AbortSignal): Promise<VoicePlaybackWaitResponse> {
  const state = store.state();
  const overlay = state.speech.overlay;
  // An opt-out can precede this request or release it after subscription.
  // An absent overlay carries no information about whether playback ended.
  if (!overlay) return { state, waitReason: "settings" };
  if (!overlay.current || overlay.playbackRevision !== revision) return { state, waitReason: "playback" };
  let resolve!: (value: VoicePlaybackWaitResponse) => void;
  const done = new Promise<VoicePlaybackWaitResponse>(finish => { resolve = finish; });
  const cancel = () => resolve({ state: store.state(), waitReason: "cancelled" });
  const unsubscribe = store.onChange(next => {
    const current = next.speech.overlay;
    if (next.speech.overlaySettingsRevision !== state.speech.overlaySettingsRevision) {
      resolve({ state: next, waitReason: "settings" });
    } else if (!current?.current || current.playbackRevision !== revision) {
      resolve({ state: next, waitReason: "playback" });
    }
  });
  const timeout = setTimeout(() => resolve({ state: store.state(), waitReason: "timeout" }),
    store.speech.playbackRemainingMs(overlay.current.jobId));
  const release = openEndedRequests.add(cancel);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    return await done;
  } finally {
    signal.removeEventListener("abort", cancel);
    release();
    clearTimeout(timeout);
    unsubscribe();
  }
}

/**
 * How long a refused post waits for the shell to confirm its key state. The shell sends each key edge as
 * it happens and a heartbeat every few seconds, so a report arrives well inside its lease; past that, the
 * report has lapsed and the key state is unknown.
 */
const KEY_STATE_WAIT_MS = VOICE_SHELL_REPORT_LAPSE_MS;

/** A refused hold whose key-up the shell never confirmed: its words are not kept, since some may follow it. */
const NOT_SENT_KEY_UP_UNCONFIRMED = `Not sent: Mission Control could not confirm when the talk key came up. ${VOICE_SAY_IT_AGAIN}`;

/** Resolve once `settled` holds after a store change, at `timeoutMs`, or when `signal` aborts. */
function waitForStore(store: VoiceStateStore, settled: () => boolean, timeoutMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = store.onChange(() => { if (settled()) finish(); });
    const timeout = setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted || settled()) finish();
  });
}

function waitForDirective(store: VoiceStateStore, revision: string, signal: AbortSignal, instance?: string, owner?: string): Promise<void> {
  const formStream = store.formCaptureDirective(owner)?.stream;
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = store.onChange((state) => {
      const next = store.directiveFor(instance, state);
      const form = store.formCaptureDirective(owner);
      if (next.revision !== revision || form?.stream !== formStream || form?.check ||
          (owner && store.pendingOnsetCheck(owner, next.localHold?.grant))) finish();
    });
    const timeout = setTimeout(finish, 25_000);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

/**
 * Voice's routes are gated by the preview. An existing speech hold can still drain with Voice off.
 *
 * Dashboard routes live under `/api/voice/`, behind the loopback gate every `/api/*` route has:
 * - `GET /api/voice/config` returns `{ config }`; `PUT` applies a patch and returns `{ config }`.
 * - `POST /api/voice/mute { muted }` mutes or unmutes and returns `{ state }`.
 * - `GET /api/voice/mute` reads the current state after an unconfirmed shortcut.
 * - `GET /api/voice/devices` returns `{ devices, listener }`: the input devices the live listener
 *   listed in its hello, which Voice settings offers beside the built-in microphone and the
 *   system default, and whether a listener is live at all.
 * - `GET /api/voice/model` returns the backend, manifest and verified directory for a local
 *   development launch. An optional backend query selects a previously installed alternate.
 * - `POST /api/voice/model/download` starts downloading the speech model (contract H) and answers
 *   202 with `{ model }`, or 409 with the reason when there is no model to download. A download
 *   already running, or a model already verified, is not started again.
 * - `DELETE /api/voice/model/download` cancels a running download, removes what it wrote, and
 *   returns `{ model }` as the disk now reads.
 * - `GET /api/voice/decision-key` (contract E) returns `VoiceDecisionKeyReport`: the decision
 *   provider in use and where each provider's key comes from. Never a key.
 * - `PUT /api/voice/decision-key { provider, key }` saves one provider's key and `DELETE
 *   /api/voice/decision-key?provider=` removes it; each leaves the other provider's key alone and
 *   answers with the report. The key lives in `<state home>/voice/decision-key.json`, mode 0600,
 *   outside SQLite and settings backups.
 *
 * Token routes live under `/voice/` and check `x-harness-token`, as the hook ingest does: a
 * cooperating local process posts to them, and the token is what separates it from any other.
 * - `GET /voice/listener/directive` returns capture settings and holds a matching revision up to 25 seconds.
 * - `POST /voice/listener/hello` takes a listener's hello. One naming a protocol major this
 *   daemon does not speak is refused with 409, and the state's `listener` capability says why.
 * - `POST /voice/shell-report` takes the shell's capabilities, microphone permission, call and
 *   push-to-talk readings and hotkey error, and returns `{ state }`.
 */
export function registerVoiceRoutes(
  app: Hono,
  store: VoiceStateStore = defaultVoiceStateStore,
  models: VoiceModelManager = voiceModelManager,
  speechModels: VoiceModelManager = speechModelManager,
): void {
  const loadShellVerifier = desktopVoiceVerifier();
  const gate = requireFeature(VOICE_FLAG);
  const authed = (header: string | undefined): boolean => checkToken(header);
  const allowDrain = (supervisorReport = false): MiddlewareHandler => async (c, next) => {
    if (featureEnabled(VOICE_FLAG)) return next();
    if (authed(c.req.header("x-harness-token")) && (supervisorReport || store.disabledSpeech()?.held)) return next();
    return disabledFeatureResponse(c, VOICE_FLAG);
  };
  const drainGate = allowDrain();
  const directiveRefusal = (c: Context) => {
    const speak = store.speech.speak(c.req.header(VOICE_INSTANCE_HEADER));
    if (speak && "stop" in speak) return;
    const pause = store.formerOwnerPause(c.req.header(VOICE_LISTENER_ID_HEADER));
    if (pause) {
      c.header(VOICE_REVOKE_REASON_HEADER, "speaker");
      return c.json(pause);
    }
    if (speak) return;
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled) return disabled;
    if (!store.ownsCapture(c.req.header(VOICE_LISTENER_ID_HEADER))) {
      const held = store.speech.held;
      return c.json({ error: "not_listener_owner", ...(held && { capture: false, speak: null }) }, 409);
    }
  };

  let snapshotOrder = 0;
  const dashboardSnapshot = () => ({
    providerRevision: providerRevision(), intentReceipt: providerIntentReceipt(), snapshotOrder: ++snapshotOrder, serverTime: Date.now(),
  });

  const providerConflict = () => ({
    error: "A newer provider choice took effect.", config: getVoiceConfig(), providerRevision: providerRevision(),
  });
  app.put("/api/voice/conversation", gate, requireFeature(VOICE_CONVERSATION_FLAG), limitBody, async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, ConversationMutationSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    if (!featureEnabled(VOICE_FLAG) || !featureEnabled(VOICE_CONVERSATION_FLAG) || !store.conversation) {
      return c.json({ error: "Conversation is off." }, 404);
    }
    const error = store.conversation.change(parsed.data);
    return error ? c.json({ error }, 409) : c.json({ ok: true });
  });
  app.post("/api/voice/conversation/question/cancel", gate, requireFeature(VOICE_CONVERSATION_FLAG), limitBody, async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, ConversationCancellationSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const result = store.conversation?.cancelQuestion(parsed.data);
    return result === "cancelled" ? c.json({ ok: true }) : c.json({ ok: false, inactive: result === "inactive" }, 409);
  });
  app.get("/api/voice/config", gate, (c) => {
    c.header("Cache-Control", "no-store");
    if (c.req.method === "HEAD") {
      c.header("X-Voice-Server-Time-Ms", String(Date.now()));
      c.header(VOICE_MONOTONIC_TIME_HEADER, String(performance.now()));
      return c.body(null);
    }
    return c.json({ config: getVoiceConfig(), ...(c.req.header("x-voice-provider-revision") === "read" && dashboardSnapshot()) });
  });
  app.post("/api/voice/config/provider-intent", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, VoiceProviderIntentSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    if (!featureEnabled(VOICE_FLAG)) return c.json({ error: "This feature is disabled.", feature: VOICE_FLAG }, 404);
    const ticket = reserveProviderWrite(parsed.data);
    return ticket ? c.json({ ticket, intentReceipt: providerIntentReceipt() }) : c.json({ ...providerConflict(), intentWindow: providerIntentWindow() }, 409);
  });
  app.get("/api/voice/tasks/:id/follow-up", gate, c => {
    const task = getTask(c.req.param("id"));
    if (!task) return c.json({ error: "The finished task could not be found." }, 404);
    return c.json({ repoRoot: task.repoRoot });
  });
  let lastPlacementWrite: { id: string; revision: number } | undefined;
  // Older callers omit the version. Capture theirs before even the body limiter can wait for bytes.
  const observePlacement = createMiddleware<{ Variables: { placementVersion: VoiceRevision } }>(async (c, next) => {
    c.set("placementVersion", voiceIndicatorVersion(storedVoiceUi()));
    await next();
  });
  const commitRevisionedPlacement = (
    c: Context<{ Variables: { placementVersion: VoiceRevision } }>,
    options: {
      expectedVersion?: VoiceRevision;
      writeId?: string;
      conflictMessage: string;
      apply: () => ReturnType<typeof storedVoiceUi>;
    },
  ) => {
    const current = storedVoiceUi();
    const version = voiceIndicatorVersion(current);
    const expected = options.expectedVersion ?? c.get("placementVersion");
    if (expected.source !== version.source || expected.revision !== version.revision) {
      const writeId = lastPlacementWrite?.revision === version.revision ? lastPlacementWrite.id : undefined;
      return c.json({ error: options.conflictMessage, ...publicVoiceUi(current), voiceIndicatorVersion: version, writeId }, 409);
    }
    const voice = options.apply();
    const saved = voiceIndicatorVersion(voice);
    lastPlacementWrite = options.writeId ? { id: options.writeId, revision: saved.revision } : undefined;
    return c.json({ ok: true, ...publicVoiceUi(voice), voiceIndicatorVersion: saved });
  };
  app.put("/api/voice/confirmation", gate, observePlacement, limitBody, async (c) => {
    const parsed = await parseBody(c, VoiceUiConfigPatchSchema.pick({ confirmation: true }).extend({
      expectedVersion: VoiceRevisionSchema.optional(),
      writeId: z.uuid().optional(),
    }));
    if (!parsed.ok) return parsed.res;
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled) return disabled;
    return commitRevisionedPlacement(c, {
      expectedVersion: parsed.data.expectedVersion,
      writeId: parsed.data.writeId,
      conflictMessage: "The voice selection changed before this placement was saved.",
      apply: () => setVoiceConfirmation(parsed.data.confirmation, parsed.data.writeId),
    });
  });
  app.put("/api/voice/placements", gate, requireFeature(VOICE_SURFACE_PLACEMENT_FLAG), observePlacement, limitBody, async (c) => {
    const parsed = await parseBody(c, z.object({
      placements: VoiceSurfacePlacementsPatchSchema,
      expectedVersion: VoiceRevisionSchema.optional(),
      writeId: z.uuid().optional(),
    }).strict());
    if (!parsed.ok) return parsed.res;
    const postDisabled = disabledFeatureResponse(c, VOICE_FLAG) ?? disabledFeatureResponse(c, VOICE_SURFACE_PLACEMENT_FLAG);
    if (postDisabled) return postDisabled;
    return commitRevisionedPlacement(c, {
      expectedVersion: parsed.data.expectedVersion,
      writeId: parsed.data.writeId,
      conflictMessage: "The voice selection changed before these placements were saved.",
      apply: () => setVoicePlacements(parsed.data.placements, parsed.data.writeId),
    });
  });
  app.put("/api/voice/indicators", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, VoiceIndicatorSelectionSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const voice = setVoiceIndicator(parsed.data.id, parsed.data.enabled);
    return voice === null
      ? c.json({ error: "The indicator selection is full." }, 409)
      : c.json({ ...publicVoiceUi(voice), voiceIndicatorVersion: voiceIndicatorVersion(voice) });
  });
  app.put("/api/voice/config", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, VoiceConfigPatchSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    if (!featureEnabled(VOICE_FLAG)) return c.json({ error: "This feature is disabled.", feature: VOICE_FLAG }, 404);
    if (parsed.data.conversationRouting) {
      const disabled = disabledFeatureResponse(c, VOICE_CONVERSATION_FLAG);
      if (disabled) return disabled;
      if (Object.keys(parsed.data).length !== 1) return c.json({ error: "Enable conversation routing separately." }, 400);
    }
    const replies = parsed.data.spokenReplies;
    // Playing during a call and keeping lines for after it exclude each other: say so rather than drop the hold.
    const conflict = callRepliesConflict(getVoiceConfig().spokenReplies, replies);
    if (conflict) return c.json({ error: "hold_needs_mute", reason: conflict }, 409);
    if (parsed.data.wakeWord !== undefined || parsed.data.wakeWordRequired !== undefined) {
      const disabled = disabledFeatureResponse(c, VOICE_WAKE_WORD_FLAG);
      if (disabled) return disabled;
    }
    const wakeWordProblem = wakeWordConfigProblem(parsed.data, store.state().roster);
    if (wakeWordProblem) return c.json({ error: wakeWordProblem }, 409);
    if (replies?.speakerOverlay !== undefined || replies?.liveCaptions !== undefined) {
      for (const id of SPEAKER_OVERLAY_FLAGS) {
        const disabled = disabledFeatureResponse(c, id);
        if (disabled) return disabled;
      }
    }
    if (writeExpired(c.req.header("x-voice-config-expires-at"))) {
      return c.json({ error: "The settings change expired.", config: getVoiceConfig() }, 409);
    }
    const expectedRetentionHeader = c.req.header("x-voice-expected-retention-days");
    if (replies?.replyRetentionDays !== undefined && expectedRetentionHeader !== undefined) {
      const expectedDays = Number(expectedRetentionHeader);
      const currentConfig = getVoiceConfig();
      const currentDays = currentConfig.spokenReplies.replyRetentionDays;
      if (!Number.isInteger(expectedDays) || (replies.replyRetentionDays < currentDays && currentDays !== expectedDays)) {
        return c.json({
          error: "Reply retention changed in another window. Confirm before shortening.",
          code: "retention_changed",
          config: currentConfig,
        }, 409);
      }
    }
    const ticket = c.req.header("x-voice-provider-ticket");
    const { hotkey, ...settings } = parsed.data;
    // Removing a shortcut needs no OS reservation. A replacement is committed only
    // when a fresh shell report confirms that exact chord.
    const patch = hotkey === null ? parsed.data : settings;
    const config = Object.keys(patch).length || ticket ? setVoiceConfig(patch, ticket) : getVoiceConfig();
    if (config && hotkey !== undefined) store.proposeHotkey(hotkey);
    return config ? c.json({ config, ...(ticket && { providerRevision: providerRevision() }) }) : c.json(providerConflict(), 409);
  });
  // The browser owns the reservation only while this request is open. Closing the
  // window, cancelling capture, or a lost client releases it without another PUT.
  app.post("/api/voice/hotkey-recording", gate, c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const recording = store.beginHotkeyRecording();
    if (!recording) return c.json({ error: "Another window is recording a shortcut." }, 409);
    c.header(VOICE_RECORDING_ID_HEADER, recording.id);
    return streamSSE(c, endedOnShutdown(async stream => {
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      stream.onAbort(finish);
      const timeout = setTimeout(finish, 60_000);
      const unsubscribe = store.onChange(state => { if (!state.recordingHotkey) finish(); });
      try {
        await stream.writeSSE({ data: "recording" });
        if (!stream.aborted && store.state().recordingHotkey) await done;
      } finally {
        unsubscribe();
        clearTimeout(timeout);
        recording.end();
      }
    }));
  });
  // A lost reply to a toggle is ambiguous. The desktop reads the authoritative
  // state through the same pinned endpoint without issuing a second toggle.
  app.get("/api/voice/mute", gate, async c => {
    c.header("Cache-Control", "no-store");
    const wait = z.coerce.number().int().positive().optional().safeParse(c.req.query("whileSpeaking"));
    if (!wait.success) return c.json({ error: "invalid_playback_revision" }, 400);
    if (wait.data === undefined) return c.json({ state: store.state() });
    return c.json(await waitForPlaybackChange(store, wait.data, c.req.raw.signal));
  });
  app.post("/api/voice/mute", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, VoiceMuteRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    if (getVoiceConfig().listeningMode === "push-to-talk" && store.conversation?.current &&
        ("toggle" in parsed.data || parsed.data.muted)) store.conversation.retire();
    if (getVoiceConfig().listeningMode === "push-to-talk" || ("toggle" in parsed.data && store.state().recordingHotkey)) return c.json({ state: store.state() });
    setVoiceConfig({ muted: "toggle" in parsed.data ? !getVoiceConfig().muted : parsed.data.muted });
    return c.json({ state: store.state() });
  });
  app.get("/api/voice/devices", gate, (c) => {
    const devices = store.listenerDevices();
    return c.json({ devices: devices ?? [], listener: devices !== null });
  });
  app.get("/api/voice/model", gate, async (c) => {
    const backend = z.enum(VOICE_BACKENDS).optional().safeParse(c.req.query("backend"));
    if (!backend.success) return c.json({ error: "Unknown voice backend" }, 400);
    c.header("Cache-Control", "no-store");
    if (backend.data && !store.backendSelected(backend.data)) return c.json({ error: "backend_not_selected" }, 409);
    const model = await models.listenerModel(backend.data, c.req.raw.signal);
    // An alternate install may have been hashing while the selected backend changed.
    if (model && !store.backendSelected(model.backend)) return c.json({ error: "backend_not_selected" }, 409);
    return model ? c.json(model) : c.json({ error: "Select the backend and verify its model in Voice Setup before launching." }, 409);
  });
  const download = (manager: VoiceModelManager) => (c: Context) => {
    const result = manager.download();
    if (!result.ok) return c.json({ error: "model_unavailable", reason: result.reason, model: result.model }, 409);
    return c.json({ model: result.model }, 202);
  };
  app.post("/api/voice/model/download", gate, download(models));
  app.delete("/api/voice/model/download", gate, async c => c.json({ model: await models.cancel() }));
  app.post("/api/voice/speech/model/download", gate, download(speechModels));
  app.delete("/api/voice/speech/model/download", gate, async c => c.json({ model: await speechModels.cancel() }));

  const keyReport = (availability: VoiceKeyAvailability, config = getVoiceConfig()) =>
    voiceDecisionKeyReport(config, availability, voiceModelRoutingAllowed());
  app.get("/api/voice/decision-key", gate, (c) => {
    c.header("Cache-Control", "no-store");
    const saved = savedDecisionKeys();
    const config = getVoiceConfig();
    const report = keyReport(decisionKeyAvailability(saved ?? {}, process.env), config);
    return c.json({
      ...report,
      ...(saved === null && { savedKeysUnavailable: true }),
      ...(c.req.header("x-voice-provider-revision") === "read" && {
        selection: config.decisionProvider, keyRevisions: decisionKeyRevisions(), ...dashboardSnapshot(),
      }),
    });
  });
  app.put("/api/voice/decision-key", gate, limitBody, async (c) => {
    // Parsed here rather than through `parseBody`, whose 400 echoes the issues: a rejected key
    // must not come back in the answer.
    let body: unknown;
    // oxlint-disable-next-line repository/parse-request-body -- Credential input uses redacted errors and a dedicated malformed-JSON reply.
    try { body = await c.req.json(); }
    catch { return c.json({ error: "invalid_body", reason: "The body is not JSON." }, 400); }
    if (!featureEnabled(VOICE_FLAG)) return c.json({ error: "This feature is disabled.", feature: VOICE_FLAG }, 404);
    const parsed = VoiceDecisionKeyPutSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_key", reason: "Send { provider, key } with a key of 8 to 512 printable characters and no spaces." }, 400);
    }
    const conflict = keyWriteConflict(c, parsed.data.provider);
    if (conflict) return c.json(conflict, 409);
    let availability: VoiceKeyAvailability;
    try {
      availability = saveDecisionKey(parsed.data.provider, parsed.data.key);
    } catch (error) {
      console.warn("[voice] could not save the decision-model key:", error instanceof Error ? error.message : String(error));
      return c.json({ error: "save_failed", reason: "The key could not be saved." }, 500);
    }
    return c.json(keyReport(availability));
  });
  app.delete("/api/voice/decision-key", gate, (c) => {
    const provider = VoiceDecisionKeyProviderSchema.safeParse(c.req.query("provider"));
    if (!provider.success) return c.json({ error: "invalid_provider", reason: "Name the provider: openai or jev." }, 400);
    const conflict = keyWriteConflict(c, provider.data);
    if (conflict) return c.json(conflict, 409);
    let availability: VoiceKeyAvailability;
    try {
      availability = removeDecisionKey(provider.data);
    } catch (error) {
      console.warn("[voice] could not remove the decision-model key:", error instanceof Error ? error.message : String(error));
      return c.json({ error: "save_failed", reason: "The key could not be removed." }, 500);
    }
    return c.json(keyReport(availability));
  });

  app.post("/api/voice/speech/audition", gate, c => {
    // A call that mutes spoken lines mutes Mission Control's own voice as well.
    if (store.mutingForCall()) return c.json({ error: "call_active", reason: "A call is in progress and spoken replies are muted. Play a sample after it ends." }, 409);
    const state = store.state();
    if (!state.speech.voice) return c.json({ reason: state.speech.reason }, 409);
    const text = askSentence(state.roster.slice(0, 2).map(v => v.name)) ?? "Steve or Stephen?";
    const job = store.speech.open("audition", text, null);
    if (!job) return c.json({ error: "speech_busy", reason: "Speech is busy. Try again after playback ends." }, 409);
    if (job.state === "failed") return c.json({ error: "audition_failed", reason: "The voice sample could not be prepared for playback." }, 503);
    return c.json({ id: job.id });
  });
  app.post("/api/voice/speech/stop", gate, limitBody, async c => {
    const parsed = await parseBody(c, z.object({ id: z.string().uuid().optional() }).strict(), { strict: true });
    if (!parsed.ok) return parsed.res;
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled) return disabled;
    store.speech.stop(parsed.data.id);
    return c.json({ ok: true });
  });
  app.post("/voice/listener/supervised", allowDrain(true), limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, z.object({ instance: SpeechInstanceSchema, state: z.enum(["started", "exited"]) }));
    if (!parsed.ok) return disabledFeatureResponse(c, VOICE_FLAG) ?? c.json({ error: "invalid_supervisor_report" }, 400);
    const { instance, state } = parsed.data;
    const proof = c.req.header(VOICE_SUPERVISOR_PROOF_HEADER);
    const needsShellVerifier = instance.startsWith("shell_") && (state === "exited" || featureEnabled(VOICE_FLAG));
    const verifierReady = !needsShellVerifier || await loadShellVerifier();
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled && state !== "exited") return disabled;
    if (!verifierReady) return c.json({ error: "supervisor_verifier_unavailable" }, 503);
    if (disabled) {
      // A trusted exit can arrive before its start. Persist it even on a fresh, disabled daemon.
      if (!store.disabledSpeech()?.canRetireLaunch(instance) && !verifySupervisorReport(instance, state, proof, () => false)) return disabled;
      store.speech.setEnabled(false);
    }
    const result = store.speech.supervised(instance, state, proof);
    if (result === "unauthorized") return c.json({ error: "unauthorized_supervisor" }, 403);
    if (result === "already_exited") return c.json({ error: "launch_exited" }, 409);
    if (result === "hold_unavailable") return c.json({ error: "speech_hold_unavailable" }, 503);
    if (result === "unavailable") return c.json({ error: "supervisor_record_unavailable" }, 503);
    if (state === "exited" && store.retireCapture(instance) === false) return c.json({ error: "capture_grant_unavailable" }, 503);
    return c.json({ ok: true });
  });
  app.get("/voice/speech/jobs/:id/audio", gate, c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const id = c.req.param("id");
    const instance = c.req.header(VOICE_INSTANCE_HEADER);
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    if (store.playbackBlocked(id, instance, owner)) return c.notFound();
    // A multi-part job names the part its directive handed off; any other part is not served.
    const part = c.req.query("part");
    if (part !== undefined && !/^[1-9]\d{0,3}$/u.test(part)) return c.notFound();
    const wav = store.speech.audio(id, instance, part === undefined ? undefined : Number(part));
    if (!wav) return c.notFound();
    store.conversationEvent(owner, instance, id)?.fetched?.();
    if (c.req.query("timings") === "1" && store.state().speech.overlay?.captions && store.speech.requestTimings(c.req.param("id"))) {
      c.header("X-Mission-Caption-Timing", "1");
    }
    return c.body(wav, 200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
  });
  app.post("/voice/speech/jobs/:id/events", drainGate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, z.discriminatedUnion("type", [
      z.object({ type: z.literal("started"), playback: ConversationPlaybackSchema.optional(), part: z.int().min(1).optional() }),
      z.object({ type: z.literal("timings"), part: z.int().positive(), includeReference: z.boolean().optional(),
        words: z.array(z.object({ text: z.string().max(512), startMs: z.number().nonnegative() })).max(2048) }),
      z.object({ type: z.literal("ended"), finished: ConversationFinishSchema.optional(), interruption: ConversationInterruptionSchema.optional(), outcome: z.enum(["finished", "stopped", "failed"]), part: z.int().min(1).optional() }),
      // A multi-part job's part other than the last ended; the hold stays until `ended`.
      z.object({ type: z.literal("part-ended"), part: z.int().min(1), finished: ConversationFinishSchema.optional() }),
    ]));
    if (!parsed.ok) return parsed.res;
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled && (parsed.data.type !== "ended" || !store.disabledSpeech()?.held)) return disabled;
    const event = parsed.data;
    if (event.type === "timings") {
      const match = store.speech.playbackTimings(c.req.param("id"), c.req.header(VOICE_INSTANCE_HEADER), event.part, event.words);
      if (!match) return c.json({ ok: false }, 409);
      const { reference, ...ack } = match;
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, ...ack,
        ...(event.includeReference && reference && store.state().speech.overlay?.captions && { reference }) });
    }
    const instance = c.req.header(VOICE_INSTANCE_HEADER);
    const id = c.req.param("id");
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    const finished = event.type === "ended" && event.outcome === "finished" ? event.finished : undefined;
    const physical = store.conversationEvent(owner, instance, id, {
      started: event.type === "started" ? event.playback : undefined,
      interruption: event.type === "ended" && event.outcome === "stopped" ? event.interruption : undefined,
      finished,
      partFinish: event.type === "part-ended" ? event.finished : undefined,
    });
    if (event.type === "part-ended" && event.finished && !physical?.partEnded) return c.json({ ok: false }, 409);
    const result = store.speech.event(id, instance, event.type,
      event.type === "ended" ? event.outcome : undefined, store.playbackBlocked(id, instance, owner), finished?.part ?? event.part, physical);
    if (result === "hold_unavailable") return c.json({ error: "speech_hold_unavailable" }, 503);
    if (result === "stopping") return c.json({ ok: false, speak: { id: c.req.param("id"), stop: true } }, 409);
    if (result === "capture_active") return c.json({ ok: false, error: "capture_active" }, 409);
    const ok = result === "accepted";
    return c.json({ ok }, ok ? 200 : 409);
  });

  app.get("/voice/listener/directive", drainGate, async (c, next) => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    if (c.req.method === "HEAD") return c.body(null, 405, { Allow: "GET" });
    if (store.acknowledgeDirective(c.req.header(VOICE_LISTENER_ID_HEADER), c.req.query("revision")) === false) {
      return c.json({ error: "capture_grant_unavailable" }, 503);
    }
    const refusal = directiveRefusal(c);
    if (refusal) return refusal;
    // Before the long poll: a spoken reply waits for the dictation this reports.
    store.noteDictation(c.req.header(VOICE_LISTENER_ID_HEADER), c.req.header(VOICE_DICTATION_OPEN_HEADER),
      c.req.header(VOICE_DICTATION_SEQ_HEADER), c.req.header(VOICE_SPEECH_OPEN_HEADER));
    const instance = c.req.header(VOICE_INSTANCE_HEADER);
    const current = store.directiveFor(instance);
    const signal = c.req.raw.signal;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    const form = store.formCaptureDirective(owner);
    const knownFormStream = c.req.query("formStream");
    if (c.req.query("revision") === current.revision && !store.pendingOnsetCheck(owner, current.localHold?.grant) &&
        !form?.check && (knownFormStream === undefined || knownFormStream === (form?.stream ?? ""))) {
      await waitForDirective(store, current.revision, signal, instance, owner);
    }
    await next();
  }, drainGate, (c) => {
    const state = store.state();
    const refusal = directiveRefusal(c);
    if (refusal) return refusal;
    const next = store.directiveFor(c.req.header(VOICE_INSTANCE_HEADER), state);
    if (next.conversation?.overlap && !store.ownsCapture(c.req.header(VOICE_LISTENER_ID_HEADER))) {
      return c.json({ error: "not_listener_owner" }, 409);
    }
    const caption = state.speech.overlay?.current?.caption;
    if (caption && next.speak && !("stop" in next.speak) && next.speak.kind === "audio" &&
        caption.jobId === next.speak.id && caption.part === (next.speak.part ?? 1) && store.speech.requestTimings(caption.jobId)) {
      c.header("X-Mission-Caption-Timing", "1");
    }
    if (next.capture && state.mode === "push-to-talk") c.header(VOICE_HELD_REVISION_HEADER, next.revision);
    const draining = store.listenerDrainingRevisions();
    if (draining.length) c.header(VOICE_DRAINING_REVISIONS_HEADER, draining.join(","));
    // Muted or off is a request to stop listening: nothing it has not been told to keep posts any more.
    if (state.mode === "muted" || state.mode === "off") c.header(VOICE_STOP_LISTENING_HEADER, "1");
    const revokeReason = store.revokeReason(next, state);
    if (revokeReason) c.header(VOICE_REVOKE_REASON_HEADER, revokeReason);
    // The poll may have missed capture-off between key-up and the following press.
    // A release withdrawn before this poll still ends at its key-up, though its words will be refused.
    const release = store.releasedCapture(c.req.query("revision")) ?? store.withdrawnReleaseBoundary(c.req.query("revision")) ??
      store.releasedCapture();
    if (release) {
      c.header(VOICE_RELEASE_REVISION_HEADER, release.revision);
      c.header(VOICE_RELEASE_TIME_HEADER, String(release.at));
    }
    if (!c.req.raw.signal.aborted) {
      const served = store.directiveServed(c.req.header(VOICE_LISTENER_ID_HEADER), next, c.req.header(VOICE_CAPTURE_PID_HEADER));
      if (served === "unavailable") return c.json({ error: "capture_grant_unavailable", capture: false, speak: null }, 503);
      if (served === "exited") return c.json({ error: "listener_exited", capture: false, speak: null }, 409);
      if (served === false) return c.json({ error: "capture_process_unverified", capture: false, speak: null }, 409);
      store.refreshHoldBlock(state);
    }
    if (!c.req.raw.signal.aborted) {
      const check = store.pendingOnsetCheck(c.req.header(VOICE_LISTENER_ID_HEADER), next.localHold?.grant, true);
      if (check) {
        c.header("x-voice-onset-check", check.id);
        c.header("x-voice-onset-deadline-us", String(check.deadlineUs));
      }
    }
    const formCapture = c.req.raw.signal.aborted ? undefined : store.formCaptureDirective(c.req.header(VOICE_LISTENER_ID_HEADER), true);
    return c.json(formCapture ? { ...next, formCapture } : next);
  });
  // The capture owner's dictation opened or settled, between directive polls. See `noteDictation`.
  app.post("/voice/listener/dictation", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, z.object({ open: z.number().int().nonnegative().max(1000),
      seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).strict(), { strict: true });
    if (!parsed.ok) return parsed.res;
    store.noteDictation(c.req.header(VOICE_LISTENER_ID_HEADER), String(parsed.data.open),
      parsed.data.seq === undefined ? undefined : String(parsed.data.seq), c.req.header(VOICE_SPEECH_OPEN_HEADER));
    return c.json({ accepted: true });
  });
  app.post("/voice/listener/onset-check", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, z.object({ id: z.uuid(), reported: z.boolean() }).strict(), { strict: true });
    if (!parsed.ok) return parsed.res;
    return c.json({ accepted: store.acknowledgeOnsetCheck(c.req.header(VOICE_LISTENER_ID_HEADER), parsed.data.id, parsed.data.reported) });
  });
  app.post("/voice/listener/form-activity", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceFormActivitySchema);
    if (!parsed.ok) return parsed.res;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    const sample = parsed.data;
    if (!featureEnabled(VOICE_FLAG) || !store.ownsCapture(owner)) return c.json({ accepted: false });
    return c.json({ accepted: store.reportFormActivity(owner, c.req.query("revision"), sample.phase === "words"
      ? { ...sample, text: correctHeardText(sample.text, store) } : sample) });
  });
  app.post("/voice/listener/form-coverage", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceFormCoverageSchema);
    if (!parsed.ok) return parsed.res;
    return c.json({ accepted: featureEnabled(VOICE_FLAG) && store.acknowledgeFormCoverage(c.req.header(VOICE_LISTENER_ID_HEADER), parsed.data) });
  });
  // Classify a native correction with the same roster rules as final routing, without accepting a capture.
  app.post("/voice/listener/inbox-rewrite", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const text = VoiceUtteranceSchema.shape.text;
    const parsed = await parseBody(c, z.object({ original: text, corrected: text }).strict(), { strict: true });
    if (!parsed.ok) return parsed.res;
    if (!store.ownsCapture(c.req.header(VOICE_LISTENER_ID_HEADER))) return c.json({ accepted: false });
    const state = store.routingState();
    const { original, corrected } = parsed.data;
    return c.json({ accepted: isUnaddressedInboxCommand(original, state) === isUnaddressedInboxCommand(corrected, state) });
  });
  app.post("/voice/listener/transcript", gate, limitBody, async c => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, z.union([TranscriptSampleSchema, z.object({ phase: z.literal("closed") }).strict()]), { strict: true });
    if (!parsed.ok) return parsed.res;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    const revision = c.req.query("revision");
    const sample = parsed.data;
    if (sample.phase === "closed") return c.json({ accepted: store.closeDirectPreview(owner, revision) });
    if (sample.phase !== "words") return c.json({ accepted: store.reportTranscript(owner, revision, sample) });
    // The listener reports a long phrase by its last words alone, counted before custom words change them.
    const cut = sample.text.split(/\s+/u).length >= TRANSCRIPT_WORD_LIMIT;
    // The live transcript shows custom words as routing will write them.
    return c.json({ accepted: store.reportTranscript(owner, revision, { ...sample, text: correctHeardText(sample.text, store) }, { cut }) });
  });
  app.post("/voice/listener/hello", gate, limitBody, async (c) => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceListenerHelloSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const pid = z.coerce.number().int().positive().max(0x7fffffff).optional().safeParse(c.req.header(VOICE_CAPTURE_PID_HEADER));
    if (!pid.success) return c.json({ error: "invalid_capture_process" }, 400);
    const result = store.acceptHello(c.req.header(VOICE_LISTENER_ID_HEADER), parsed.data, c.req.header(VOICE_INSTANCE_HEADER), pid.data,
      c.req.header(VOICE_FORM_CAPTURE_HEADER) === VOICE_FORM_CAPTURE_VERSION);
    if (!result.ok) {
      return c.json({ error: result.error, reason: result.reason, protocol: result.protocol }, result.error === "invalid_listener_id" ? 400 : result.error === "launch_unavailable" ? 503 : 409);
    }
    if (result.captureOffset !== undefined) c.header(VOICE_CAPTURE_LOCK_HEADER, String(result.captureOffset));
    return c.json({ accepted: true, protocol: result.protocol });
  });
  // Who holds the microphone, apart from the shell report: it renews nothing the report renews.
  app.post("/voice/shell-holders", gate, limitBody, async (c) => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceShellHoldersSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    store.acceptShellHolders(parsed.data);
    return c.json({ accepted: true });
  });
  app.post("/voice/shell-report", gate, limitBody, async (c) => {
    if (!authed(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceShellReportSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    store.acceptShellReport(parsed.data);
    return c.json({ state: store.state() });
  });
}

const ListenerDropSchema = z.object({
  reason: z.enum(["playback-busy", "microphone-permission", "no-recognizer", "hold-limit", "speech-to-play",
    "directive-change", "desktop-cancel", "protocol-change", "decode-failed", "post-failed", "no-words", "queue-full",
    "input-stopped", "interrupted", "capture-limit", "no-speech"]),
  released: z.boolean(),
  holdMs: z.number().int().nonnegative().max(24 * 3_600_000),
  phrases: z.number().int().nonnegative().max(10_000),
}).strict();
type ListenerDropReason = z.infer<typeof ListenerDropSchema>["reason"];

// Both keep the message's words in Recently heard, so they point to the resend command.
const NOT_SENT_WHILE_SPEAKING = `Not sent: this was heard while a spoken reply played. ${VOICE_RESEND_INSTRUCTION}`;
// A declined push-to-talk message always keeps its words in Recently heard, so it points to resend.
const NOT_SENT_DECLINED: string = VOICE_HOLD_KEPT_TEXT.released;
const NOT_SENT_CUT_OFF = "Not sent: a spoken reply started before you finished.";
const NOT_SENT_FOCUS_UNCONFIRMED = `Not sent: Mission Control could not confirm which field to type this into. ${VOICE_RESEND_INSTRUCTION}`;

/** The Recently heard sentence for a hold the listener discarded. */
export function notSentDetail(reason: ListenerDropReason, captureSeconds?: number): string {
  switch (reason) {
    case "playback-busy": return "Not sent: a spoken reply was playing when you pressed the talk key. Say it again.";
    case "speech-to-play": return `${VOICE_HOLD_NOT_SENT_STEM.speaker} ${VOICE_SAY_IT_AGAIN}`;
    case "microphone-permission": return "Not sent: the microphone was not available. Say it again.";
    case "no-recognizer": return "Not sent: the speech model was still loading. Say it again.";
    case "hold-limit": case "capture-limit":
      return `Voice capture exceeded ${captureSeconds ?? 60} seconds. Repeat the message in shorter parts.`;
    case "decode-failed": return "Not sent: this hold could not be transcribed. Say it again.";
    // A lost acknowledgement looks the same as a lost upload, so this cannot claim non-delivery.
    case "post-failed": return "Delivery unconfirmed: the listener could not confirm Mission Control received this hold. Check the agent before saying it again.";
    case "no-words": return "Not sent: no words were recognized in this hold.";
    case "no-speech": return "Not sent: no speech was heard during this hold. Say it again.";
    case "queue-full": return "Not sent: too many holds were waiting to be transcribed. Say it again.";
    case "input-stopped": case "interrupted": return "Not sent: the microphone stopped during this hold. Say it again.";
    // The same words the daemon uses for a hold whose grant it withdrew: one event, one sentence.
    case "directive-change": case "desktop-cancel": case "protocol-change":
      return VOICE_HOLD_BLOCK_TEXT.grant.notSent;
  }
}

/**
 * The Recently heard sentence for a push-to-talk message the daemon refuses, given what withdrew its
 * hold's grant or revision (`withdrawnHoldCause`), if anything did. A hold withdrawn while the key was
 * down says what changed, a spoken reply or voice capture; one withdrawn after its release, or refused
 * with no recorded cause, says capture changed before delivery. Every one keeps its words, so it points
 * to the resend command.
 */
export function refusedHoldDetail(cause: { changed: string; whileHeld: boolean } | undefined): string {
  if (!cause?.whileHeld) return NOT_SENT_DECLINED;
  return cause.changed.split(",").includes("speaker") ? VOICE_HOLD_KEPT_TEXT.speaker : VOICE_HOLD_KEPT_TEXT.grant;
}

// The store is a singleton and a test registers these routes more than once: only the latest router reports.
let stopHoldNotices: (() => void) | undefined;

/** A revision for a log line: an opaque grant and press time, bounded and never a word. */
function logToken(revision: string | undefined): string {
  return revision && /^[\w:.-]{1,120}$/u.test(revision) ? revision : "none";
}

export function registerVoiceUtteranceRoutes(
  app: Hono,
  deliverer: VoiceDeliverer,
  publish: (card: VoiceCard) => void,
  decider: VoiceDecider = defaultVoiceDecider(),
  questions?: VoiceQuestions,
  /** Which tasks are voice practice agents, for the typed practice route. */
  practiceTask: (taskId: string) => boolean = () => false,
  voiceStateStore: VoiceStateStore = defaultVoiceStateStore,
): VoiceRouter {
  const gate = requireFeature(VOICE_FLAG);
  // The confirmation line spoken last, so the next voice focus says a different one.
  let lastFocusLine: number | null = null;
  const router = new VoiceRouter(() => voiceStateStore.routingState(), () => getVoiceConfig().cancelWindow, deliverer, publish, decider,
    () => voiceStateStore.hostNowUs(), questions, {
      resolving() { voiceStateStore.warmForAsk(); },
      unsure(card) {
        if (!featureEnabled(VOICE_FLAG) || !askAloudPossible(getVoiceConfig(), voiceStateStore.state())) return;
        const sentence = askSentence(card.candidates.map(c => c.title));
        if (sentence) voiceStateStore.speech.open("ask", sentence, card.id);
      },
      stop(cardId) { if (featureEnabled(VOICE_FLAG)) voiceStateStore.speech.stopCard(cardId); },
      focused(target, background) {
        if (!featureEnabled(VOICE_FLAG) || !focusLinePossible(getVoiceConfig(), voiceStateStore.state(), voiceStateStore.mutingForCall())) return;
        const name = spokenNameLabel(target);
        if (background) {
          voiceStateStore.speech.open("confirmation", focusBackgroundLine(name), null);
          return;
        }
        const { line, index } = focusConfirmationLine(name, lastFocusLine);
        lastFocusLine = index;
        voiceStateStore.speech.open("confirmation", line, null);
      },
    }, (open, ms) => voiceStateStore.setCancelWindowOpen(open, ms), deadlineUs => voiceStateStore.beginOnsetWindow(deadlineUs),
    open => voiceStateStore.setResolvingOpen(open));
  // The subscriber runs synchronously inside finishFormCapture. The fresh
  // dictation probe wins even if the DOM focus report has not arrived yet.
  let finalHasEditor = false;
  if (questions?.requestForm) {
    const enabled = () => featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_FORM_FILL_FLAG);
    const owner = router.formOwner = new VoiceFormOwner({
      enabled: () => enabled() && !["off", "unavailable", "muted"].includes(voiceStateStore.state().mode),
      directAnswers: () => featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID),
      current: () => router.openCards.current,
      lookups: new Map([[settingsForm.id, settingsLookup(() => settingsControls(getFeatureFlagsConfig()))]]),
      review: id => router.inboxReview(id),
      reserveReview: id => router.reserveReview(id),
      protected: (text, openingForm, wake) => router.formSpeechProtected(text, openingForm, wake),
      editorClaimed: () => finalHasEditor || router.formEditorClaimed(),
      async confirm(windowId) {
        const [field, focused] = await Promise.all([
          router.resolveDictation(),
          router.openCards.confirmFocus(windowId, questions.confirmFocus, AbortSignal.timeout(VOICE_DASHBOARD_CONFIRM_MS)),
        ]);
        return field === undefined && focused;
      },
      request: questions.requestForm,
      open: scope => voiceFormConversations.open(scope),
      nowUs: () => voiceStateStore.hostNowUs(),
      cover: (deadline, signal) => voiceStateStore.beginFormDeadlineCheck(deadline, signal),
      listener: () => voiceStateStore.formCaptureOwner(),
    });
    let unsubscribe: (() => void) | undefined;
    let updating = false;
    const sync = () => {
      if (updating) return;
      updating = true;
      try {
        owner.reconcile();
        if (enabled()) {
          // The bounded capture ledger retires its subscription on overflow.
          if (!voiceStateStore.formCaptureActive) unsubscribe = voiceStateStore.subscribeFormCapture(update => owner.receive(update));
        } else {
          unsubscribe?.();
          unsubscribe = undefined;
        }
      } finally { updating = false; }
    };
    const stop = voiceStateStore.onChange(sync);
    router.stopFormCapture = () => { stop(); owner.dispose(); unsubscribe?.(); };
    // A new listener publishes its hello. Avoid opening the flag store during
    // route construction unless a listener is already attached.
    if (voiceStateStore.formCaptureCapability() !== "unavailable") sync();
  }
  app.post("/api/voice/forms", gate, requireFeature(VOICE_FORM_FILL_FLAG), limitBody, async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, VoiceFormExchange);
    if (!parsed.ok) return parsed.res;
    const result = router.formOwner?.exchange(parsed.data);
    const input = parsed.data;
    if (result === true && input.kind === "claim" && input.review) {
      const review = router.inboxReview(input.review.id);
      if (!review || router.forms.isMatching(review.id)) return c.json({ error: "Review unavailable." }, 409);
      if (review.kind === "plan-decisions") {
        const submitId = router.forms.request(review.id, performance.now(), () => {}, input.reference);
        return c.json({ submitId });
      }
    }
    return result ? c.json(result) : c.json({ error: "Expired form request." }, 409);
  });
  // The text of what voice heard, kept on this machine while Settings > Voice keeps the log on.
  const heardLog = new VoiceHeardLog({
    enabled: () => getVoiceConfig().heardLog,
    roster: () => voiceStateStore.routingState().roster,
    mode: () => heardCaptureMode(voiceStateStore.routingState().mode),
  });
  router.heard.log = heardLog;
  // A dedicated hold the daemon authorized no capture for: the listener never heard it, so it cannot say so.
  stopHoldNotices?.();
  stopHoldNotices = voiceStateStore.onHoldNotSent(({ reason }) => router.notSent(VOICE_HOLD_BLOCK_TEXT[reason].notSent));
  app.post("/api/voice/form-submit/:id/refuse", gate, limitBody, async c => {
    const parsed = await parseBody(c, z.object({ missing: z.int().positive() }).strict());
    if (!parsed.ok) return parsed.res;
    const ok = router.forms.refuse(c.req.param("id"), parsed.data.missing);
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/inbox-actions/:id/claim", gate, c => {
    const ok = router.claimInbox(c.req.param("id"));
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/inbox-actions/:id/complete", gate, limitBody, async c => {
    const parsed = await parseBody(c, z.object({ invoked: z.boolean() }).strict());
    if (!parsed.ok) return parsed.res;
    const ok = router.completeInbox(c.req.param("id"), parsed.data.invoked);
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/focus-requests/:id/claim", gate, c => {
    const ok = router.claimFocus(c.req.param("id"));
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/focus-requests/:id/complete", gate, limitBody, async c => {
    const parsed = await parseBody(c, z.object({ result: z.enum(VOICE_FOCUS_RESULTS), reason: z.string().max(512).optional() }).strict());
    if (!parsed.ok) return parsed.res;
    const ok = router.completeFocus(c.req.param("id"), parsed.data.result, parsed.data.reason);
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.put("/api/voice/open-cards", gate, limitBody, async c => {
    if (c.req.query("dictation") === "1") {
      const parsed = await parseBody(c, z.object({ windowId: z.string(), sequence: z.number().int().positive(), target: z.string().uuid().optional() }), { strict: true });
      if (!parsed.ok) return parsed.res;
      const { windowId, sequence, target } = parsed.data;
      const ok = router.openCards.acknowledgeDictation(windowId, sequence, target);
      return c.json({ ok }, ok ? 200 : 409);
    }
    const parsed = await parseBody(c, OpenCardsSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const stamp = c.req.header(VOICE_FOCUS_TIME_HEADER);
    const focusAtUs = stamp === undefined ? undefined : Number(stamp);
    if (stamp !== undefined && (!/^\d+$/.test(stamp) || !Number.isSafeInteger(focusAtUs))) {
      return c.json({ error: "Invalid focus timestamp." }, 400);
    }
    const version = c.req.header(VOICE_REPORT_REVISION_HEADER);
    const revision = version === undefined ? undefined : Number(version);
    if (version !== undefined && (!/^\d+$/.test(version) || !Number.isSafeInteger(revision))) {
      return c.json({ error: "Invalid report revision." }, 400);
    }
    const observed = c.req.header(VOICE_CARDS_OBSERVED_HEADER);
    const observedAt = observed === undefined ? undefined : Number(observed);
    if (observed !== undefined && (!/^\d+$/.test(observed) || !Number.isSafeInteger(observedAt))) {
      return c.json({ error: "Invalid card observation time." }, 400);
    }
    const lower = c.req.header(VOICE_CARDS_EARLIEST_HEADER);
    const earliest = lower === undefined ? observedAt : Number(lower);
    if (lower !== undefined && (!/^\d+$/.test(lower) || !Number.isSafeInteger(earliest) || observedAt === undefined || earliest! > observedAt)) {
      return c.json({ error: "Invalid card observation interval." }, 400);
    }
    const bounds = observedAt !== undefined && earliest !== undefined ? { earliest, latest: observedAt } : undefined;
    const id = c.req.header(VOICE_OBSERVATION_ID_HEADER);
    const observationId = id === undefined ? undefined : Number(id);
    if (id !== undefined && (!/^\d+$/.test(id) || !Number.isSafeInteger(observationId))) return c.json({ error: "Invalid observation ID." }, 400);
    const calibrating = c.req.header(VOICE_CALIBRATING_HEADER) === "1";
    if (calibrating && observationId === undefined) return c.json({ error: "Calibration requires an observation ID." }, 400);
    const echo = c.req.header(VOICE_CONFIRM_FOCUS_HEADER);
    const confirmed = echo === undefined ? undefined : Number(echo);
    if (echo !== undefined && (!/^\d+$/.test(echo) || !Number.isSafeInteger(confirmed))) return c.json({ error: "Invalid focus confirmation." }, 400);
    const ok = router.openCards.report(parsed.data, { focusAtUs, revision, withdraw: c.req.query("withdraw") === "1",
      observation: bounds, observationId, calibrating, confirmed });
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/voice/listener/endpoint", gate, requireFeature(VOICE_CONVERSATION_FLAG), limitBody, async c => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, VoiceEndpointSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const { generation, onsetUs, lastVoiceUs, text } = parsed.data;
    const store = voiceStateStore;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    if (!store.ownsCapture(owner) || generation !== store.conversation?.current?.generation) {
      return c.json({ complete: false });
    }
    const check = store.checkConversationSpeech(owner, c.req.query("revision"), onsetUs, lastVoiceUs);
    if (!check) return c.json({ complete: false });
    const signal = AbortSignal.any([check.signal, c.req.raw.signal]);
    const complete = await turnComplete(text, signal, (check.deadlineUs - store.hostNowUs()) / 1000);
    return c.json({ complete: complete && !signal.aborted && generation === store.conversation?.epoch && store.hostNowUs() < check.deadlineUs });
  });
  app.post("/voice/listener/speech", gate, limitBody, async c => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const onset = z.number().int().nonnegative();
    const parsed = await parseBody(c, z.discriminatedUnion("phase", [
      z.object({ speechStartUs: onset, phase: z.enum(["start", "focus", "finish", "capture-limit"]) }).strict(),
      z.object({ speechStartUs: onset, phase: z.literal("preview"), text: VoiceUtteranceSchema.shape.text }).strict(),
    ]), { strict: true });
    if (!parsed.ok) return parsed.res;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    if (!voiceStateStore.ownsCapture(owner)) return c.json({ accepted: false });
    const revision = c.req.query("revision");
    const key = speechCaptureKey(owner, revision, parsed.data.speechStartUs);
    const { phase, speechStartUs } = parsed.data;
    const formOnset = c.req.header(VOICE_FORM_ONSET_HEADER);
    const activityKey = formOnset && router.formOwner && /^\d+$/.test(formOnset) && Number.isSafeInteger(Number(formOnset))
      ? voiceStateStore.formCaptureId(owner, revision, Number(formOnset)) : undefined;
    const capture = () => voiceStateStore.ownsCapture(owner) && featureEnabled(VOICE_FLAG)
      ? voiceStateStore.speechCapture(revision, speechStartUs, phase === "start" || phase === "capture-limit") : undefined;
    const call = voiceStateStore.conversation;
    const previewEnabled = call && featureEnabled(VOICE_CONVERSATION_FLAG);
    if (call?.current?.mode === "always-on") {
      if (phase === "start" && voiceStateStore.beginConversationSpeech(owner, revision, speechStartUs)) {
        call.input.onset(key, voiceStateStore.state().roster, call.identity);
        return c.json({ accepted: true });
      }
      const accepted = (phase === "finish" || phase === "capture-limit") &&
        voiceStateStore.finishConversationSpeech(owner, revision, speechStartUs);
      if (accepted && phase === "capture-limit") router.captureLimit(key);
      return c.json({ accepted });
    }
    if (call?.input.retired(speechStartUs)) return c.json({ accepted: false });
    if (previewEnabled && phase === "start" && capture()) {
      call.input.onset(key, voiceStateStore.state().roster, call.identity);
    }
    if (call?.current) {
      return c.json({ accepted: phase === "finish" || capture() !== undefined });
    }
    const epoch = call?.epoch;
    const authorized = () => capture() !== undefined && epoch === call?.epoch;
    // Only automatic speech needs the wake word. Until it is heard the phrase claims and types nothing.
    const wakeWord = capture() === "current" ? voiceStateStore.wakeWordGate() : undefined;
    const woken = (text?: string) => wakeWord === undefined ? undefined
      : voiceStateStore.hearWakeWord(wakeWord, owner, revision, speechStartUs, text);
    if (phase === "capture-limit") {
      const accepted = authorized();
      if (accepted) router.captureLimit(key, wakeWord !== undefined && woken() === undefined);
      voiceStateStore.finishWakePhrase(owner, revision, speechStartUs);
      voiceStateStore.invalidateFormCapture(revision, speechStartUs);
      router.speechFinished(key);
      return c.json({ accepted });
    }
    if (phase === "preview" || phase === "focus") {
      // Command recognition and dictation must see the same custom-word corrections.
      let preview = parsed.data.phase === "preview" ? correctHeardText(parsed.data.text, voiceStateStore) : undefined;
      if (wakeWord !== undefined) {
        const heard = woken(preview);
        // A phrase that follows a short breath types what came before it too.
        const before = voiceStateStore.wakePhraseBefore(owner, revision, speechStartUs);
        router.continueTyped(key, before?.field);
        const words = heard === undefined ? undefined : `${before?.lead ?? ""} ${heard}`.trim();
        // Claiming the field lets a countdown go that this phrase may still cancel.
        if (words === undefined || router.awaitingCancel(key, words)) return c.json({ accepted: false });
        if (preview !== undefined) preview = words || undefined;
      }
      if (previewEnabled && preview !== undefined && call.input.commandPreview(key, preview)) {
        return c.json({ accepted: authorized() });
      }
      const claimed = await router.probeDictationCapture(key, authorized, preview, activityKey);
      if (claimed) c.header("x-voice-dictation", "1");
      return c.json({ accepted: claimed });
    }
    if (phase === "finish") {
      voiceStateStore.finishWakePhrase(owner, revision, speechStartUs);
      voiceStateStore.invalidateFormCapture(revision, speechStartUs);
      router.speechFinished(key);
    } else {
      const kind = capture();
      if (!kind) return c.json({ accepted: false });
      // Reserve a possible spoken cancel at receipt, before the focus round trip. A held capture
      // reports its transcript only after key-up, so its reservation lasts the whole hold.
      router.speechStarted(key, speechStartUs, { held: kind !== "current", direct: kind === "direct",
        formKey: router.formOwner && voiceStateStore.formCaptureId(owner, revision, speechStartUs) });
      if (wakeWord !== undefined) voiceStateStore.startWakePhrase(owner, revision, speechStartUs);
      // Sherpa reports quiet and audio in order through its transcript endpoint.
      if (voiceStateStore.routingState().backend !== "sherpa-onnx") {
        voiceStateStore.reportTranscript(owner, revision, { phase: "audio", onset: parsed.data.speechStartUs });
      }
      if (wakeWord !== undefined) return c.json({ accepted: true });
      const claimed = await router.probeDictationCapture(key, authorized, undefined, activityKey);
      if (!authorized()) return c.json({ accepted: false });
      if (claimed) c.header("x-voice-dictation", "1");
    }
    return c.json({ accepted: true });
  });
  // Voice practice's typed fallback: a line the operator typed because voice cannot listen,
  // routed by the same router as speech, among the practice agents alone (`acceptTyped`).
  app.post("/api/voice/practice/utterance", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, VoicePracticeUtteranceSchema);
    if (!parsed.ok) return parsed.res;
    const state = voiceStateStore.routingState();
    const roster = state.roster.filter(target => target.taskId !== null && practiceTask(target.taskId));
    if (!roster.length) return c.json({ accepted: false, error: "No practice agent is running. Start voice practice again." }, 409);
    if (state.mode === "off") return c.json({ accepted: false, error: "Voice is off. Turn it on in Settings > Voice." }, 409);
    const text = parsed.data.text;
    const result = await router.acceptTyped({ id: `${TYPED_CAPTURE_PREFIX}${randomUUID()}`, text, words: [], capturedAt: Date.now(),
      backend: state.backend ?? "sherpa-onnx" }, roster);
    if (result === "accepted") return c.json({ accepted: true });
    const error = result === "off" ? "Voice is off. Turn it on in Settings > Voice."
      : result === "no-wake-word" ? `Start the line with “${state.wakeWord}”.`
      : result === "only-wake-word" ? `Type a line after “${state.wakeWord}”.`
      : result === "capacity" ? "Too many voice messages are waiting. Send or cancel some, then type the line again."
      : "A typed cancel only reaches the practice agents' own messages.";
    return c.json({ accepted: false, error }, 409);
  });
  // Utterances admitted for routing. A retry of one the daemon later refuses is a duplicate, not a lost message.
  const admitted = new Set<string>();
  const admit = (id: string) => {
    admitted.add(id);
    if (admitted.size > 64) admitted.delete(admitted.values().next().value!);
  };
  // Utterances already announced as not sent: a retry of one never produces a second notice.
  const noticed = new Set<string>();
  /**
   * A push-to-talk message the daemon will not deliver is kept in Recently heard, with its words.
   * Before focus, a refused retry of an admitted utterance is a duplicate and says nothing. After the
   * focus wait the refusal is final for that admission, so it is announced, once.
   */
  function declined(utterance: VoiceUtterance, releaseUs: number | undefined, revision: string | undefined, afterFocus = false,
    detail = NOT_SENT_DECLINED, stage = afterFocus ? "after-focus" : "classify") {
    // After a mute or with Voice off the operator asked to stop listening: a hold that posts anyway
    // keeps no words.
    const mode = voiceStateStore.state().mode;
    if (mode === "muted" || mode === "off") return;
    // Nor does one spoken before such a stop that posts after listening resumed, direct key-up or not.
    if (voiceStateStore.spokenBeforeListeningStopped(utterance.capturedAt)) return;
    // A hold whose revision was withdrawn while the key was down is push-to-talk in any mode,
    // including a hold during an Always-on call auto-mute.
    const pushToTalk = releaseUs !== undefined || getVoiceConfig().listeningMode === "push-to-talk" ||
      voiceStateStore.grantWithdrawnDuringHold(revision);
    // A direct hold always posts with its key-up: one without it was refused before key-up, by protocol.
    const beforeKeyUp = releaseUs === undefined && voiceStateStore.isDirectHoldRevision(revision);
    if (!pushToTalk || beforeKeyUp || noticed.has(utterance.id) || (!afterFocus && admitted.has(utterance.id)) ||
      router.heard.has(utterance.id)) return;
    noticed.add(utterance.id);
    if (noticed.size > 64) noticed.delete(noticed.values().next().value!);
    console.warn(`[voice] declined a push-to-talk utterance stage=${stage} ` +
      `local=${releaseUs !== undefined} revision=${logToken(revision)}`);
    router.notSent(detail, { id: utterance.id, time: utterance.capturedAt, text: utterance.text });
  }
  // A push-to-talk hold the listener discarded or ignored. The log line is the diagnosis; the
  // Recently heard notice tells the operator to say it again. Neither carries any words.
  app.post("/voice/listener/dropped", gate, limitBody, async c => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, ListenerDropSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    if (!voiceStateStore.ownsCapture(owner)) return c.json({ accepted: false });
    const { reason, released, holdMs, phrases } = parsed.data;
    const revision = c.req.query("revision");
    voiceStateStore.noteListenerOutcome(revision);
    voiceStateStore.settlePendingRelease(revision);
    voiceStateStore.invalidateFormCapture(revision);
    console.warn(`[voice] listener dropped dictation reason=${reason} released=${released} holdMs=${holdMs} ` +
      `phrases=${phrases} revision=${logToken(revision)}` +
      (reason === "directive-change" ? voiceStateStore.grantChangeDetail(revision) : ""));
    if (!featureEnabled(VOICE_FLAG)) return c.json({ accepted: false });
    router.notSent(notSentDetail(reason, voiceStateStore.routingState().captureSeconds));
    return c.json({ accepted: true });
  });
  app.post("/voice/utterances", gate, limitBody, async (c) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const received = await parseBody(c, VoiceListenerUtteranceSchema, { strict: true });
    if (!received.ok) return received.res;
    const receivedUtterance = received.data;
    // The phrase with the wake word that a short breath separated from this one, once it is known to continue it.
    let first: KeptPhrase | undefined;
    const corrected = (state = voiceStateStore.routingState()) => {
      const own = correctHeardTranscript(receivedUtterance, state);
      return first && startUs !== undefined ? joinPhrases(first, own, startUs) : own;
    };
    // Capture may have stopped and resumed while the request was in flight or its body was being read.
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled) return disabled;
    const owner = c.req.header(VOICE_LISTENER_ID_HEADER);
    if (!voiceStateStore.ownsCapture(owner)) return c.json({ accepted: false });
    const submitted = c.req.query("revision");
    // Whatever becomes of it, the listener has spoken for this hold: the daemon's own notice stands down.
    voiceStateStore.noteListenerOutcome(submitted);
    const releaseHeader = c.req.header("x-voice-local-release-us");
    const releaseUs = releaseHeader === undefined ? undefined : Number(releaseHeader);
    const startHeader = c.req.header(VOICE_CAPTURE_START_HEADER);
    const startUs = startHeader ? Number(startHeader) : undefined;
    const endHeader = c.req.header(VOICE_CAPTURE_END_HEADER);
    const end = endHeader ? Number(endHeader) : NaN;
    const onsetHeader = c.req.header(VOICE_SPEECH_START_HEADER);
    const onsetUs = onsetHeader === undefined ? undefined : Number(onsetHeader.trim() || NaN);
    const hadPendingRelease = voiceStateStore.hasPendingRelease(submitted);
    const classify = (revision: string | undefined) =>
      voiceStateStore.classifyUtterance(revision, releaseUs, receivedUtterance.capturedAt, { owner, startUs, onsetUs, endMs: end,
        cutOff: c.req.header(VOICE_CUT_OFF_HEADER) === "1" }, receivedUtterance.id);
    // What a finished automatic phrase did with the wake word, or undefined when it needs none. A phrase
    // that waited here for a spoken reply or a call still needs the word, whatever the mode is now.
    const wakeOutcome = (text: string, words: VoiceUtterance["words"]): (WakeOutcome & { words: VoiceUtterance["words"]; text: string }) | undefined => {
      const word = voiceStateStore.wakeWordGate("finished");
      if (word === undefined) return;
      const opened = onsetUs !== undefined && voiceStateStore.hearWakeWord(word, owner, submitted, onsetUs) !== undefined;
      const match = matchWakeWord(text, words, word);
      if (match.kind === "heard") return { word, match: "heard", opened, text: match.text, words: match.words };
      return { word, match: match.kind, opened, text, words, ...(match.kind === "near" && { after: match.text }) };
    };
    // The words a row for speech nobody received may keep: all of them from a held key, which never needs
    // the wake word, and otherwise none without it.
    const kept = (text: string): string | undefined => {
      if (voiceStateStore.fromHeldKey(submitted)) return text;
      const wake = wakeOutcome(text, []);
      if (!wake) return text;
      if (wake.match === "none" && !wake.opened) return;
      return nothingAfterWakeWord(wake.text, wake.word) ? undefined : wake.text;
    };
    let disposition = classify(submitted);
    if (disposition.kind === "held") {
      await waitForDirective(voiceStateStore, disposition.revision, c.req.raw.signal);
      const disabled = disabledFeatureResponse(c, VOICE_FLAG);
      if (disabled) return disabled;
      if (c.req.raw.signal.aborted || !voiceStateStore.ownsCapture(owner)) return c.json({ accepted: false });
      disposition = classify(disposition.revision);
    }
    if (disposition.kind === "current" && voiceStateStore.keptWakePhrase(receivedUtterance.id)) return c.json({ accepted: true });
    if ((disposition.kind === "current" || disposition.kind === "while-speaking" || disposition.kind === "cut-off") &&
        startUs !== undefined && onsetUs !== undefined) {
      first = await voiceStateStore.continueWakePhrase(owner, submitted, onsetUs, receivedUtterance.id, corrected().text);
    }
    if (disposition.kind === "held") c.header(VOICE_HELD_REVISION_HEADER, disposition.revision);
    if (disposition.kind === "cutoff") {
      c.header(VOICE_RELEASE_REVISION_HEADER, disposition.release.revision);
      c.header(VOICE_RELEASE_TIME_HEADER, String(disposition.release.at));
    }
    // Speech begun before the operator last asked to stop listening keeps no words here either.
    if (disposition.kind === "while-speaking" && !voiceStateStore.spokenBeforeListeningStopped(receivedUtterance.capturedAt)) {
      const { id, capturedAt, text } = corrected();
      // A push-to-talk hold was meant for someone: say it was not sent. Always-on speech over a reply is ordinary.
      if (releaseUs !== undefined || getVoiceConfig().listeningMode === "push-to-talk") {
        console.warn(`[voice] declined a push-to-talk utterance stage=while-speaking local=${releaseUs !== undefined} revision=${logToken(submitted)}`);
        router.notSent(NOT_SENT_WHILE_SPEAKING, { id, time: capturedAt, text });
      } else {
        const words = kept(text);
        if (words !== undefined) {
          router.heard.record({ id, time: capturedAt, text: words, outcome: "ignored", matchedName: null,
            pauseMs: null, rule: "while-speaking", detail: "Heard while speaking" });
        }
      }
    }
    // An Always-on phrase the reply cut short, or one that ran past the handoff. Its words may be half a
    // sentence, so they are kept for the operator to resend and never routed.
    if (disposition.kind === "cut-off") {
      voiceStateStore.invalidateFormCapture(submitted, Number(c.req.header(VOICE_FORM_ONSET_HEADER) ?? NaN) || onsetUs);
      const { id, capturedAt, text } = corrected();
      const words = kept(text);
      if (words !== undefined && !voiceStateStore.spokenBeforeListeningStopped(capturedAt) && !router.heard.has(id)) {
        console.warn(`[voice] kept an Always-on phrase a spoken reply cut off revision=${logToken(submitted)}`);
        router.heard.record({ id, time: capturedAt, text: words, outcome: "ignored", matchedName: null,
          pauseMs: null, rule: "cut-off", detail: `${NOT_SENT_CUT_OFF} ${voiceResendInstruction(voiceStateStore.alwaysOnWakeWord())}` });
      }
    }
    if (disposition.kind === "rejected") {
      // A withdrawn daemon-directed hold the listener ended past a key-up the daemon has since learned
      // (the shell's key-up report came late) is clipped and retried as a release is, so no word said
      // after the key came up is kept. Its words are kept only once a shell report covers the capture's
      // end: one that ended after the latest report waits for the next, a key-up or the heartbeat.
      const waiting = releaseUs === undefined && voiceStateStore.keyStateFor(submitted, end) === "pending";
      // Its withdrawal record stays until this post is decided, so expiring mid-wait cannot settle it.
      const unpin = waiting ? voiceStateStore.pinWithdrawal(submitted) : () => {};
      try {
        if (waiting) {
          await waitForStore(voiceStateStore, () => voiceStateStore.keyStateFor(submitted, end) !== "pending", KEY_STATE_WAIT_MS, c.req.raw.signal);
          if (c.req.raw.signal.aborted) return c.json({ accepted: false });
        }
        const boundary = releaseUs === undefined ? voiceStateStore.withdrawnReleaseBoundary(submitted) : undefined;
        if (boundary && (!Number.isSafeInteger(end) || end > boundary.at)) {
          // The clipped retry comes next: its record must still be there, with the cutoff, when it does.
          voiceStateStore.renewWithdrawal(submitted);
          c.header(VOICE_RELEASE_REVISION_HEADER, boundary.revision);
          c.header(VOICE_RELEASE_TIME_HEADER, String(boundary.at));
          return c.json({ accepted: false });
        }
        // A post that waited needs its record to the end: one gone before confirmation (cleared while the
        // daemon reset its voice state) says nothing about the key either, so it keeps no words.
        const vanished = waiting && voiceStateStore.withdrawnHoldCause(submitted) === undefined;
        if (releaseUs === undefined && (vanished || voiceStateStore.keyStateFor(submitted, end) !== "settled")) {
          // No report ever said when the key came up: say so, without the words, which could run past it.
          console.warn(`[voice] declined a push-to-talk utterance stage=key-up-unconfirmed local=false revision=${logToken(submitted)}`);
          if (!noticed.has(receivedUtterance.id) && !voiceStateStore.spokenBeforeListeningStopped(receivedUtterance.capturedAt)) {
            noticed.add(receivedUtterance.id);
            router.notSent(NOT_SENT_KEY_UP_UNCONFIRMED);
          }
          return c.json({ accepted: false });
        }
        declined(corrected(), releaseUs, submitted, false, refusedHoldDetail(voiceStateStore.withdrawnHoldCause(submitted)));
      } finally {
        unpin();
      }
    }
    if (disposition.kind !== "current" && disposition.kind !== "released") {
      if (disposition.kind !== "held" && disposition.kind !== "cutoff") voiceStateStore.settlePendingRelease(submitted);
      return c.json({ accepted: false });
    }
    admit(receivedUtterance.id);
    const release = disposition.kind === "released" ? disposition.release : undefined;
    const heldBeforeRelease = release !== undefined;
    // Match the revision the listener used for this segment's onset, even after a timing edit.
    const captureKey = onsetUs === undefined ? undefined : speechCaptureKey(owner, submitted, onsetUs);
    if (captureKey) router.continueTyped(captureKey, first?.field);
    const allowRetry = disposition.kind === "released" ? disposition.allowRetry : undefined;
    let retryingRelease = false;
    const retryRelease = allowRetry ? () => { retryingRelease = true; allowRetry(); } : undefined;
    const signal = c.req.raw.signal;
    try {
      if (signal.aborted) {
        retryRelease?.();
        return c.json({ accepted: false });
      }
      // The release has passed the existing capture grant, key-up and playback guards.
      // Bind it before any focus await. A retired hold can never fall back into a field.
      const call = voiceStateStore.conversation;
      const epoch = call?.epoch;
      const physicalStart = release?.pressedAtUs ?? onsetUs;
      if (call?.current?.mode === "always-on" && receivedUtterance.backend !== voiceStateStore.routingState().backend) {
        return c.json({ accepted: false });
      }
      if (call && physicalStart !== undefined && (release || voiceStateStore.state().mode === "listening")) {
        if (call.input.retired(physicalStart)) return c.json({ accepted: false });
        if (featureEnabled(VOICE_CONVERSATION_FLAG)) {
          const whole = corrected();
          const wake = release ? undefined : wakeOutcome(whole.text, whole.words);
          const utterance = wake ? { ...whole, text: wake.text, words: wake.words } : whole;
          const command = wake && wake.match !== "heard" ? null
            : call.input.command(captureKey, utterance.text, voiceStateStore.state().roster, call.identity);
          if (command || call.current) {
            const listener = voiceStateStore.conversationListener();
            if (router.heard.has(utterance.id)) return c.json({ accepted: false });
            if (captureKey && (call.current || command?.action !== "start" || !command.sessionId)) router.retractPreviews(captureKey);
            const turn = listener && call.input.complete(physicalStart, onsetUs ?? startUs ?? physicalStart,
              utterance, listener, call.epoch, call.current);
            if (!turn) {
              if (captureKey) router.retractPreviews(captureKey);
              return c.json({ accepted: false });
            }
            const accepted = call.accept(turn, command);
            if (captureKey && !accepted) router.retractPreviews(captureKey);
            if (command || !accepted) {
              const detail = accepted ? "Conversation" : command
                ? voiceStateStore.state().conversation?.unavailable ?? "Conversation unavailable. Check the call sign, listener and speaker." : "Message not sent.";
              router.heard.record({ id: utterance.id, time: utterance.capturedAt, text: utterance.text,
                outcome: accepted ? "control" : "failed", matchedName: call.current?.name ?? null,
                rule: "conversation", pauseMs: null, detail }, release ? "push-to-talk" : "always-on");
              if (!accepted) router.publishNotSent(utterance.id, detail);
            }
            return c.json({ accepted });
          }
        }
      }
      if (call?.current) return c.json({ accepted: false });
      // A timed-out upload can retry while this request is still waiting for focus.
      if (retryRelease) signal.addEventListener("abort", retryRelease, { once: true });
      const dictation = await router.resolveDictation().finally(() => {
        if (retryRelease) signal.removeEventListener("abort", retryRelease);
      });
      const disabled = disabledFeatureResponse(c, VOICE_FLAG);
      if (disabled) return disabled;
      if (signal.aborted || !voiceStateStore.ownsCapture(owner)) {
        retryRelease?.();
        return c.json({ accepted: false });
      }
      if (epoch !== call?.epoch) return c.json({ accepted: false });
      if (dictation === false) {
        // The native listener drops a direct hold on this header and never posts it again, so the hold
        // says so in Recently heard. Other posters may retry the same utterance: they get the header alone.
        if (releaseUs !== undefined) declined(corrected(), releaseUs, submitted, true, NOT_SENT_FOCUS_UNCONFIRMED, "focus-unconfirmed");
        c.header(VOICE_FOCUS_UNCONFIRMED_HEADER, "1");
        return c.json({ accepted: false });
      }
      const authorized = heldBeforeRelease ? voiceStateStore.releasedCapture(release.revision)?.at === release.at
        : voiceStateStore.acceptsAutomaticSpeech(owner, submitted, end);
      if (!authorized) {
        declined(corrected(), releaseUs, submitted, true);
        return c.json({ accepted: false });
      }
      // Final correction and command classification use the same roster, after the focus wait.
      const state = voiceStateStore.routingState();
      const whole = corrected(state);
      const wake = release ? undefined : wakeOutcome(whole.text, whole.words);
      const utterance = wake ? { ...whole, text: wake.text, words: wake.words } : whole;
      const formOnset = c.req.header(VOICE_FORM_ONSET_HEADER);
      finalHasEditor = !!dictation;
      try {
        if (state.backend === utterance.backend &&
            voiceStateStore.finishFormCapture(owner, submitted, onsetUs, utterance.id, utterance.text, release, formOnset,
              wake && (wake.match === "heard" ? "heard" : "none"))) {
          return c.json({ accepted: true });
        }
      } finally { finalHasEditor = false; }
      // A retired form stream can no longer publish finals. Its claims still
      // exclude ordinary routing, including after opting out mid-capture.
      if (router.formOwner && (router.formOwner.claimed(voiceStateStore.formCaptureId(owner, submitted, onsetUs ?? utterance.id)) ||
          (formOnset && router.formOwner.claimed(voiceStateStore.formCaptureId(owner, submitted, Number(formOnset)))))) {
        return c.json({ accepted: true });
      }
      if (!heldBeforeRelease && onsetUs !== undefined && (!wake || (wake.match === "heard" && utterance.text))) {
        // The transcript still shows what came before a breath, so only this phrase's own words are new.
        const text = first ? correctHeardText(receivedUtterance.text, voiceStateStore) : utterance.text;
        voiceStateStore.reportTranscript(owner, submitted, { phase: "words", onset: onsetUs, text, final: true }, { woken: true });
      }
      // A local hold is speech captured under a verified direct push-to-talk grant and released by its key.
      const localHold = heldBeforeRelease && releaseUs !== undefined;
      const spoken = { startHostUs: first?.startUs ?? startUs, speechStartHostUs: first?.onsetUs ?? onsetUs };
      const timing = { heldBeforeRelease, localHold, ...spoken, captureKey, onCapacity: retryRelease,
        ...(wake && { wake: { word: wake.word, match: wake.match, opened: wake.opened, after: wake.after } }) };
      if (wake?.match === "heard" && spoken.startHostUs !== undefined && spoken.speechStartHostUs !== undefined && onsetUs !== undefined &&
          router.awaitsMessage(utterance, wake.word, spoken.speechStartHostUs)) {
        const lastWord = whole.words.at(-1);
        const phrase = { utterance: whole, startUs: spoken.startHostUs, onsetUs: spoken.speechStartHostUs, lead: utterance.text, afterUs: onsetUs,
          lastWordUs: Math.min(end * 1000, lastWord ? spoken.startHostUs + lastWord.endMs * 1000 : Infinity) };
        // A name said into a text field stays there while the rest is awaited. Hesitation alone does not.
        const field = captureKey && !nothingAfterWakeWord(utterance.text, wake.word)
          ? router.keepTyped(captureKey, utterance.text, dictation) : undefined;
        const discard = () => { if (field) router.retractTyped(field); };
        if (voiceStateStore.keepWakePhrase(owner, submitted, { ...phrase, ...(field && { field }) }, async current => {
          const focused = field ?? await router.resolveDictation();
          // The microphone or the setting can change during that wait.
          if (!current()) return discard();
          if (focused !== false) await router.accept(utterance, { ...timing, ...(field && { captureKey: field.capture }), dictation: focused ?? null });
        }, discard)) {
          if (captureKey && !field) router.retractPreviews(captureKey);
          return c.json({ accepted: true });
        }
      }
      return c.json({ accepted: await router.accept(utterance, { ...timing, dictation: dictation ?? first?.field ?? null }, state) });
    } finally {
      if (!release && onsetUs !== undefined) voiceStateStore.finishWakePhrase(owner, submitted, onsetUs);
      if (captureKey) router.speechFinished(captureKey);
      if (!retryingRelease) voiceStateStore.settlePendingRelease(release?.revision ?? submitted, hadPendingRelease);
      if (voiceStateStore.conversation?.current?.mode === "always-on") voiceStateStore.publish();
    }
  });
  // Recently heard, and the heard log behind it. `since`, `before`/`beforeId`, `ids` and `limit` ask
  // for a page of the log as well, paged over the log alone. Ambient speech: the same gate as every
  // voice route, never cached.
  app.get("/api/voice/heard", gate, (c) => {
    c.header("Cache-Control", "no-store");
    const raw = c.req.query();
    const entries = router.heard.list();
    if (!heardLogQueryRequested(raw)) return c.json({ entries, log: heardLog.status() });
    const { since, before, beforeId, ids, limit } = raw;
    const query = HeardLogQuerySchema.safeParse({ since, before, beforeId, ids, limit });
    if (!query.success) return c.json({ error: query.error.issues[0]?.message ?? "Invalid heard log query." }, 400);
    return c.json({ entries, log: heardLog.list(query.data) });
  });
  // Clear in Recently heard deletes what it shows: the in-memory list and the stored log.
  app.delete("/api/voice/heard", gate, (c) => {
    router.clearHistory();
    heardLog.clear();
    return c.body(null, 204);
  });
  // Clear log in Settings > Voice deletes the stored log only.
  app.delete("/api/voice/heard/log", gate, (c) => {
    heardLog.clear();
    return c.body(null, 204);
  });
  app.post("/api/voice/cards/:id/cancel", gate, (c) => {
    const id = c.req.param("id");
    const edited = c.req.header("x-voice-edit-review");
    const ok = edited ? router.cancelEditedAnswer(edited, id) : router.cancel(id);
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/cards/:id/send-now", gate, async (c) => {
    const ok = await router.sendNow(c.req.param("id"), { companion: c.req.query("source") === "card", windowId: c.req.query("windowId") });
    return c.json({ ok }, ok ? 200 : 409);
  });
  app.post("/api/voice/cards/:id/pick", gate, limitBody, async (c) => {
    const parsed = await parseBody(c, z.object({ id: z.string().min(1) }).strict(), { strict: true });
    if (!parsed.ok) return parsed.res;
    const ok = await router.pick(c.req.param("id"), parsed.data.id);
    return c.json({ ok }, ok ? 200 : 409);
  });

  return router;
}
