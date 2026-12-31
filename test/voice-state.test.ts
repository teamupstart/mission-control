import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
// Voice state (contract B): the pure mode rule, the reasons, and the daemon's store with a fake
// clock - a hello and a shell report lapsing, a refused protocol version, and capabilities.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import assert from "node:assert/strict";
import test, { before, type TestContext } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { requestInputReview } from "../src/shared/request-input.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import type { AnnouncementJob } from "../src/server/voice/speech.ts";
import {
  canonicalVoiceState,
  VOICE_CONFIG_DEFAULTS,
  VOICE_CONVERSATION_FLAG,
  VOICE_FIRST_PREVIEW_HOLD_FLAG,
  VOICE_FIRST_PREVIEW_VOICED_MS,
  VOICE_HELLO_LAPSE_MS,
  VOICE_HOLD_NOT_SENT_GRACE_MS,
  VOICE_LISTENER_PROTOCOL_VERSION,
  VOICE_LOCAL_HOLDS_FLAG,
  VOICE_MAX_HOLD_MS,
  VOICE_LEGACY_HOLD_MS,
  VOICE_MODEL_STATE_NONE,
  VOICE_SHELL_REPORT_LAPSE_MS,
  VoiceConfigSchema,
  VoiceShellReportSchema,
  voiceCapable,
  voiceMode,
  voiceStateOff,
  voiceUnavailableReasons,
  VOICE_HOLD_KEPT_TEXT,
  type TranscriptSample,
  type VoiceConfig,
  type VoiceListenerHello,
  type VoiceModeInputs,
  type VoiceShellReport,
  type VoiceState,
} from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { VoiceStateStore, type VoiceStateDeps } from "../src/server/voice/state.ts";
import { WAKE_PHRASE_HEARD_MS } from "../src/server/voice/wake-phrases.ts";
import { refusedHoldDetail } from "../src/server/voice/routes.ts";

// Every refused push-to-talk message keeps its words in Recently heard, so every refusal points to the
// resend command; "Say it again." is left to notices that kept nothing.
test("every refused push-to-talk message says why and how to resend its kept words", () => {
  assert.equal(refusedHoldDetail(undefined), VOICE_HOLD_KEPT_TEXT.released, "no recorded cause");
  assert.equal(refusedHoldDetail({ changed: "roster-rebound", whileHeld: false }), VOICE_HOLD_KEPT_TEXT.released, "after key-up");
  assert.equal(refusedHoldDetail({ changed: "input", whileHeld: true }), VOICE_HOLD_KEPT_TEXT.grant, "while held");
  assert.equal(refusedHoldDetail({ changed: "input,speaker", whileHeld: true }), VOICE_HOLD_KEPT_TEXT.speaker, "a reply took the speaker");
  for (const text of Object.values(VOICE_HOLD_KEPT_TEXT)) assert.doesNotMatch(text, /Say it again/u);
});
import { VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { VOICE_SPEECH_NEURAL_VOICES, voiceMicrophoneSetupStatus } from "../src/shared/voice-models.ts";
import { tempDir } from "./temp-root.mjs";

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

const base: VoiceModeInputs = {
  enabled: true, reasons: [], muted: false, callActive: false, autoMuteDuringCalls: true, pushToTalk: false,
};

test("voiceMode decides each mode in its order", () => {
  assert.equal(voiceMode({ ...base, enabled: false, reasons: ["listener"], muted: true }), "off", "off outranks everything");
  assert.equal(voiceMode({ ...base, reasons: ["listener"], muted: true }), "unavailable", "a reason outranks mute");
  assert.equal(voiceMode({ ...base, muted: true, callActive: true, pushToTalk: true }), "muted", "mute outranks a call");
  assert.equal(voiceMode({ ...base, callActive: true }), "auto-muted");
  assert.equal(voiceMode({ ...base, callActive: true, pushToTalk: true }), "push-to-talk");
  assert.equal(voiceMode({ ...base, callActive: true, autoMuteDuringCalls: false }), "listening", "auto-mute off ignores a call");
  assert.equal(voiceMode({ ...base, pushToTalk: true }), "listening", "push-to-talk means something only during auto-mute");
  assert.equal(voiceMode(base), "listening");
});

test("voiceUnavailableReasons names every reason that holds, in order", () => {
  const loaded = { modelLoaded: true, microphone: "granted" as const };
  assert.deepEqual(voiceUnavailableReasons({ hello: loaded, shellMicrophone: null }), []);
  assert.deepEqual(voiceUnavailableReasons({ hello: null, shellMicrophone: null }), ["listener"]);
  assert.deepEqual(
    voiceUnavailableReasons({ hello: { modelLoaded: false, microphone: "granted" }, shellMicrophone: null }),
    ["model"],
  );
  assert.deepEqual(
    voiceUnavailableReasons({ hello: { modelLoaded: true, microphone: "denied" }, shellMicrophone: null }),
    ["microphone"],
    "a hello can say access is denied",
  );
  assert.deepEqual(
    voiceUnavailableReasons({ hello: null, shellMicrophone: "denied" }),
    ["listener", "microphone"],
    "a shell report can say so with no listener at all",
  );
  // Without a hello nothing says whether a model is loaded, so only `listener` holds.
  assert.ok(!voiceUnavailableReasons({ hello: null, shellMicrophone: null }).includes("model"));
});

test("the config schema holds every contract A field with its default", () => {
  assert.deepEqual(VoiceConfigSchema.parse({}), {
    muted: false,
    listeningMode: "always-on",
    hotkey: "cmd+ctrl+alt+v",
    autoMuteDuringCalls: true,
    captureSeconds: 300,
    endOfSpeechMs: 2000,
    separatorWord: "bagel",
    wakeWordRequired: false,
    wakeWord: "Houston",
    showTranscript: true, transcriptWords: 50, transcriptStyle: "capsule", transcriptCorner: "bottom-right",
    cancelWindow: { enabled: true, seconds: 4 },
    whenUnsure: "show", speech: { voice: null, playback: true, speedIncrease: 25 },
    spokenReplies: { workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: true, privateAnnouncements: false, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" },
    planFormsByVoice: true,
    focusBringsForward: false,
    focusSpoken: true,
    heardLog: true,
    inputDevice: "built-in",
    conversationRouting: false,
    decisionProvider: null,
    backend: "auto",
    customWords: [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }],
  });
  // A stored row from before a field existed gains it with its default.
  assert.equal(VoiceConfigSchema.parse({ muted: true }).cancelWindow.seconds, 4);
  assert.equal(VoiceConfigSchema.parse({ hotkey: null }).hotkey, null, "no hotkey is a real answer");
});

// ---- the store ----

const ALL_FLAGS = new Set(["voice"]);
const listenerId = crypto.randomUUID();
const HELLO: VoiceListenerHello = {
  backend: "sherpa-onnx", version: VOICE_LISTENER_PROTOCOL_VERSION, devices: [], modelLoaded: true, microphone: "granted",
};
const REPORT: VoiceShellReport = {
  capabilities: {}, microphone: null, callActive: false, pushToTalk: false, hotkeyError: null,
};

function harness(options: { speechDirectory?: string; speechBackend?: VoiceStateDeps["speechBackend"];
  announcementClaims?: VoiceStateDeps["announcementClaims"];
  flags?: Set<string>; config?: Partial<VoiceConfig>; syncWallClock?: boolean } = {}) {
  let now = 1_000_000;
  const wallBase = Date.now() - now;
  const flags = options.flags ?? new Set(ALL_FLAGS);
  let config: VoiceConfig = { ...VOICE_CONFIG_DEFAULTS, ...options.config };
  const timers: Array<{ fn: () => void; at: number }> = [];
  const store = new VoiceStateStore({
    speechDirectory: options.speechDirectory,
    speechBackend: options.speechBackend,
    announcementClaims: options.announcementClaims,
    now: () => now,
    ...(options.syncWallClock && { wallNow: () => wallBase + now }),
    hostNowUs: () => now * 1000,
    enabled: (id) => flags.has(id),
    config: () => config,
    setTimer: (fn, ms) => {
      const timer = { fn, at: now + ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      const at = timers.indexOf(handle as (typeof timers)[number]);
      if (at >= 0) timers.splice(at, 1);
    },
  });
  const published: VoiceState[] = [];
  store.onChange((state) => published.push(state));
  return {
    store,
    hostNowUs: () => now * 1000,
    wallNow: () => wallBase + now,
    flags,
    published,
    setConfig: (patch: Partial<VoiceConfig>) => { config = { ...config, ...patch }; },
    elapseWithoutTimers(ms: number) { now += ms; },
    /** Move the clock and fire every timer that came due, as the real ones would. */
    advance(ms: number): void {
      now += ms;
      for (let due = timers.find((t) => t.at <= now); due; due = timers.find((t) => t.at <= now)) {
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    },
    timers,
  };
}

test("dedicated capture requires the current desktop registration and a fresh press after loss or mode change", () => {
  const h = harness({ config: { listeningMode: "push-to-talk", muted: true } });
  h.store.acceptHello(listenerId, HELLO);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.advance(1);
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  const press = () => report({ pushToTalk: true, pushToTalkPressedAtHostUs: h.hostNowUs() + 1 });
  assert.equal(h.store.directive().capture, false);
  report();
  assert.equal(h.store.state().mode, "waiting-for-key");
  press();
  const held = h.store.directive();
  assert.ok(held.capture);
  report({ pushToTalkReleasedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.directive().capture, false);
  assert.equal(h.store.releasedCapture()?.revision, held.revision);
  press();
  report({ registeredHotkey: null, hotkeyError: { reason: "Reserved", chordInForce: null } });
  assert.equal(h.store.directive().capture, false);
  assert.deepEqual(h.store.drainingRevisions(), []);
  report();
  press();
  const session = h.store.state().pushToTalkSession;
  h.advance(VOICE_SHELL_REPORT_LAPSE_MS);
  assert.equal(h.store.directive().capture, false);
  h.store.acceptHello(listenerId, HELLO);
  report({ pushToTalkSession: session, pushToTalk: true, pushToTalkPressedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.directive().capture, false);
  report();
  press();
  assert.ok(h.store.directive().capture);
  h.setConfig({ listeningMode: "always-on" });
  assert.equal(h.store.publish().mode, "muted");
  h.setConfig({ listeningMode: "push-to-talk" });
  assert.equal(h.store.directive().capture, false);
  h.store.reset();
});

test("dedicated Push-to-talk captures only during the hold on an active call with auto-mute saved", t => {
  const h = harness({ config: { listeningMode: "push-to-talk", autoMuteDuringCalls: true } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const report = (down: boolean) => {
    h.advance(1);
    const at = h.hostNowUs();
    h.store.acceptShellReport({ ...REPORT, callActive: true, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { "call-detection": { available: true, reason: null }, hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: at, pushToTalk: down,
      ...(down ? { pushToTalkPressedAtHostUs: at } : { pushToTalkReleasedAtHostUs: at }) });
  };
  report(false);
  assert.equal(h.store.state().mode, "waiting-for-key");
  assert.equal(h.store.directive().capture, false);
  report(true);
  const hold = h.store.directive();
  assert.equal(h.store.state().mode, "push-to-talk");
  assert.equal(hold.capture, true);
  report(false);
  assert.equal(h.store.state().mode, "waiting-for-key");
  assert.equal(h.store.directive().capture, false);
  assert.equal(h.store.releasedCapture()?.revision, hold.revision);
});

for (const durationUs of [329_999_999, 330_000_000]) {
  test(`daemon-directed shell release after ${durationUs} µs enforces the negotiated deadline`, t => {
    const h = harness({ config: { listeningMode: "push-to-talk" } });
    t.after(() => h.store.reset());
    const hello: VoiceListenerHello = { ...HELLO, backend: "fluidaudio", version: "4.2", configurableCapture: true };
    h.store.acceptHello(listenerId, hello);
    const pressedAtUs = h.hostNowUs();
    const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
    const down = { ...registration, pushToTalk: true, pushToTalkPressedAtHostUs: pressedAtUs };
    h.store.acceptShellReport({ ...down, reportedAtHostUs: pressedAtUs });
    const held = h.store.directive();
    assert.equal(held.capture, true);
    assert.equal(held.captureSeconds, 300);
    assert.equal(held.localHold, undefined);
    h.store.directiveServed(listenerId, held);

    // Keep both peers live throughout the hold, then deliver the dated key-up before the next timer callback.
    for (let elapsedMs = 10_000; elapsedMs < 330_000; elapsedMs += 10_000) {
      h.advance(10_000);
      h.store.acceptHello(listenerId, hello);
      h.store.acceptShellReport({ ...down, reportedAtHostUs: h.hostNowUs() });
    }
    const releasedAtUs = pressedAtUs + durationUs;
    h.elapseWithoutTimers((releasedAtUs - h.hostNowUs()) / 1000);
    assert.equal(h.hostNowUs(), releasedAtUs);
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: releasedAtUs, pushToTalkReleasedAtHostUs: releasedAtUs });
    assert.equal(h.store.state().mode, "waiting-for-key");
    const endMs = Math.floor(releasedAtUs / 1000);
    const record = h.store.releasedCapture(held.revision);
    const disposition = h.store.classifyUtterance(held.revision, undefined, Date.now(), { startUs: releasedAtUs - 1_000_000, endMs });
    if (durationUs === 329_999_999) {
      assert.deepEqual(record, { revision: held.revision, pressedAtUs, at: endMs });
      assert.deepEqual(disposition, { kind: "released", release: record });
    } else {
      assert.equal(record, undefined);
      assert.deepEqual(disposition, { kind: "rejected" });
    }
  });
}

test("a late listener hello invalidates a held shortcut before renewing the lease", t => {
  const h = harness({ config: { listeningMode: "push-to-talk" } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const session = h.store.state().pushToTalkSession!;
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } } };
  // The desktop is still live when the listener returns, before its timer gets to run.
  h.elapseWithoutTimers(VOICE_HELLO_LAPSE_MS - 1);
  const pressed = h.hostNowUs();
  const held = { ...registration, pushToTalkSession: session, pushToTalk: true, pushToTalkPressedAtHostUs: pressed };
  h.store.acceptShellReport({ ...held, reportedAtHostUs: pressed });
  assert.ok(h.store.directive().capture);
  h.elapseWithoutTimers(2);
  assert.ok(h.store.acceptHello(listenerId, HELLO).ok);
  assert.equal(h.store.directive().capture, false);
  h.store.acceptShellReport({ ...held, reportedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.directive().capture, false);
  const recovered = h.store.state().pushToTalkSession;
  assert.notEqual(recovered, session);
  h.advance(1);
  h.store.acceptShellReport({ ...registration, pushToTalkSession: recovered, reportedAtHostUs: h.hostNowUs(),
    pushToTalkReleasedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.state().mode, "waiting-for-key");
  h.advance(1);
  h.store.acceptShellReport({ ...held, pushToTalkSession: recovered, reportedAtHostUs: h.hostNowUs(),
    pushToTalkPressedAtHostUs: h.hostNowUs() });
  assert.ok(h.store.directive().capture);
});

function conversationBeforeLeaseExpiry(t: TestContext, question?: ReviewItem) {
  const speechDirectory = tempDir("voice-conversation-lease-");
  const h = harness({
    speechDirectory, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG, VOICE_CONVERSATION_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, async synthesize() { assert.fail("No announcement claims configured"); } },
    },
  });
  const { store } = h;
  t.after(() => { store.reset(); rmSync(speechDirectory, { recursive: true, force: true }); });
  const finch = mkSession({ id: "finch", name: "Finch", runtime: "sdk", state: "idle", task: null });
  const guest = question && mkSession({ id: "sdk:Steve", name: "Steve", runtime: "sdk", state: "idle", task: null });
  if (guest) {
    h.setConfig({ conversationRouting: true });
    store.useRoster(() => [rosterAgent("Steve")]);
  }
  store.connectConversation({
    registry: {
      getSession: id => id === finch.id ? finch : id === guest?.id ? guest : undefined,
      getTask: () => undefined, listResidentRuns: () => [],
      actionablePendingReviews: () => [], operatorReplyIdentity: () => "episode", subscribe: () => () => {},
    },
    questions: question && {
      forSession: id => id === question.sessionId ? [question] : [],
      privateAnnouncements: () => false, commit: () => assert.fail("Unexpected answer"),
    },
    operatorName: () => "Avery", retract() {}, submit: () => assert.fail("Unexpected turn"),
  });
  const { instance, proof } = fixtureVoiceSupervisor();
  store.speech.supervised(instance, "started", proof("started"));
  const hello: VoiceListenerHello = { ...HELLO, backend: "fluidaudio", version: "4.3", speech: { audio: true, systemVoices: [] } };
  const register = () => store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, reportedAtHostUs: h.hostNowUs(),
    pushToTalkSession: store.state().pushToTalkSession });
  assert.ok(store.acceptHello(listenerId, hello, instance).ok);
  register();
  const conversation = () => store.state().conversation!;
  const start = () => store.conversation!.change({ action: "start", sessionId: finch.id, generation: conversation().generation });
  assert.equal(start(), null);
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, finch.id);

  // Keep the shortcut and direct capture grant live across the listener's original deadline.
  const directive = store.directive();
  assert.ok(directive.localHold);
  store.directiveServed(listenerId, directive);
  h.elapseWithoutTimers(VOICE_HELLO_LAPSE_MS - 1);
  register();
  assert.deepEqual(conversation(), connected);
  const renew = (speechInstance = instance) => store.acceptHello(listenerId, hello, speechInstance);
  return { h, finch, instance, connected, conversation, start, renew };
}

test("a retained direct release lets a queued guest alert through once dictation closes on the same grant", t => {
  const question: ReviewItem = {
    ...requestInputReview({ question: "Which database should I use?", options: [{ label: "SQLite" }, { label: "Postgres" }] }),
    id: "guest-question", sessionId: "sdk:Steve", snoozable: true, status: "pending",
    response: null, createdAt: Date.now(), resolvedAt: null,
  };
  const { h, renew, instance } = conversationBeforeLeaseExpiry(t, question);
  const { store } = h;
  assert.ok(renew().ok);
  const grant = store.directive().localHold!.grant;
  const press = h.hostNowUs();
  store.noteDictation(listenerId, "1");
  h.advance(200);
  store.noteListenerOutcome(`${grant}:${press}`);
  assert.equal(classifyDirectHold(store, grant, press, h.hostNowUs()).kind, "released");
  const open = t.mock.method(store.speech, "open");
  store.conversation!.question(question, () => true, true);
  assert.equal(open.mock.callCount(), 0);
  store.noteDictation(listenerId, "0");
  assert.equal(store.directive().localHold?.grant, grant);
  assert.ok(store.releasedCapture(`${grant}:${press}`));
  assert.equal(open.mock.callCount(), 1);
  const alert = open.mock.calls[0]!.arguments[3] as AnnouncementJob;
  assert.equal(alert.render(), "Steve has a question.");
  assert.ok(store.playbackBlocked(alert.eventKey, instance, listenerId));
});

test("renewing the same listener and speech instance just before lease expiry preserves Finch and the conversation generation", t => {
  const { h, connected, conversation, renew } = conversationBeforeLeaseExpiry(t);
  assert.ok(renew().ok);
  assert.deepEqual(conversation(), connected);

  // Revalidate past the old deadline to prove the renewal extended the lease.
  h.advance(2);
  assert.deepEqual(h.store.publish().conversation, connected);
});

test("replacing the speech instance under the same live listener retires Finch until an explicit restart", t => {
  const { h, finch, instance, connected, conversation, start, renew } = conversationBeforeLeaseExpiry(t);
  const replacement = fixtureVoiceSupervisor();
  assert.notEqual(replacement.instance, instance);
  assert.equal(h.store.speech.supervised(replacement.instance, "started", replacement.proof("started")), "accepted");
  assert.deepEqual(conversation(), connected);

  // The original lease still has one millisecond left. Only the speech instance changes.
  assert.ok(renew(replacement.instance).ok);
  assert.ok(h.store.ownsCapture(listenerId));
  const idle = conversation();
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
  assert.equal(idle.unavailable, null);

  h.advance(2);
  assert.ok(renew(replacement.instance).ok);
  assert.deepEqual(conversation(), idle);
  assert.equal(start(), null);
  assert.equal(conversation().status, "connected");
  assert.equal(conversation().target?.sessionId, finch.id);
  assert.notEqual(conversation().generation, idle.generation);
});

for (const [when, pastExpiryMs] of [["exactly at", 0], ["one millisecond after", 1]] as const) {
  test(`renewing the same listener and speech instance ${when} lease expiry retires the conversation until an explicit restart`, t => {
    const { h, finch, connected, conversation, start, renew } = conversationBeforeLeaseExpiry(t);
    // The fixture stops one millisecond before the deadline. Renewal must detect expiry itself.
    h.elapseWithoutTimers(1 + pastExpiryMs);
    assert.ok(h.store.ownsCapture(listenerId));
    assert.ok(renew().ok);
    const idle = conversation();
    assert.equal(idle.status, "idle");
    assert.equal(idle.target, null);
    assert.notEqual(idle.generation, connected.generation);
    assert.equal(idle.unavailable, null);

    assert.equal(start(), null);
    assert.equal(conversation().status, "connected");
    assert.equal(conversation().target?.sessionId, finch.id);
    assert.notEqual(conversation().generation, idle.generation);
  });
}

test("a hold crossing its cutoff during publication schedules immediate capture revocation", t => {
  const h = harness({ config: { listeningMode: "push-to-talk" } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const pressed = h.hostNowUs();
  h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalk: true,
    pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: pressed, pushToTalkPressedAtHostUs: pressed });
  assert.ok(h.store.directive().capture);
  const cutoff = pressed + VOICE_LEGACY_HOLD_MS * 1000;
  let hostTime = cutoff - 1;
  t.mock.method(h.store, "hostNowUs", () => hostTime);
  h.store.onChange(() => { hostTime = cutoff + 1; });
  assert.equal(h.store.publish().mode, "push-to-talk");
  h.advance(1);
  assert.equal(h.published.at(-1)?.mode, "waiting-for-key");
  assert.equal(h.store.directive().capture, false);
  assert.equal(h.store.releasedCapture(), undefined);
});

for (const listeningMode of ["always-on", "push-to-talk"] as const) {
  test(`${listeningMode} expires a lost native key-up even with continuous desktop heartbeats`, () => {
    const h = harness({ config: { listeningMode } });
    h.store.acceptHello(listenerId, HELLO);
    const pressed = h.hostNowUs();
    const snapshot = { ...REPORT, callActive: true, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } }, pushToTalk: true,
      pushToTalkSession: h.store.state().pushToTalkSession, pushToTalkPressedAtHostUs: pressed };
    for (let seconds = 0; seconds < VOICE_LEGACY_HOLD_MS / 1000; seconds += 5) {
      h.store.acceptHello(listenerId, HELLO);
      h.store.acceptShellReport({ ...snapshot, reportedAtHostUs: h.hostNowUs() });
      assert.equal(h.store.directive().capture, true);
      h.advance(5000);
    }
    assert.equal(h.published.at(-1)?.mode, listeningMode === "always-on" ? "auto-muted" : "waiting-for-key");
    assert.equal(h.store.directive().capture, false);
    assert.equal(h.store.releasedCapture(), undefined);
    h.store.acceptShellReport({ ...snapshot, reportedAtHostUs: h.hostNowUs() });
    assert.equal(h.store.directive().capture, false);
    h.store.reset();
  });
}

test("with the flag off the state is off, whatever was heard", () => {
  const h = harness({ flags: new Set() });
  h.store.acceptHello(listenerId, HELLO);
  assert.deepEqual(h.store.state(), voiceStateOff());
  assert.equal(h.timers.length, 0, "nothing is scheduled while voice is off");
});

test("an unconfirmed hotkey publishes an expiry outcome and a new edit clears it", () => {
  const h = harness();
  h.setConfig({ hotkey: null });
  h.store.proposeHotkey("ctrl+j");
  h.advance(VOICE_SHELL_REPORT_LAPSE_MS - 1);
  assert.equal(h.store.state().pendingHotkey, "ctrl+j");
  h.advance(1);
  const expired = h.published.at(-1)!;
  assert.equal(expired.expiredHotkey, "ctrl+j");
  assert.equal(expired.configuredHotkey, null);
  assert.equal(expired.pendingHotkey, undefined);
  assert.equal(expired.pendingHotkeyId, undefined);
  h.store.acceptShellReport({ ...REPORT, reportedAtHostUs: h.hostNowUs(), registeredHotkey: "ctrl+j" });
  assert.equal(h.store.state().expiredHotkey, "ctrl+j", "late confirmation cannot revive an expired edit");
  h.store.proposeHotkey("ctrl+k");
  assert.equal(h.store.state().expiredHotkey, undefined);
  assert.equal(h.store.state().pendingHotkey, "ctrl+k");
});

test("mute replies and published modes share a revision ordered within one daemon", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  const initial = h.store.state().modeVersion;
  assert.ok(initial);
  h.store.acceptHello(listenerId, HELLO);
  assert.deepEqual(h.store.state().modeVersion, initial);
  for (const [index, muted] of [true, false].entries()) {
    h.setConfig({ muted });
    h.store.publish();
    const state = h.store.state();
    assert.equal(state.mode, muted ? "muted" : "listening");
    assert.deepEqual(state.modeVersion, { source: initial.source, revision: initial.revision + index + 1 });
    assert.deepEqual(state.modeVersion, h.published.at(-1)?.modeVersion);
  }
  const restarted = harness();
  restarted.store.acceptHello(listenerId, HELLO);
  assert.notEqual(restarted.store.state().modeVersion?.source, initial.source);
});

test("unavailable until a listener says hello; then listening; then unavailable once it lapses", () => {
  const h = harness();
  assert.deepEqual(h.store.state().reasons, ["listener"]);
  assert.equal(h.store.state().mode, "unavailable");

  h.store.acceptHello(listenerId, HELLO);
  assert.equal(h.store.state().mode, "listening");
  assert.deepEqual(h.store.state().capabilities.listener, { available: true, reason: null });
  assert.equal(h.published.at(-1)?.mode, "listening", "a hello publishes at once");

  h.advance(VOICE_HELLO_LAPSE_MS - 1);
  assert.equal(h.store.state().mode, "listening", "still inside the lapse");
  h.advance(1);
  assert.equal(h.published.at(-1)?.mode, "unavailable", "the lapse is published by its timer, with no request");
  assert.deepEqual(h.published.at(-1)?.reasons, ["listener"]);
  assert.equal(h.store.state().capabilities.listener, undefined, "no reading, so the capability is absent");
});

test("a hello saying no model is loaded, or the microphone denied, gives that reason", () => {
  const h = harness();
  h.store.acceptHello(listenerId, { ...HELLO, modelLoaded: false });
  assert.deepEqual(h.store.state().reasons, ["model"]);
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "denied" });
  assert.deepEqual(h.store.state().reasons, ["microphone"]);
});

test("a listener awaiting microphone access updates the stream even without a mode change", () => {
  const h = harness();
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "not-determined" });
  const waiting = h.store.state();
  assert.equal(waiting.listenerMicrophone, "not-determined");
  h.store.acceptHello(listenerId, HELLO);
  const granted = h.store.state();
  assert.equal(granted.listenerMicrophone, "granted");
  assert.equal(waiting.mode, granted.mode);
  assert.notEqual(canonicalVoiceState(waiting), canonicalVoiceState(granted));
});

test("a hello with an unknown major version is refused, and the state says why", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  const refused = h.store.acceptHello(listenerId, { ...HELLO, version: "1.0" });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.match(refused.reason, /protocol 1\.0/);
    assert.ok(refused.reason.includes(`Mission Control speaks ${VOICE_LISTENER_PROTOCOL_VERSION}`));
  }
  const state = h.store.state();
  assert.equal(state.mode, "unavailable", "the refused listener replaces the one heard before");
  assert.deepEqual(state.reasons, ["listener"]);
  assert.equal(state.capabilities.listener?.available, false);
  assert.match(state.capabilities.listener?.reason ?? "", /protocol 1\.0/);
  // A minor version is not compared.
  assert.equal(h.store.acceptHello(listenerId, { ...HELLO, version: "4.7.2" }).ok, true);
  assert.deepEqual(h.store.state().capabilities.listener, { available: true, reason: null });
  // And the refusal lapses like a hello.
  h.store.acceptHello(listenerId, { ...HELLO, version: "3.0" });
  h.advance(VOICE_HELLO_LAPSE_MS);
  assert.equal(h.store.state().capabilities.listener, undefined);
});

test("mute, a call with auto-mute, and push-to-talk come from the config and the shell report", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  h.setConfig({ muted: true });
  assert.equal(h.store.state().mode, "muted");
  h.setConfig({ muted: false });
  h.store.acceptShellReport({ ...REPORT, callActive: true });
  assert.equal(h.store.state().mode, "auto-muted");
  h.setConfig({ muted: true }); // a hotkey tap during the call
  assert.equal(h.store.state().mode, "muted");
  h.setConfig({ muted: false });
  assert.equal(h.store.state().mode, "auto-muted");
  h.store.acceptShellReport({ ...REPORT, callActive: true, pushToTalk: true, reportedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.state().mode, "push-to-talk");
  h.setConfig({ autoMuteDuringCalls: false });
  assert.equal(h.store.state().mode, "listening");
});

test("a dated key-down can authorize capture only for the lease remaining since observation", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  h.store.acceptShellReport({ ...REPORT, callActive: true });
  const down = { ...REPORT, callActive: true, pushToTalk: true };
  const nowUs = h.hostNowUs();
  h.store.acceptShellReport({ ...down, reportedAtHostUs: nowUs - VOICE_SHELL_REPORT_LAPSE_MS * 1000 });
  assert.equal(h.store.state().mode, "auto-muted");
  assert.equal(h.store.directive().capture, false);
  h.store.acceptShellReport({ ...down, reportedAtHostUs: nowUs - (VOICE_SHELL_REPORT_LAPSE_MS - 2000) * 1000 });
  assert.equal(h.store.state().mode, "push-to-talk");
  h.advance(1999);
  assert.equal(h.store.state().mode, "push-to-talk");
  h.advance(1);
  assert.equal(h.published.at(-1)?.mode, "listening");
});

test("a shell report's capabilities and hotkey error are copied, and lapse with it", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  assert.deepEqual(h.store.state().capabilities, { listener: { available: true, reason: null },
    "speech-output": { available: false, code: "speech_playback_unsupported", reason: "This listener cannot play speech." } });
  assert.equal(h.store.state().registeredHotkey, null);
  assert.equal(h.store.state().hotkeyError, null);
  h.store.acceptShellReport({
    ...REPORT,
    capabilities: {
      hotkey: { available: true, reason: null },
      "call-detection": { available: false, reason: "Needs macOS 14.2 or later." },
      // A capability this build does not know is dropped, not refused.
      "teleport": { available: true, reason: null },
    },
    registeredHotkey: "cmd+ctrl+alt+v",
    hotkeyError: { reason: "Another app owns ⌥Space.", chordInForce: "cmd+ctrl+alt+v" },
  });
  const state = h.store.state();
  assert.ok(voiceCapable(state, "hotkey"));
  assert.equal(state.registeredHotkey, "cmd+ctrl+alt+v");
  assert.equal(state.configuredHotkey, "cmd+ctrl+alt+v");
  h.setConfig({ hotkey: "ctrl+alt+k" });
  assert.equal(h.store.state().configuredHotkey, "ctrl+alt+k");
  assert.equal(h.store.state().registeredHotkey, "cmd+ctrl+alt+v");
  assert.notEqual(canonicalVoiceState(state), canonicalVoiceState(h.store.state()));
  assert.ok(!voiceCapable(state, "call-detection"));
  assert.equal(state.capabilities["call-detection"]?.reason, "Needs macOS 14.2 or later.");
  assert.equal(Object.hasOwn(state.capabilities, "teleport"), false);
  assert.deepEqual(state.hotkeyError, { reason: "Another app owns ⌥Space.", chordInForce: "cmd+ctrl+alt+v" });

  h.advance(VOICE_SHELL_REPORT_LAPSE_MS);
  assert.equal(h.published.at(-1)?.capabilities.hotkey, undefined, "the lapse is published");
  assert.equal(h.store.state().registeredHotkey, null);
  assert.equal(h.store.state().hotkeyError, null);
  assert.equal(h.store.state().mode, "listening", "the hello has not lapsed yet");
});

test("a shell report cannot claim the listener: that capability is the daemon's own reading", () => {
  const h = harness();
  h.store.acceptShellReport({ ...REPORT, capabilities: { listener: { available: true, reason: null }, tray: { available: true, reason: null } } });
  let state = h.store.state();
  assert.deepEqual(state.reasons, ["listener"], "no hello, so no listener");
  assert.equal(state.capabilities.listener, undefined, "the shell's claim is dropped, not copied");
  assert.equal(voiceCapable(state, "listener"), false);
  assert.deepEqual(state.capabilities.tray, { available: true, reason: null }, "its other capabilities still come through");
  // A shell saying it is unavailable does not override a live hello either.
  h.store.acceptHello(listenerId, HELLO);
  h.store.acceptShellReport({ ...REPORT, capabilities: { listener: { available: false, reason: "shell says no" } } });
  state = h.store.state();
  assert.deepEqual(state.capabilities.listener, { available: true, reason: null });
  assert.equal(state.mode, "listening");
});

test("a lapsing shell report ends a call's auto-mute at the 15 second boundary, and the timer publishes it", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  h.store.acceptShellReport({ ...REPORT, callActive: true });
  assert.equal(h.store.state().mode, "auto-muted");
  assert.equal(h.published.at(-1)?.mode, "auto-muted", "the report publishes at once");
  const before = h.published.length;
  h.advance(VOICE_SHELL_REPORT_LAPSE_MS - 1);
  assert.equal(h.store.state().mode, "auto-muted", "still muted one millisecond before the boundary");
  assert.equal(h.published.length, before, "nothing is published before it");
  h.advance(1);
  assert.equal(h.published.at(-1)?.mode, "listening", "the lapse timer publishes the change, with no request");
  assert.equal(h.published.length, before + 1);
  assert.equal(h.store.state().mode, "listening", "at the boundary the call is no longer known");
});

test("a shell report saying the microphone is denied makes voice unavailable", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  h.store.acceptShellReport({ ...REPORT, microphone: "denied" });
  assert.deepEqual(h.store.state().reasons, ["microphone"]);
  assert.equal(h.store.state().capabilities.microphone?.reason, "denied");
  h.advance(VOICE_SHELL_REPORT_LAPSE_MS);
  assert.equal(h.store.state().capabilities.microphone, undefined);
  assert.equal(h.store.state().mode, "listening");
});

test("with no model manager the model reads as nothing known, and the roster is empty until Phase 2", () => {
  const h = harness();
  h.store.acceptHello(listenerId, HELLO);
  assert.deepEqual(h.store.state().model, VOICE_MODEL_STATE_NONE);
  assert.deepEqual(h.store.state().roster, []);
});

test("the microphone reading is the newest report's, and a live denial from either source wins", () => {
  const h = harness();
  assert.equal(h.store.microphoneReading(), null, "nothing has reported yet");
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "granted" });
  assert.deepEqual(h.store.microphoneReading(), { permission: "granted", source: "listener" });
  h.advance(1000);
  h.store.acceptShellReport(VoiceShellReportSchema.parse({ microphone: "not-determined" }));
  assert.deepEqual(h.store.microphoneReading(), { permission: "not-determined", source: "shell" }, "the newer reading");
  h.advance(1000);
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "denied" });
  h.advance(1000);
  h.store.acceptShellReport(VoiceShellReportSchema.parse({ microphone: "granted" }));
  assert.deepEqual(h.store.microphoneReading(), { permission: "denied", source: "listener" }, "a live denial wins");
  h.store.acceptShellReport(VoiceShellReportSchema.parse({}));
  assert.deepEqual(h.store.microphoneReading(), { permission: "denied", source: "listener" }, "a report with no permission says nothing");
});

test("a lapsed denial with nothing newer still stands: a listener stopping does not change macOS's answer", () => {
  const h = harness();
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "denied" });
  h.advance(VOICE_HELLO_LAPSE_MS * 2);
  assert.deepEqual(h.store.microphoneReading(), { permission: "denied", source: "listener" });
});

test("a lapsed denial gives way to a newer grant from the other source, so Check again can clear it", () => {
  // The desktop app reports denied. The operator allows Mission Control in System Settings and
  // quits the app, and a listener then reports granted.
  const h = harness();
  h.store.acceptShellReport(VoiceShellReportSchema.parse({ microphone: "denied" }));
  h.advance(1000);
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "granted" });
  assert.deepEqual(h.store.microphoneReading(), { permission: "denied", source: "shell" }, "while the app's report is live it still wins");
  h.advance(VOICE_SHELL_REPORT_LAPSE_MS);
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "granted" });
  assert.deepEqual(h.store.microphoneReading(), { permission: "granted", source: "listener" }, "once it lapses the newer grant counts");
  assert.deepEqual(voiceMicrophoneSetupStatus(h.store.microphoneReading()), {
    state: "satisfied", evidence: "Allowed, as the voice listener reports",
  });
});

test("a shell's microphone denial wins over a later listener grant", () => {
  // The reverse of the order above: the desktop app says denied first, then a listener says
  // granted. The newer reading does not override a denial; the Setup row still reports the shell's.
  const h = harness();
  h.store.acceptShellReport(VoiceShellReportSchema.parse({ microphone: "denied" }));
  h.advance(1000);
  h.store.acceptHello(listenerId, { ...HELLO, microphone: "granted" });
  assert.deepEqual(h.store.microphoneReading(), { permission: "denied", source: "shell" });
  assert.deepEqual(voiceMicrophoneSetupStatus(h.store.microphoneReading()), {
    state: "needs-setup",
    why: "macOS denied the microphone to Mission Control.",
    evidence: "As the desktop app reports",
  });
});

test("the listener's devices are offered only while its hello is live", () => {
  const h = harness();
  assert.equal(h.store.listenerDevices(), null);
  const devices = [{ id: "usb-1", name: "Desk microphone", builtIn: false }];
  h.store.acceptHello(listenerId, { ...HELLO, devices });
  assert.deepEqual(h.store.listenerDevices(), devices);
  h.advance(VOICE_HELLO_LAPSE_MS);
  assert.equal(h.store.listenerDevices(), null);
});

test("canonicalVoiceState ignores key order and nothing else", () => {
  const a: VoiceState = {
    ...voiceStateOff(), mode: "listening",
    capabilities: { tray: { available: true, reason: null }, hotkey: { available: false, reason: "x" } },
  };
  const b: VoiceState = { ...a, capabilities: { hotkey: { available: false, reason: "x" }, tray: { available: true, reason: null } } };
  assert.equal(canonicalVoiceState(a), canonicalVoiceState(b));
  assert.notEqual(canonicalVoiceState(a), canonicalVoiceState({ ...a, mode: "muted" }));
  const listener = { available: false, reason: "Listener unavailable." };
  assert.notEqual(
    canonicalVoiceState({ ...a, capabilities: { listener } }),
    canonicalVoiceState({ ...a, capabilities: { listener: { ...listener, code: "speech_stop_unconfirmed" } } }),
  );
});

test("speech output belongs to the daemon and needs a supervised, capable listener and a ready voice", t => {
  const speechDirectory = tempDir("voice-supervised-output-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  const speech = { audio: true, systemVoices: [{ id: "speaker", name: "Speaker", language: "en-US", quality: "premium" as const }] };
  const capability = () => h.store.state().capabilities["speech-output"];
  h.store.acceptShellReport({ ...REPORT, capabilities: { "speech-output": { available: true, reason: null } } });
  assert.match(capability()?.reason ?? "", /No listener/);
  h.store.acceptHello(listenerId, HELLO);
  assert.match(capability()?.reason ?? "", /cannot play/);
  assert.equal(capability()?.code, "speech_playback_unsupported");
  h.store.acceptHello(listenerId, { ...HELLO, speech }, instance);
  assert.match(capability()?.reason ?? "", /not started by a supervisor/);
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.deepEqual(capability(), { available: true, reason: null });
  h.store.acceptHello(listenerId, { ...HELLO, speech: { ...speech, systemVoices: [] } }, instance);
  assert.match(capability()?.reason ?? "", /No voice is ready/);
  assert.equal(capability()?.code, "speech_voice_unavailable");
  h.store.acceptHello(listenerId, { ...HELLO, speech: { audio: false, systemVoices: [] } }, instance);
  assert.equal(capability()?.code, "speech_playback_unsupported");
  h.store.acceptHello(listenerId, { ...HELLO, speech }, instance);
  h.setConfig({ speech: { ...VOICE_CONFIG_DEFAULTS.speech, playback: false } });
  assert.deepEqual(capability(), { available: false, code: "speech_playback_off", reason: "Spoken replies are off." });
  assert.equal(h.store.state().speech.voice, null, "no voice is offered while spoken replies are off");
  assert.deepEqual(h.store.state().speech.catalog.system.map(v => v.id), ["speaker"], "the picker still lists the listener's voices");
  h.setConfig({ speech: VOICE_CONFIG_DEFAULTS.speech });
  assert.deepEqual(capability(), { available: true, reason: null });
  assert.equal(JSON.stringify(h.published).includes(instance), false);
});

test("live transcript is ephemeral, grant-bound and replaces partial hypotheses before addressing", t => {
  const speechDirectory = tempDir("transcript-voice-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const sample = { phase: "words" as const, onset: 1, text: "some unfinished words" };
  assert.equal(h.store.reportTranscript("other", revision, sample), false);
  assert.equal(h.store.reportTranscript(listenerId, revision, sample), true);
  assert.equal(h.store.state().transcript?.text, sample.text);
  h.store.reportTranscript(listenerId, revision, { ...sample, text: "the final words", final: true });
  h.store.reportTranscript(listenerId, revision, sample);
  assert.equal(h.store.state().transcript?.text, "the final words");
  h.setConfig({ transcriptWords: 4 });
  h.store.reportTranscript(listenerId, revision, { ...sample, onset: 2, text: "from another phrase" });
  assert.equal(h.store.state().transcript?.text, "words from another phrase");
  for (let i = 0; i < 2; i++) {
    h.store.reportTranscript(listenerId, revision, { phase: "ready" });
    assert.equal(h.store.state().transcript?.phase, "ready");
    assert.equal(h.store.state().transcript?.text, "words from another phrase");
    h.advance(800);
  }
  h.advance(6100);
  assert.equal(h.store.state().transcript, undefined);
  h.store.reportTranscript(listenerId, revision, sample);
  assert.equal(h.store.state().transcript, undefined, "a late partial for the finalized onset cannot revive the expired overlay");
  h.store.reportTranscript(listenerId, revision, { ...sample, onset: 3, text: "new phrase" });
  assert.equal(h.store.state().transcript?.text, "new phrase");
  h.setConfig({ inputDevice: "system-default" });
  assert.equal(h.store.publish().transcript, undefined, "the input switch clears the overlay in the published frame");
  h.setConfig({ muted: true });
  h.store.publish();
  h.setConfig({ muted: false });
  assert.equal(h.store.reportTranscript(listenerId, revision, sample), false);
  h.store.reset();
});

test("in Push-to-talk each hold's live transcript is its own, survives a pause and clears at key-up", t => {
  const speechDirectory = tempDir("transcript-hold-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.advance(1);
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  const press = () => report({ pushToTalk: true, pushToTalkPressedAtHostUs: h.hostNowUs() + 1 });
  const words = (revision: string, onset: number, text: string) =>
    h.store.reportTranscript(listenerId, revision, { phase: "words", onset, text });
  report();
  press();
  const first = h.store.directive();
  assert.ok(first.capture);
  // The listener names a whole hold by its first onset, so words after a pause extend the same text.
  assert.equal(words(first.revision, 1, "Steve, check the build."), true);
  h.advance(3500);
  assert.equal(words(first.revision, 1, "Steve, check the build. Then, bagel, run the tests"), true);
  assert.equal(h.store.state().transcript?.text, "Steve, check the build. Then, bagel, run the tests");
  report({ pushToTalkReleasedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.state().mode, "waiting-for-key");
  assert.equal(h.store.state().transcript, undefined, "key-up clears the hold's words");
  assert.equal(words(first.revision, 1, "late words"), false, "a released hold cannot write to the overlay");
  press();
  const second = h.store.directive();
  assert.notEqual(second.revision, first.revision);
  assert.equal(h.store.state().transcript, undefined, "a new hold starts with nothing on screen");
  assert.equal(words(first.revision, 1, "late words"), false, "nor can the previous hold write into the new one");
  assert.equal(words(second.revision, 2, "Carol, give me a report"), true);
  assert.equal(h.store.state().transcript?.text, "Carol, give me a report");
});

test("only new recognized words move the live transcript's five-second deadline", t => {
  const speechDirectory = tempDir("transcript-deadline-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (sample: TranscriptSample) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, sample), true);
  const first = { phase: "words" as const, onset: 1, text: "start here" };
  const extended = { ...first, text: "start here now" };
  send({ phase: "ready" });
  send({ phase: "audio", onset: 1 });
  assert.equal(h.store.state().transcript?.text, "");
  send(first);
  h.advance(4999);
  assert.equal(h.store.state().transcript?.text, first.text);
  send(extended);
  h.advance(4999);
  send(extended);
  send({ phase: "ready" });
  send({ phase: "audio", onset: 1 });
  send({ ...extended, text: "..." });
  assert.equal(h.store.state().transcript?.text, extended.text);
  h.advance(1);
  assert.equal(h.published.at(-1)?.mode, "listening");
  assert.equal(h.published.at(-1)?.transcript, undefined);
  send({ ...extended, text: "start" });
  send({ ...extended, text: "..." });
  send(extended);
  assert.equal(h.store.state().transcript, undefined);
  send({ phase: "audio", onset: 2 });
  send({ ...extended, text: "Start here now please.", final: true });
  assert.equal(h.store.state().transcript?.text, "");
  send({ ...extended, onset: 2 });
  assert.equal(h.store.state().transcript?.text, extended.text, "the same words in a new utterance count");
  h.advance(4999);
  send({ ...extended, onset: 2, final: true });
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
});

test("alternating live transcript hypotheses cannot extend or reopen the same onset", t => {
  const speechDirectory = tempDir("transcript-revisions-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (text: string, final?: true) => {
    assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset: 1, text, final }), true);
  };
  send("turn on");
  h.advance(4000);
  send("turn off");
  h.advance(4999);
  send("turn on");
  assert.equal(h.store.state().transcript?.text, "turn on");
  h.advance(1);
  assert.equal(h.store.state().transcript, undefined);
  for (const revision of ["turn off", "turn on", "Off."]) {
    send(revision);
    assert.equal(h.store.state().transcript, undefined);
  }
  send("turn on the light");
  assert.equal(h.store.state().transcript?.text, "turn on the light");
  h.advance(5000);
  send("turn off", true);
  assert.equal(h.store.state().transcript, undefined);
});

test("reordering live transcript words preserves the deadline, but another occurrence counts", t => {
  const speechDirectory = tempDir("transcript-reorder-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (text: string) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset: 1, text }), true);

  send("turn on");
  h.advance(4999);
  send("on turn");
  assert.equal(h.store.state().transcript?.text, "on turn");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
  send("on turn on");
  assert.equal(h.store.state().transcript?.text, "on turn on");
});

test("inline punctuation revisions cannot extend or reopen a live transcript", t => {
  const speechDirectory = tempDir("transcript-punctuation-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (text: string) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset: 1, text }), true);

  send("U.S.");
  h.advance(4999);
  send("US");
  assert.equal(h.store.state().transcript?.text, "US");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
  send("U.S.");
  assert.equal(h.store.state().transcript, undefined);
  send("US policy");
  assert.equal(h.store.state().transcript?.text, "US policy");
});

test("delayed finals from expired onsets cannot reopen or extend the live transcript", t => {
  const speechDirectory = tempDir("transcript-delayed-final-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (sample: TranscriptSample) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, sample), true);

  send({ phase: "audio", onset: 1 }); // Its first word result will be a late final.
  send({ phase: "words", onset: 2, text: "turn on" });
  h.advance(5000);
  send({ phase: "audio", onset: 3 });
  send({ phase: "words", onset: 1, text: "earlier speech", final: true });
  assert.equal(h.store.state().transcript?.text, "");
  send({ phase: "words", onset: 3, text: "new speech" });
  h.advance(4999);
  send({ phase: "words", onset: 2, text: "turn on the light", final: true });
  assert.equal(h.store.state().transcript?.text, "new speech");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
  send({ phase: "audio", onset: 4 });
  h.advance(4999);
  send({ phase: "audio", onset: 4 }); // Audio heartbeats cannot renew this onset.
  h.advance(1);
  send({ phase: "audio", onset: 5 });
  send({ phase: "words", onset: 4, text: "another delayed final", final: true });
  assert.equal(h.store.state().transcript?.text, "");
  send({ phase: "words", onset: 5, text: "current words" });
  h.advance(5000);
  send({ phase: "words", onset: 5, text: "...", final: true });
  send({ phase: "words", onset: 5, text: "delayed partial" });
  assert.equal(h.store.state().transcript, undefined);
});

test("a recent final-only onset shows the live transcript after the next audio onset", t => {
  const speechDirectory = tempDir("transcript-final-only-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (sample: TranscriptSample) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, sample), true);

  send({ phase: "audio", onset: 1 });
  h.advance(4999);
  send({ phase: "audio", onset: 2 });
  send({ phase: "words", onset: 1, text: "short phrase", final: true });
  assert.equal(h.store.state().transcript?.text, "short phrase");
  h.advance(4999);
  assert.equal(h.store.state().transcript?.text, "short phrase");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
});

for (const [kind, text] of [["empty", ""], ["punctuation-only", "..."]] as const) {
  test(`a same-onset ${kind} final preserves live words until their original deadline`, t => {
    const speechDirectory = tempDir("transcript-wordless-");
    t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
    const h = harness({ speechDirectory });
    t.after(() => h.store.reset());
    h.store.acceptHello(listenerId, HELLO);
    const { revision } = h.store.directive();
    const send = (text: string, final?: true) =>
      assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset: 1, text, final }), true);
    send("hello");
    h.advance(1000);
    send(text, true);
    send("late revision");
    assert.equal(h.store.state().transcript?.text, "hello");
    h.advance(3999);
    assert.equal(h.store.state().transcript?.text, "hello");
    h.advance(1);
    assert.equal(h.published.at(-1)?.transcript, undefined);
    send(text, true);
    assert.equal(h.store.state().transcript, undefined);
  });
}

test("a newer wordless final preserves earlier live transcript text until its deadline", t => {
  const speechDirectory = tempDir("transcript-wordless-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (onset: number, text: string, final?: true) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset, text, final }), true);
  send(1, "hello");
  h.advance(4999);
  send(2, "...", true);
  send(2, "late partial");
  assert.equal(h.store.state().transcript?.text, "hello");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
  send(3, "hello");
  send(4, "goodbye", true);
  assert.equal(h.store.state().transcript?.text, "goodbye");
});

test("an expired latest onset's final cannot revive the live transcript", t => {
  const speechDirectory = tempDir("transcript-latest-final-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const { revision } = h.store.directive();
  const send = (onset: number, text: string, final?: true) =>
    assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "words", onset, text, final }), true);
  send(1, "hello");
  h.advance(5000);
  send(1, "hello there", true);
  assert.equal(h.store.state().transcript, undefined);
  assert.equal(h.store.reportTranscript(listenerId, revision, { phase: "audio", onset: 2 }), true);
  h.advance(6000); // A long utterance can finish before its first words are recognized.
  send(2, "new phrase", true);
  assert.equal(h.store.state().transcript?.text, "new phrase");
  h.advance(4999);
  assert.equal(h.store.state().transcript?.text, "new phrase");
  h.advance(1);
  assert.equal(h.published.at(-1)?.transcript, undefined);
});

test("the first-preview hold reaches an Always-on directive only with its flag, as a live edit of the same capture", t => {
  const speechDirectory = tempDir("preview-hold-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const off = h.store.directive();
  assert.ok(off.capture && off.captureRevision);
  assert.equal("firstPreviewVoicedMs" in off, false, "flag off: the directive is exactly what it was before the hold existed");

  h.flags.add(VOICE_FIRST_PREVIEW_HOLD_FLAG);
  const on = h.store.directive();
  assert.equal(on.firstPreviewVoicedMs, VOICE_FIRST_PREVIEW_VOICED_MS);
  assert.equal(on.firstPreviewVoicedMs, 300);
  assert.notEqual(on.revision, off.revision, "turning the preview on wakes the listener's long poll");
  assert.equal(on.captureRevision, off.captureRevision, "and keeps the open microphone's grant");
  assert.equal(on.separator, off.separator);
  assert.equal(on.endOfSpeechMs, off.endOfSpeechMs);
  assert.equal(h.store.directive(), on, "an unchanged state reissues the same directive");

  h.flags.delete(VOICE_FIRST_PREVIEW_HOLD_FLAG);
  const again = h.store.directive();
  assert.equal("firstPreviewVoicedMs" in again, false);
  assert.equal(again.captureRevision, off.captureRevision);
  assert.deepEqual({ ...again, revision: off.revision }, off, "turning it off restores the flag-off directive");
});

test("custom words reach only a listener that boosts them, with their preview on, as a live edit of the same capture", t => {
  const speechDirectory = tempDir("custom-words-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const customWords = [{ word: "kubectl", heardAs: ["cube control"], boost: "strong" as const }];
  const h = harness({ speechDirectory, config: { customWords } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, { ...HELLO, boostsVocabulary: true });
  const off = h.store.directive();
  assert.ok(off.capture && off.captureRevision);
  assert.equal("vocabulary" in off, false, "preview off: the directive is exactly what it was before custom words");

  h.flags.add(VOICE_CUSTOM_WORDS_FLAG);
  const on = h.store.directive();
  assert.deepEqual(on.vocabulary, customWords);
  assert.notEqual(on.revision, off.revision, "the listener's long poll wakes");
  assert.equal(on.captureRevision, off.captureRevision, "and keeps the open microphone's grant");
  assert.equal(h.store.directive(), on, "an unchanged list reissues the same directive");

  const edited = [...customWords, { word: "MySQL", heardAs: ["my sequel"], boost: "gentle" as const }];
  h.setConfig({ customWords: edited });
  const next = h.store.directive();
  assert.deepEqual(next.vocabulary, edited);
  assert.equal(next.captureRevision, off.captureRevision);

  h.setConfig({ customWords: [] });
  assert.equal("vocabulary" in h.store.directive(), false, "an empty list sends nothing");
  h.setConfig({ customWords });
  // A listener whose hello does not say it boosts, like an older one, gets the directive it always got.
  h.store.acceptHello(listenerId, HELLO);
  assert.equal("vocabulary" in h.store.directive(), false);
});

test("the default Sidekick custom word reaches a boosting listener only while voice-custom-words is on", t => {
  const speechDirectory = tempDir("custom-words-default-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, { ...HELLO, boostsVocabulary: true });
  assert.equal("vocabulary" in h.store.directive(), false, "preview off: default Sidekick word is not sent");

  h.flags.add(VOICE_CUSTOM_WORDS_FLAG);
  assert.deepEqual(h.store.directive().vocabulary, [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }]);
});

test("a Push-to-talk hold never carries the first-preview hold", t => {
  const speechDirectory = tempDir("preview-hold-ptt-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" }, flags: new Set([...ALL_FLAGS, VOICE_FIRST_PREVIEW_HOLD_FLAG]) });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.advance(1);
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: h.hostNowUs() + 1 });
  const hold = h.store.directive();
  assert.ok(hold.capture);
  assert.equal(hold.firstPreviewVoicedMs, undefined);
});

test("only capable FluidAudio listeners receive capture limits and edits revoke the old grant", t => {
  const h = harness({ config: { backend: "auto", muted: false, listeningMode: "always-on" } });
  t.after(() => h.store.reset());
  for (const [backend, version] of [["sherpa-onnx", "4.2"], ["fluidaudio", "4.1"]] as const) {
    assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend, version, configurableCapture: true }).ok);
    const directive = h.store.directive();
    assert.equal(directive.capture, true);
    assert.equal(Object.hasOwn(directive, "captureSeconds"), false, `${backend} ${version} directive`);
    assert.equal(Object.hasOwn(h.store.state(), "holdLimitMs"), false, `${backend} ${version} shell state`);
  }
  const hello = { ...HELLO, backend: "fluidaudio" as const, version: "4.2" };
  assert.ok(h.store.acceptHello(listenerId, hello).ok);
  assert.equal(h.store.directive().captureSeconds, undefined);
  assert.equal(h.store.routingState().captureSeconds, 60);
  assert.ok(h.store.acceptHello(listenerId, { ...hello, configurableCapture: true }).ok);
  const before = h.store.directive();
  h.store.directiveServed(listenerId, before);
  const classify = (revision: string) => h.store.classifyUtterance(revision, undefined, Date.now(), { endMs: h.hostNowUs() / 1000 }).kind;
  assert.equal(classify(before.captureRevision!), "current");
  assert.equal(before.captureSeconds, 300);
  assert.equal(h.store.state().holdLimitMs, VOICE_MAX_HOLD_MS);
  h.setConfig({ captureSeconds: 120 });
  const after = h.store.directive();
  assert.equal(after.captureSeconds, 120);
  h.store.directiveServed(listenerId, after);
  assert.equal(classify(before.captureRevision!), "rejected");
  assert.equal(classify(after.captureRevision!), "current");
  assert.equal(h.store.routingState().captureSeconds, 120);
});

for (const version of ["4.2", "4.3"]) {
  test(`FluidAudio ${version} can use daemon-directed capture after switching from muted Always-on to Push-to-talk`, t => {
    const h = harness({ config: { backend: "fluidaudio", listeningMode: "always-on", muted: true },
      flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG]) });
    t.after(() => h.store.reset());
    assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version }).ok);
    assert.equal(h.store.state().mode, "muted");
    h.setConfig({ listeningMode: "push-to-talk" });
    const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
    const idle = h.store.directive();
    assert.equal(h.store.state().mode, "waiting-for-key");
    assert.equal(!!idle.localHold, version === "4.3");
    assert.equal(idle.capture, false);

    h.advance(1);
    const press = h.hostNowUs();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press });
    const held = h.store.directive();
    assert.equal(held.localHold, undefined);
    assert.equal(held.capture, true);

    h.advance(1);
    const release = h.hostNowUs();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: release, pushToTalkReleasedAtHostUs: release });
    const released = h.store.directive();
    assert.equal(!!released.localHold, version === "4.3");
    const disposition = h.store.classifyUtterance(held.revision, undefined, Date.now(),
      { startUs: press, endMs: Math.floor(release / 1000) });
    assert.equal(disposition.kind, "released");
    assert.equal(released.capture, false);
    assert.equal(h.store.releasedCapture()?.revision, held.revision);
    h.setConfig({ listeningMode: "always-on" });
    assert.equal(h.store.state().mode, "muted");
  });
}

// Settings saves call auto-mute in either mode, and only Always-on uses it.
// A direct hold during a call must capture exactly as a daemon-directed hold does.
for (const autoMuteDuringCalls of [true, false]) {
  test(`a call keeps the direct grant and captures the hold in dedicated Push-to-talk with auto-mute ${autoMuteDuringCalls ? "on" : "off"} saved`, t => {
    const h = harness({ config: { backend: "fluidaudio", listeningMode: "push-to-talk", muted: false, autoMuteDuringCalls },
      flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG]) });
    t.after(() => h.store.reset());
    assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" }).ok);
    const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey, pushToTalkSession: h.store.state().pushToTalkSession,
      capabilities: { hotkey: { available: true, reason: null }, "call-detection": { available: true, reason: null } } };
    const report = (patch: Partial<VoiceShellReport> = {}) => {
      h.advance(1);
      h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs(), ...patch });
      return h.store.directive();
    };
    const armed = report();
    assert.ok(armed.localHold);
    h.store.directiveServed(listenerId, armed);

    const duringCall = report({ callActive: true });
    assert.deepEqual(duringCall.localHold, armed.localHold, "a call does not withdraw the armed grant");
    assert.equal(duringCall.capture, false, "the microphone stays closed between holds");
    const press = h.hostNowUs() + 1;
    const pressed = report({ callActive: true, pushToTalk: true, pushToTalkPressedAtHostUs: press });
    assert.equal(h.store.state().mode, "push-to-talk");
    assert.deepEqual(pressed.localHold, armed.localHold);
    assert.equal(pressed.capture, true, "the hold captures during the call");
    assert.equal(pressed.revision, `${armed.localHold.grant}:${press}`);
    assert.equal(h.store.state().pushToTalkBlocked, undefined, "the indicator may say Listening while held");
    report({ callActive: true, pushToTalkReleasedAtHostUs: h.hostNowUs() + 1 });

    const cleared = report({ callActive: false });
    assert.ok(cleared.localHold);
    assert.equal(cleared.capture, false);
    assert.deepEqual(cleared.localHold, armed.localHold, "the call ending does not reissue the grant");
  });
}

function classifyDirectHold(store: VoiceStateStore, grant: string, pressUs: number, releaseUs: number, endMs = Math.floor(releaseUs / 1000)) {
  return store.classifyUtterance(`${grant}:${pressUs}`, releaseUs, Date.now(), { startUs: pressUs, endMs });
}

test("direct holds require a served grant, reject pre-grant presses and consume one release even with both shell edges delayed", t => {
  const speechDirectory = tempDir("voice-local-hold-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
  h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, reportedAtHostUs: h.hostNowUs(),
    pushToTalkSession: h.store.state().pushToTalkSession });
  const armed = h.store.directive();
  assert.equal(armed.capture, false);
  assert.ok(armed.localHold);
  h.advance(1);
  const press = h.hostNowUs(); // Serve the grant at this timestamp, after creating the directive.
  const grant = armed.localHold.grant;
  const revision = `${grant}:${press}`;
  assert.equal(classifyDirectHold(h.store, grant, press - 1, press).kind, "rejected", "grant has not been served");
  h.store.directiveServed(listenerId, armed);
  h.advance(8000);
  const release = h.hostNowUs();
  assert.equal(classifyDirectHold(h.store, grant, press - 1, release).kind, "rejected", "one microsecond before issuance");
  assert.equal(classifyDirectHold(h.store, grant, press, release + 1).kind, "rejected");
  const recorded = { revision, pressedAtUs: press, at: release / 1000 };
  assert.deepEqual(classifyDirectHold(h.store, grant, press, release, recorded.at + 1), { kind: "cutoff", release: recorded });
  assert.deepEqual(classifyDirectHold(h.store, grant, press, release), { kind: "released", release: recorded }, "exactly at issuance");
  assert.deepEqual(h.store.releasedCapture(revision), recorded);
  assert.equal(classifyDirectHold(h.store, grant, press, release).kind, "rejected");
  h.flags.delete(VOICE_LOCAL_HOLDS_FLAG);
  assert.equal(h.store.directive().localHold, undefined);
  h.flags.add(VOICE_LOCAL_HOLDS_FLAG);
  assert.notEqual(h.store.directive().localHold?.grant, armed.localHold.grant);
  h.flags.delete("voice-local-holds");
  assert.equal(h.store.directive().localHold, undefined);
  assert.equal(h.store.releasedCapture(revision), undefined);
});

for (const configurable of [false, true]) test(`direct release enforces the ${configurable ? 330 : 120}-second peer deadline and revoked grants`, t => {
  const speechDirectory = tempDir("voice-release-bounds-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
  t.after(() => h.store.reset());
  const renew = () => h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3", ...(configurable && { configurableCapture: true }) });
  const report = (patch: Partial<VoiceShellReport> = {}) => h.store.acceptShellReport({ ...REPORT,
    registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey, capabilities: { hotkey: { available: true, reason: null } },
    reportedAtHostUs: h.hostNowUs(), pushToTalkSession: h.store.state().pushToTalkSession, ...patch });
  renew();
  report();
  const serveGrant = () => {
    const directive = h.store.directive();
    assert.ok(directive.localHold);
    h.store.directiveServed(listenerId, directive);
    return directive.localHold.grant;
  };
  let grant = serveGrant();
  const classify = (press: number, release: number) => classifyDirectHold(h.store, grant, press, release).kind;
  const limit = (configurable ? VOICE_MAX_HOLD_MS : 120_000) * 1000;
  assert.equal(h.store.state().holdLimitMs, configurable ? limit / 1000 : undefined);
  assert.equal(h.store.directive().localHold?.holdLimitMs, h.store.state().holdLimitMs);
  const advanceHoldLimit = () => {
    for (let elapsed = 0; elapsed < limit / 1000; elapsed += 5000) {
      h.advance(5000);
      renew();
      report();
    }
  };
  let press = h.hostNowUs();
  advanceHoldLimit();
  h.advance(1);
  for (const duration of [limit, limit + 1]) assert.equal(classify(press, press + duration), "rejected");
  assert.equal(classify(press, press + limit - 1), "released");
  press = h.hostNowUs();
  h.advance(2);
  advanceHoldLimit();
  const now = h.hostNowUs();
  for (const age of [limit, limit + 1]) assert.equal(classify(press, now - age), "rejected");
  assert.equal(classify(press, now - limit + 1), "released");

  if (configurable) {
    const revision = `${grant}:${press}`;
    assert.ok(h.store.releasedCapture(revision));
    h.setConfig({ captureSeconds: 120 });
    h.store.directive();
    assert.equal(h.store.releasedCapture(revision), undefined);
  } else {
    h.flags.delete(VOICE_LOCAL_HOLDS_FLAG);
    assert.equal(h.store.directive().localHold, undefined);
    h.flags.add(VOICE_LOCAL_HOLDS_FLAG);
  }
  const replacement = serveGrant();
  assert.notEqual(replacement, grant);
  h.advance(1);
  press = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press });
  h.advance(2);
  const release = h.hostNowUs() - 2;
  report({ pushToTalkReleasedAtHostUs: release });
  assert.equal(classify(press, release), "rejected", "revoked grant");
  grant = replacement;
  assert.equal(classify(press, release - 1), "rejected", "different physical release in the same millisecond");
  assert.equal(classify(press, release), "released", "rejections did not consume the hold");
});

function shellHoldFixture(t: TestContext) {
  const speechDirectory = tempDir("voice-release-backlog-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  const armed = h.store.directive();
  assert.ok(armed.localHold);
  h.store.directiveServed(listenerId, armed);

  function nextTimestamp() {
    h.advance(2);
    return h.hostNowUs();
  }
  function reportPress(pressedAtUs: number, fields: Partial<VoiceShellReport> = {}) {
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs(), pushToTalk: true, pushToTalkPressedAtHostUs: pressedAtUs, ...fields });
  }
  function completeHold() {
    const pressedAtUs = nextTimestamp();
    reportPress(pressedAtUs);
    const { revision } = h.store.directive();
    const releasedAtUs = nextTimestamp();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: releasedAtUs, pushToTalkReleasedAtHostUs: releasedAtUs });
    return { revision, pressedAtUs, at: releasedAtUs / 1000 };
  }
  function releaseKey() {
    const stamp = nextTimestamp();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: stamp, pushToTalkReleasedAtHostUs: stamp });
  }
  /** Report a key-up the desktop dated `releasedAtUs`, which may arrive later than it happened. */
  function reportRelease(releasedAtUs: number) {
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs(), pushToTalkReleasedAtHostUs: releasedAtUs });
  }
  /** Keep the listener's hello and the desktop's idle report fresh, as their heartbeats do. */
  function renew() {
    h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  }
  return { store: h.store, flags: h.flags, setConfig: h.setConfig, advance: h.advance, elapseWithoutTimers: h.elapseWithoutTimers,
    grant: armed.localHold.grant, completeHold, nextTimestamp, reportPress, releaseKey, reportRelease, renew };
}

// The indicator reads "Listening while held" from the shell's key-down. A hold the daemon no longer
// authorizes must not keep that claim, and its key-up must say the hold was not sent.
test("a direct hold whose grant is withdrawn mid-hold stops claiming to listen and is reported not sent at key-up", t => {
  const h = shellHoldFixture(t);
  const notSent: Array<{ reason: string; holdMs: number }> = [];
  h.store.onHoldNotSent(event => notSent.push({ reason: event.reason, holdMs: event.holdMs }));
  const press = h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.state().mode, "push-to-talk");
  assert.equal(h.store.directive().capture, true);
  assert.equal(h.store.state().pushToTalkBlocked, undefined);

  // Any grant-binding change mid-hold (input, roster, backend) revokes the hold's grant.
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.equal(h.store.directive().capture, false, "the listener closes the hold's microphone");
  assert.equal(h.store.state().mode, "push-to-talk", "the desktop still reports the key down");
  assert.equal(h.store.state().pushToTalkBlocked, "grant", "the indicator must not say Listening while held");

  h.releaseKey();
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  assert.equal(notSent.length, 0, "the listener gets a moment to report the hold itself");
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(notSent.map(event => event.reason), ["grant"]);
  assert.ok(notSent[0]!.holdMs >= 0);
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.equal(notSent.length, 1, "one notice per hold");
});

const rosterAgent = (name: string): SpokenName => ({ key: "task:" + name, name, kind: "session", taskId: name,
  sessionId: "sdk:" + name, role: "", colorId: null, agent: "claude", state: "running" });

// The operator's lost holds (2026-12-16): a task elsewhere started or ended while the talk key was
// down, and the roster change revoked the hold's grant, so the listener discarded the words already
// spoken. The grant authorizes the microphone; who a message is for is decided again at delivery.
test("a roster change while a direct hold is down or still posting keeps the hold's grant and its delivery", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Nova")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));

  const press = h.nextTimestamp();
  h.reportPress(press);
  const held = h.store.directive();
  assert.equal(held.capture, true);
  assert.equal(held.revision, `${grant}:${press}`);

  // Another task starts, then a session ends, then a task's run is replaced: none of it is the operator's doing.
  for (const next of [[rosterAgent("Nova"), rosterAgent("Luna")], [rosterAgent("Luna")], [{ ...rosterAgent("Luna"), sessionId: "sdk:Luna-2" }]]) {
    roster = next;
    h.store.publish();
    const directive = h.store.directive();
    assert.equal(directive.localHold?.grant, grant, "the hold keeps its grant");
    assert.equal(directive.revision, held.revision, "the listener keeps its open microphone");
    assert.equal(directive.capture, true);
    assert.deepEqual(directive.roster, ["Nova"], "the open hold keeps the names it was opened with");
    assert.equal(h.store.state().pushToTalkBlocked, undefined, "the indicator still says Listening while held");
  }

  h.releaseKey();
  const release = h.store.releasedCapture(held.revision);
  assert.ok(release);
  assert.deepEqual(h.store.directive().roster, ["Luna"], "the next hold hears the new names");
  // The roster changes again while the released hold is still decoding.
  roster = [rosterAgent("Luna"), rosterAgent("Orion")];
  h.store.publish();
  assert.equal(h.store.directive().localHold?.grant, grant);
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "released", "its words are delivered");
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.deepEqual(notSent, []);
});

test("a direct hold whose spoken name passes to another agent is withdrawn, and daemon.log names the cause", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Nova"), rosterAgent("Luna")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const press = h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.directive().capture, true);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  // Nova's task ended and a new task took the name Nova: words for Nova must not follow it.
  roster = [{ ...rosterAgent("Orion"), name: "Nova" }, rosterAgent("Luna")];
  h.store.publish();
  const directive = h.store.directive();
  assert.notEqual(directive.localHold?.grant, grant);
  assert.equal(directive.capture, false);
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
  assert.ok(warnings.some(line => line.startsWith(`[voice] push-to-talk grant withdrawn changed=roster-rebound heldPressUs=${press} grant=${grant} `)), warnings.join("\n"));
  assert.ok(warnings.some(line => line.startsWith(`[voice] push-to-talk hold has no capture reason=grant pressUs=${press} changed=roster-rebound grant=${grant} next=`)), warnings.join("\n"));
  assert.ok(warnings.every(line => !line.includes("Nova") && !line.includes("Orion")), "no name reaches the log");
  assert.equal(h.store.grantChangeDetail(`${grant}:${press}`).startsWith(" changed=roster-rebound"), true);
  assert.equal(h.store.grantChangeDetail(`other:${press}`), " changed=none");
  // Key-up arms a new grant, and the input changes before this hold's words post: its record stays.
  h.releaseKey();
  const next = h.store.directive();
  assert.ok(next.localHold);
  h.store.directiveServed(listenerId, next);
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.notEqual(h.store.directive().localHold?.grant, next.localHold.grant);
  assert.equal(h.store.grantWithdrawnDuringHold(`${grant}:${press}`), true);
  assert.equal(h.store.grantChangeDetail(`${grant}:${press}`).startsWith(" changed=roster-rebound"), true);
});

test("a name that leaves and then passes to another agent before a released hold posts withdraws it, however many steps it takes", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Steve"), rosterAgent("Luna")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const press = h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.directive().capture, true);
  // Steve's task finishes while the key is down: the hold goes on.
  roster = [rosterAgent("Luna")];
  h.store.publish();
  assert.equal(h.store.directive().capture, true);
  h.releaseKey();
  const release = h.store.releasedCapture(`${grant}:${press}`);
  assert.ok(release);
  h.store.publish();
  // A new task takes the name Steve before the hold posts: "Steve, ..." must not reach it.
  roster = [{ ...rosterAgent("Orion"), name: "Steve" }, rosterAgent("Luna")];
  h.store.publish();
  assert.notEqual(h.store.directive().localHold?.grant, grant);
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "rejected");
});

// A spoken line handed to the listener while a direct hold is still open: the listener never reported
// its dictation (an older listener, or the bounded wait expired). The line takes the speaker, so the
// hold's grant goes, and the daemon must still recognize the hold's own words when they post.
test("a spoken reply that takes the speaker mid-hold withdraws the grant for that reason, and the hold's post is refused, not delivered", async t => {
  const home = tempDir("voice-reply-mid-hold-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  const armed = h.store.directiveFor(instance);
  assert.ok(armed.localHold);
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold.grant;
  h.advance(2);
  const press = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press });
  assert.equal(h.store.directiveFor(instance).capture, true);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });

  const line = h.store.speech.open("audition", "Build finished.", null);
  assert.ok(line);
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  h.store.publish();
  const speaking = h.store.directiveFor(instance);
  assert.equal(speaking.speak && "id" in speaking.speak ? speaking.speak.id : undefined, line.id, "the line is handed to the listener");
  assert.equal(speaking.localHold, undefined, "the hold's grant is withdrawn");
  assert.equal(speaking.capture, false);
  assert.equal(h.store.state().pushToTalkBlocked, "speaker");
  assert.equal(h.store.grantWithdrawnDuringHold(`${grant}:${press}`), true);
  assert.match(h.store.withdrawnHoldCause(`${grant}:${press}`)?.changed ?? "", /(^|,)speaker(,|$)/u);
  assert.equal(h.store.withdrawnHoldCause(`${grant}:${press}`)?.whileHeld, true);
  assert.equal(refusedHoldDetail(h.store.withdrawnHoldCause(`${grant}:${press}`)),
    "Not sent: a spoken reply started during this hold. Say “send that to” and a name to resend it.", "the row says why and how to resend the kept words");
  assert.ok(warnings.some(entry => entry.startsWith(`[voice] push-to-talk grant withdrawn changed=`) && entry.includes("speaker") &&
    entry.includes(`heldPressUs=${press} grant=${grant} next=none`)), warnings.join("\n"));

  // The listener ends the hold at the handoff and posts its words with that moment as its release.
  const releaseUs = h.hostNowUs();
  assert.equal(classifyDirectHold(h.store, grant, press, releaseUs).kind, "rejected", "a partial hold is never delivered");
});

// Two entries answer to Steve: a running task and a finished one still listed. The finished one leaving
// changes nobody the hold can reach, so the hold stays open and is delivered to the Steve still running.
test("a shared name losing one of its entries mid-hold keeps the hold and its delivery, while a new owner still withdraws it", t => {
  const h = shellHoldFixture(t);
  const running = rosterAgent("Steve");
  const finished: SpokenName = { ...rosterAgent("Steve-old"), name: "Steve", state: "not-running" };
  let roster: SpokenName[] = [running, finished, rosterAgent("Luna")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const press = h.nextTimestamp();
  h.reportPress(press);
  const held = h.store.directive();
  assert.equal(held.revision, `${grant}:${press}`);
  roster = [running, rosterAgent("Luna")];
  h.store.publish();
  const after = h.store.directive();
  assert.deepEqual([after.capture, after.localHold?.grant, after.revision], [true, grant, held.revision], "the hold stays open");
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  h.releaseKey();
  const release = h.store.releasedCapture(held.revision);
  assert.ok(release);
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "released", "delivered to the Steve still running");

  // A different agent joining the name is still a reassignment, and withdraws the next hold.
  h.store.directiveServed(listenerId, h.store.directive());
  const next = h.store.directive().localHold!.grant;
  const again = h.nextTimestamp();
  h.reportPress(again);
  assert.equal(h.store.directive().capture, true);
  roster = [running, { ...rosterAgent("Orion"), name: "Steve" }, rosterAgent("Luna")];
  h.store.publish();
  assert.notEqual(h.store.directive().localHold?.grant, next);
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
});

// The listener opens a direct hold on the desktop's pipe edge as soon as the grant is served; the shell's
// key-down report can arrive later. A name reassigned in that gap, even in two steps, must not carry
// the hold's words to the agent that took it.
test("a direct hold recording before the daemon hears key-down keeps its names bound through a two-step reassignment", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Luna"), rosterAgent("Steve")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  // The key goes down: the listener is recording "Luna, ..." under this grant; the daemon has no report yet.
  const press = h.nextTimestamp();
  roster = [rosterAgent("Steve")];
  h.store.publish();
  assert.equal(h.store.directive().localHold?.grant, grant, "Luna leaving alone changes nothing the hold can reach");
  h.advance(2);
  roster = [{ ...rosterAgent("Orion"), name: "Luna" }, rosterAgent("Steve")];
  h.store.publish();
  const after = h.store.directive();
  assert.notEqual(after.localHold?.grant, grant, "another agent taking Luna withdraws the grant");
  // The listener takes the replacement, and an input change replaces that one too, all before the report.
  h.store.directiveServed(listenerId, after);
  h.advance(2);
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  const third = h.store.directive();
  assert.ok(third.localHold);
  assert.notEqual(third.localHold.grant, after.localHold!.grant);
  h.store.directiveServed(listenerId, third);
  // The delayed key-down and key-up arrive, and the hold's words post under the old grant.
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  h.reportPress(press);
  // The log line for that key-down names the withdrawal of the grant that covered the press, not
  // changed=none and not the later input change: its cause, the grant and the revision that replaced it.
  assert.ok(warnings.some(line => line === `[voice] push-to-talk hold has no capture reason=grant pressUs=${press} ` +
    `changed=roster-rebound grant=${grant} next=${after.localHold!.grant} nextRevision=${after.revision}`), warnings.join("\n"));
  assert.deepEqual(h.store.withdrawnHoldCause(`${grant}:${press}`), { changed: "roster-rebound", whileHeld: true },
    "its words read as the indicator said");
  const release = h.nextTimestamp();
  h.releaseKey();
  assert.equal(classifyDirectHold(h.store, grant, press, release).kind, "rejected", "the new Luna receives nothing");
  assert.match(h.store.grantChangeDetail(`${grant}:${press}`), /^ changed=roster-rebound /u);
});

// The listener can open a second press while the first press's key-up report is still on its way, so the
// daemon withdraws the grant with the first press known. The second press, reported later, was captured
// under that same grant: its log line must name that withdrawal, not changed=none or a later grant.
test("a second press reported after its grant was withdrawn with the first press known names that withdrawal", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Luna"), rosterAgent("Steve")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const first = h.nextTimestamp();
  h.reportPress(first);
  // Physically: key-up, then a second press, both under this grant; neither report has arrived yet.
  const released = h.nextTimestamp();
  const second = h.nextTimestamp();
  h.advance(2);
  roster = [{ ...rosterAgent("Orion"), name: "Luna" }, rosterAgent("Steve")];
  h.store.publish();
  const withdrawal = h.store.directive();
  assert.equal(withdrawal.localHold, undefined, "the grant is withdrawn while the first press is known down");
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  h.reportRelease(released);
  h.advance(1);
  h.reportPress(second);
  const expected = "[voice] push-to-talk hold has no capture reason=grant pressUs=" + second +
    " changed=roster-rebound grant=" + grant + " next=none nextRevision=" + withdrawal.revision;
  assert.ok(warnings.includes(expected), warnings.join("\n"));
  assert.deepEqual(h.store.withdrawnHoldCause(grant + ":" + second), { changed: "roster-rebound", whileHeld: true });
});

// A name stays bound only while a hold could still post words spoken to it. Luna left long enough ago
// that none can; when a new agent takes Luna, a hold for Steve has nothing to do with it, even if this
// return is the first directive the daemon computes since the window closed.
test("a name returning under a new owner after its window keeps an open hold for someone else, and delivers it", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Luna"), rosterAgent("Steve")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  roster = [rosterAgent("Steve")];
  h.store.publish();
  assert.equal(h.store.directive().localHold?.grant, grant);
  const lifetimeMs = (h.store.state().holdLimitMs ?? 120_000) + h.store.dictationWaitMs();
  const left = h.store.hostNowUs() / 1000;
  // Heartbeats keep the listener and the desktop live; the roster stays as it is.
  while (h.store.hostNowUs() / 1000 - left < lifetimeMs - 3000) {
    h.advance(2000);
    h.renew();
  }
  // The operator starts a hold for Steve just before Luna's window closes.
  const press = h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.directive().capture, true);
  // The window closes with nothing recomputed, then a new agent takes the name Luna.
  h.elapseWithoutTimers(4000);
  roster = [{ ...rosterAgent("Orion"), name: "Luna" }, rosterAgent("Steve")];
  h.store.publish();
  const after = h.store.directive();
  assert.deepEqual([after.capture, after.localHold?.grant], [true, grant], "the hold for Steve keeps its grant");
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  h.releaseKey();
  const release = h.store.releasedCapture(`${grant}:${press}`);
  assert.ok(release);
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "released", "and is delivered");
});

// Luna leaves, comes back under her own owner, and a hold is spoken to her; she leaves again. The first
// absence must not count toward the second: crossing its old deadline must not unbind Luna while that
// hold's words are still posting, so another agent taking the name still withdraws it.
test("a name that returns under its own owner starts its next absence afresh, so a hold spoken on its return stays bound", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Luna"), rosterAgent("Steve")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const lifetimeMs = (h.store.state().holdLimitMs ?? 120_000) + h.store.dictationWaitMs();
  const keepAlive = (untilMs: number) => {
    while (h.store.hostNowUs() / 1000 < untilMs) {
      h.advance(2000);
      h.renew();
    }
  };
  roster = [rosterAgent("Steve")];
  h.store.publish();
  const firstLeft = h.store.hostNowUs() / 1000;
  keepAlive(firstLeft + lifetimeMs - 30_000);
  // Luna returns under the same owner: the binding is what it was, and her first absence is over.
  roster = [rosterAgent("Luna"), rosterAgent("Steve")];
  h.store.publish();
  assert.equal(h.store.directive().localHold?.grant, grant);
  // "Luna, ..." is spoken and released, then Luna leaves again.
  const press = h.nextTimestamp();
  h.reportPress(press);
  h.advance(1000);
  h.releaseKey();
  const release = h.store.releasedCapture(`${grant}:${press}`);
  assert.ok(release);
  h.advance(1000);
  roster = [rosterAgent("Steve")];
  h.store.publish();
  // The first absence's deadline passes while the hold is still posting; then another agent takes Luna.
  keepAlive(firstLeft + lifetimeMs + 5000);
  roster = [{ ...rosterAgent("Orion"), name: "Luna" }, rosterAgent("Steve")];
  h.store.publish();
  assert.notEqual(h.store.directive().localHold?.grant, grant, "the new Luna is a rebound");
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "rejected", "the new Luna receives nothing");
  assert.deepEqual(h.store.withdrawnHoldCause(`${grant}:${press}`), { changed: "roster-rebound", whileHeld: false },
    "and the words are kept in Recently heard");
});

test("a name that first appears during a hold is bound too: another agent taking it before the post withdraws the hold", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Steve")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const armed = h.store.directive();
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold!.grant;
  const press = h.nextTimestamp();
  h.reportPress(press);
  // Luna's task starts while the key is down: the operator may now address Luna.
  roster = [rosterAgent("Steve"), rosterAgent("Luna")];
  h.store.publish();
  assert.equal(h.store.directive().capture, true);
  h.releaseKey();
  const release = h.store.releasedCapture(`${grant}:${press}`);
  assert.ok(release);
  // Before "Luna, ..." posts, Luna is renamed and Steve's task takes the name: words for Luna must not reach it.
  roster = [{ ...rosterAgent("Luna"), name: "Orion" }, rosterAgent("Steve")];
  h.store.publish();
  roster = [{ ...rosterAgent("Luna"), name: "Orion" }, { ...rosterAgent("Steve"), name: "Luna" }];
  h.store.publish();
  assert.notEqual(h.store.directive().localHold?.grant, grant);
  assert.equal(classifyDirectHold(h.store, grant, press, release.at * 1000).kind, "rejected");
  // Its release was withdrawn after key-up: the words still post, and are refused into Recently heard.
  assert.deepEqual(h.store.withdrawnHoldCause(`${grant}:${press}`), { changed: "roster-rebound", whileHeld: false });
  assert.ok(h.store.listenerDrainingRevisions().includes(`${grant}:${press}`), "the listener keeps decoding it");
  assert.match(h.store.grantChangeDetail(`${grant}:${press}`), /^ changed=roster-rebound /u);
  // Once no post for it could still arrive, the withdrawal no longer classifies one, for the draining
  // list or for the utterance route alike.
  h.elapseWithoutTimers((h.store.state().holdLimitMs ?? 120_000) + h.store.dictationWaitMs());
  assert.equal(h.store.withdrawnHoldCause(`${grant}:${press}`), undefined);
  assert.equal(h.store.grantWithdrawnDuringHold(`${grant}:${press}`), false);
  assert.ok(!h.store.listenerDrainingRevisions().includes(`${grant}:${press}`));
});

test("a roster change during a daemon-directed hold keeps its revision and its key-up delivery", () => {
  const h = harness({ config: { listeningMode: "push-to-talk" } });
  let roster = [rosterAgent("Nova")];
  h.store.useRoster(() => roster);
  h.store.acceptHello(listenerId, HELLO);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.advance(1);
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: h.hostNowUs() + 1 });
  const held = h.store.directive();
  assert.ok(held.capture);
  roster = [rosterAgent("Nova"), rosterAgent("Luna")];
  h.store.publish();
  assert.equal(h.store.directive().revision, held.revision, "the listener keeps the hold's microphone open");
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  report({ pushToTalkReleasedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.releasedCapture()?.revision, held.revision);
  roster = [rosterAgent("Luna")];
  h.store.publish();
  assert.deepEqual(h.store.directive().roster, ["Luna"]);
  assert.equal(h.store.releasedCapture(held.revision)?.revision, held.revision, "the released hold can still be delivered");
  // Nova left above; another agent now answers to Nova, so words spoken for Nova cannot follow it.
  roster = [{ ...rosterAgent("Orion"), name: "Nova" }, rosterAgent("Luna")];
  h.store.publish();
  h.store.directive();
  assert.equal(h.store.releasedCapture(held.revision), undefined);
});

test("a listener outcome for the hold replaces the daemon's not-sent notice", t => {
  const h = shellHoldFixture(t);
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  const press = h.nextTimestamp();
  h.reportPress(press);
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
  // The listener heard speech before the revocation and reports its own discard, with its reason.
  h.store.noteListenerOutcome();
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.deepEqual(notSent, []);
});

test("a late outcome for an earlier direct hold cannot stand in for a later blocked hold", t => {
  const h = shellHoldFixture(t);
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  const earlier = h.completeHold();
  const press = h.nextTimestamp();
  h.reportPress(press);
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
  // The earlier hold's post lands during this one: it names its own press, not this one.
  h.store.noteListenerOutcome(earlier.revision);
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(notSent, ["grant"]);

  // This hold's own outcome, by its revision, does stand in for it.
  h.store.directiveServed(listenerId, h.store.directive());
  const next = h.nextTimestamp();
  h.reportPress(next);
  const grant = h.store.directive().localHold?.grant;
  assert.ok(grant);
  assert.equal(h.store.directive().capture, true);
  h.setConfig({ inputDevice: "built-in" });
  h.store.publish();
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
  h.store.noteListenerOutcome(`${grant}:${next}`);
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.deepEqual(notSent, ["grant"]);
});

// A direct hold opens only on the desktop's private pipe edge: the listener ignores directive capture
// while it holds a grant. A press the desktop could not write to that pipe is never captured, however
// the directive reads, so the daemon must not let the indicator claim it is.
test("a press the desktop could not hand to the listener is Not listening and reported not sent", t => {
  const h = shellHoldFixture(t);
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  const press = h.nextTimestamp();
  h.reportPress(press, { pushToTalkUndelivered: true });
  assert.equal(h.store.state().mode, "push-to-talk");
  assert.equal(h.store.state().pushToTalkBlocked, "listener");
  // A later report of the same hold that omits the flag cannot say the press arrived.
  h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.state().pushToTalkBlocked, "listener");
  h.releaseKey();
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(notSent, ["listener"]);

  // The next press reached the listener: nothing is blocked or reported.
  const next = h.nextTimestamp();
  h.reportPress(next);
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.deepEqual(notSent, ["listener"]);
});

test("a dedicated hold before any directive was computed is Not listening and reported not sent", t => {
  const h = harness({ config: { listeningMode: "push-to-talk" } });
  t.after(() => h.store.reset());
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.2" });
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.state().mode, "waiting-for-key");
  h.advance(2);
  const press = h.hostNowUs();
  // Daemon-directed capture: the desktop never writes to a pipe, and says so. That is ignored here.
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press,
    pushToTalkUndelivered: true });
  assert.equal(h.store.state().mode, "push-to-talk");
  assert.equal(h.store.state().pushToTalkBlocked, "listener", "no listener has polled, so nothing can capture");
  h.advance(2);
  const release = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: release, pushToTalkReleasedAtHostUs: release });
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(notSent, ["listener"]);

  // Once the listener polls, a daemon-directed hold captures despite the desktop's flag.
  h.store.directive();
  h.advance(2);
  const next = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: next, pushToTalk: true, pushToTalkPressedAtHostUs: next,
    pushToTalkUndelivered: true });
  assert.equal(h.store.directive().capture, true);
  assert.equal(h.store.state().pushToTalkBlocked, undefined, "the flag matters only where direct holds are in force");
});

test("the daemon never reports a hold it authorized through key-up", t => {
  const h = shellHoldFixture(t);
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  const press = h.nextTimestamp();
  h.reportPress(press);
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.deepEqual(notSent, [], "a captured hold is the listener's to report");
});

// The listener's first poll can authorize a press that was already down. Only the poll computes that,
// so it must publish the cleared block, or the indicator keeps reading Not listening.
test("a directive poll that authorizes a held press clears Not listening, and publishes only when the block changes", t => {
  const h = harness({ config: { listeningMode: "push-to-talk" }, flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  const idle = h.published.length;
  h.store.refreshHoldBlock();
  assert.equal(h.published.length, idle, "no hold, no publish");

  h.advance(2);
  const press = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press });
  assert.equal(h.published.at(-1)?.pushToTalkBlocked, "listener", "no listener has polled yet");

  // The poll, as the directive route serves it: compute, then refresh.
  const state = h.store.state();
  assert.equal(h.store.directiveFor(undefined, state).capture, true);
  const beforeRefresh = h.published.length;
  h.store.refreshHoldBlock(state);
  assert.equal(h.published.length, beforeRefresh + 1);
  assert.equal(h.published.at(-1)?.mode, "push-to-talk");
  assert.equal(h.published.at(-1)?.pushToTalkBlocked, undefined, "the authorized press reads Listening while held");

  // Later polls for the same hold change nothing and publish nothing.
  h.store.directiveFor(undefined, h.store.state());
  h.store.refreshHoldBlock();
  assert.equal(h.published.length, beforeRefresh + 1);
});

// An older desktop still gates its pipe press on the published value, as main's call gate did. Were it
// the saved setting (true by default), that desktop would withhold a call hold this daemon authorizes.
test("the published local hold policy never tells an older desktop to withhold a hold during a call", t => {
  const h = shellHoldFixture(t);
  const olderDesktopForwards = (callActive: boolean) => {
    const state = h.store.state();
    return !!state.localHoldPolicy && !(callActive && state.localHoldPolicy.autoMuteDuringCalls) &&
      (state.mode === "waiting-for-key" || state.mode === "push-to-talk");
  };
  for (const autoMuteDuringCalls of [true, false]) {
    h.setConfig({ autoMuteDuringCalls });
    assert.deepEqual(h.store.state().localHoldPolicy, { autoMuteDuringCalls: false });
    assert.equal(olderDesktopForwards(true), true, `saved ${autoMuteDuringCalls}: a call hold is still forwarded`);
  }
  const press = h.nextTimestamp();
  h.reportPress(press, { callActive: true });
  assert.equal(h.store.directive().capture, true);
  assert.equal(olderDesktopForwards(true), true, "and the press is forwarded while it is held");
});

/** A dedicated hold the daemon revoked mid-hold, so its key-up is due a not-sent notice. */
function revokedHold(t: TestContext) {
  const h = shellHoldFixture(t);
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  const press = h.nextTimestamp();
  h.reportPress(press);
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.equal(h.store.state().pushToTalkBlocked, "grant");
  return { ...h, notSent, press };
}

// The listener may still be decoding a released hold when the grace ends. A Not sent row then would
// sit beside the words it is about to post, so the daemon waits while dictation stays open.
test("a revoked hold's notice waits while the listener still reports open dictation, and its outcome cancels it", t => {
  const h = revokedHold(t);
  h.store.noteDictation(listenerId, "1");
  h.releaseKey();
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(h.notSent, [], "no notice while the listener is still decoding");
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS * 3);
  assert.deepEqual(h.notSent, [], "the wait re-arms for as long as dictation is open");

  // The listener posts or drops this hold by its own revision, then closes dictation.
  h.store.noteListenerOutcome(`${h.grant}:${h.press}`);
  h.store.noteDictation(listenerId, "0");
  h.advance(h.store.dictationWaitMs() + VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(h.notSent, [], "the listener's outcome stands in for the notice");
});

test("a revoked hold whose outcome never arrives is reported once its dictation wait expires, even while dictation stays open", t => {
  const h = revokedHold(t);
  // The listener stays live, saying hello as it does every few seconds, so its dictation counts.
  const live = (ms: number) => {
    for (let left = ms; left > 0; left -= 1000) {
      h.advance(Math.min(1000, left));
      h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
    }
  };
  h.store.noteDictation(listenerId, "1");
  h.releaseKey();
  const wait = h.store.dictationWaitMs();
  live(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(h.notSent, []);
  // A later capture opens dictation of its own: the listener's count never falls to zero, so only
  // this hold's own bound can end its wait.
  live(Math.floor(wait / 2));
  h.store.noteDictation(listenerId, "0");
  h.store.noteDictation(listenerId, "1");
  live(wait - Math.floor(wait / 2) - VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.equal(h.store.dictationOpen(), true);
  assert.deepEqual(h.notSent, [], "inside the wait the notice still defers");
  live(VOICE_HOLD_NOT_SENT_GRACE_MS * 2);
  assert.equal(h.store.dictationOpen(), true, "the later capture's dictation is still open");
  assert.deepEqual(h.notSent, ["grant"], "the bounded wait is over: one notice");
  live(VOICE_HOLD_NOT_SENT_GRACE_MS * 4);
  assert.deepEqual(h.notSent, ["grant"], "never a second notice for the same hold");
});

// A spoken reply that still holds the speaker, as a line whose stop the listener has not confirmed.
test("a dedicated hold while a spoken reply holds the speaker is Not listening because of the speaker", t => {
  // Its own parent: the ledger records prior speech beside the speech directory, never in the shared root.
  const home = tempDir("voice-hold-speaker-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  writeFileSync(join(speechDirectory, "speech-holds.json"), JSON.stringify([
    { jobId: crypto.randomUUID(), instance: fixtureVoiceSupervisor().instance, purpose: "announcement" },
  ]), { mode: 0o600 });
  const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" }, flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
  t.after(() => h.store.reset());
  const notSent: string[] = [];
  h.store.onHoldNotSent(event => notSent.push(event.reason));
  h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
  assert.equal(h.store.speech.held, true, "the recovered line holds the speaker");
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
  h.store.directive();
  h.advance(2);
  const press = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press });
  assert.equal(h.store.state().mode, "push-to-talk");
  assert.equal(h.store.directive().capture, false);
  assert.equal(h.store.state().pushToTalkBlocked, "speaker", "the speaker, not the listener or the grant");
  h.advance(2);
  const release = h.hostNowUs();
  h.store.acceptShellReport({ ...registration, reportedAtHostUs: release, pushToTalkReleasedAtHostUs: release });
  h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
  assert.deepEqual(notSent, ["speaker"]);
});

// macOS has not answered the permission prompt, or a profile restricts it: the listener is live but
// cannot open the microphone. Only an outright denial takes Voice out of Push-to-talk.
for (const microphone of ["not-determined", "restricted"] as const) {
  test(`a dedicated hold while microphone access is ${microphone} is Not listening because of the microphone`, t => {
    const h = harness({ config: { listeningMode: "push-to-talk" }, flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
    t.after(() => h.store.reset());
    const notSent: string[] = [];
    h.store.onHoldNotSent(event => notSent.push(event.reason));
    h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3", microphone });
    const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: h.hostNowUs() });
    assert.equal(h.store.directive().localHold, undefined, "no grant without the microphone");
    h.advance(2);
    const press = h.hostNowUs();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: press, pushToTalk: true, pushToTalkPressedAtHostUs: press });
    assert.equal(h.store.state().mode, "push-to-talk");
    assert.equal(h.store.directive().capture, false);
    assert.equal(h.store.state().pushToTalkBlocked, "microphone", "the microphone, not the listener or the grant");
    h.advance(2);
    const release = h.hostNowUs();
    h.store.acceptShellReport({ ...registration, reportedAtHostUs: release, pushToTalkReleasedAtHostUs: release });
    h.advance(VOICE_HOLD_NOT_SENT_GRACE_MS);
    assert.deepEqual(notSent, ["microphone"]);
  });
}

for (const change of ["input change", "opt-out"] as const) {
  test(`${change} during a direct hold keeps daemon capture closed until a fresh press`, t => {
    const h = shellHoldFixture(t);
    const press = h.nextTimestamp();
    h.reportPress(press);
    const held = h.store.directive();
    assert.equal(held.revision, `${h.grant}:${press}`);
    assert.equal(held.capture, true);

    if (change === "input change") h.setConfig({ inputDevice: "system-default" });
    else h.flags.delete(VOICE_LOCAL_HOLDS_FLAG);
    const revoked = h.store.directive();
    assert.equal(revoked.localHold, undefined);
    assert.equal(revoked.capture, false, "revocation must not reopen the held microphone");
    h.nextTimestamp();
    h.reportPress(press);
    assert.deepEqual(h.store.directive(), revoked, "a repeated report cannot revive the same press");

    h.releaseKey();
    const idle = h.store.directive();
    assert.equal(idle.capture, false);
    h.store.directiveServed(listenerId, idle);
    const fresh = h.nextTimestamp();
    h.reportPress(fresh);
    const next = h.store.directive();
    assert.equal(next.capture, true);
    if (change === "input change") {
      assert.ok(next.localHold);
      assert.notEqual(next.localHold.grant, h.grant);
      assert.equal(next.revision, `${next.localHold.grant}:${fresh}`);
    } else {
      assert.equal(next.localHold, undefined, "the fresh press honors opt-out");
    }
  });
}

test("a shell press delayed past an input change cannot open the new input under the replacement grant", t => {
  const h = shellHoldFixture(t);
  const press = h.nextTimestamp();
  h.nextTimestamp();
  h.setConfig({ inputDevice: "system-default" });
  const replacement = h.store.directive();
  assert.ok(replacement.localHold);
  assert.notEqual(replacement.localHold.grant, h.grant);
  h.store.directiveServed(listenerId, replacement);
  h.reportPress(press);
  const revoked = h.store.directive();
  assert.equal(revoked.localHold, undefined);
  assert.equal(revoked.capture, false);
});

test("a delayed shell key-down cannot reopen a completed direct hold, but a newer press starts capture", t => {
  const { store, grant, nextTimestamp, reportPress } = shellHoldFixture(t);
  const press = nextTimestamp();
  const release = nextTimestamp();
  assert.equal(classifyDirectHold(store, grant, press, release).kind, "released");

  nextTimestamp(); // The shell report is fresh, but its physical press predates the accepted release.
  reportPress(press);
  assert.equal(store.state().mode, "waiting-for-key");
  assert.equal(store.directive().capture, false);

  const newerPress = nextTimestamp();
  reportPress(newerPress);
  assert.equal(store.state().mode, "push-to-talk");
  const held = store.directive();
  assert.equal(held.capture, true);
  assert.equal(held.revision, `${grant}:${newerPress}`);
});

test("a release interval strictly inside a recorded shell hold is rejected and the exact hold is accepted once", t => {
  const { store, grant, completeHold } = shellHoldFixture(t);
  const hold = completeHold();
  assert.deepEqual(store.releasedCapture(hold.revision), hold);
  const releaseUs = hold.at * 1000;
  // Neither recorded shell edge falls inside this candidate interval.
  const innerPress = hold.pressedAtUs + 1;
  const innerRelease = releaseUs - 1;
  assert.ok(innerPress < innerRelease);
  assert.equal(classifyDirectHold(store, grant, innerPress, innerRelease).kind, "rejected");
  assert.deepEqual(classifyDirectHold(store, grant, hold.pressedAtUs, releaseUs), { kind: "released", release: hold });
  assert.equal(classifyDirectHold(store, grant, hold.pressedAtUs, releaseUs).kind, "rejected");
});

test("the ninth completed shell hold evicts only the oldest daemon release record", t => {
  const { store, completeHold } = shellHoldFixture(t);
  const records = Array.from({ length: 8 }, completeHold);
  const lookup = () => records.map(({ revision }) => store.releasedCapture(revision));
  assert.deepEqual(lookup(), records);
  records.push(completeHold());
  assert.deepEqual(lookup(), [undefined, ...records.slice(1)]);
});

for (const edges of [16, 17]) {
  test(`direct hold key history with ${edges} edges enforces the first eviction boundary`, t => {
    const speechDirectory = tempDir("voice-key-history-");
    t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
    const h = harness({ speechDirectory, config: { listeningMode: "push-to-talk" },
      flags: new Set([...ALL_FLAGS, "voice-local-holds"]) });
    t.after(() => h.store.reset());
    h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
    const report = (release?: number) => h.store.acceptShellReport({ ...REPORT,
      registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey, capabilities: { hotkey: { available: true, reason: null } },
      reportedAtHostUs: h.hostNowUs(), pushToTalkSession: h.store.state().pushToTalkSession,
      pushToTalkReleasedAtHostUs: release });
    report();
    const armed = h.store.directive();
    assert.ok(armed.localHold);
    h.store.directiveServed(listenerId, armed);
    const boundary = h.hostNowUs() + 3000;
    // Only key-ups arrive. No completed shell hold can authorize or overlap the candidate.
    for (let i = 0; i < edges; i++) {
      h.advance(3);
      report(h.hostNowUs());
    }
    const grant = armed.localHold.grant;
    const release = boundary + 2000;
    assert.equal(classifyDirectHold(h.store, grant, boundary, release).kind, edges === 16 ? "released" : "rejected");
    if (edges === 17) assert.equal(classifyDirectHold(h.store, grant, boundary + 1, release).kind, "released");
  });
}

test("draining direct holds survive spoken-reply grant rotation while preserving while-speaking and mid-hold cutoffs", async t => {
  const home = tempDir("voice-draining-speaker-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const h = harness({
    speechDirectory, syncWallClock: true, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  const registration = { ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
    capabilities: { hotkey: { available: true, reason: null } }, pushToTalkSession: h.store.state().pushToTalkSession };
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...registration, pushToTalkSession: h.store.state().pushToTalkSession,
      reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();
  const serve = () => {
    const dir = h.store.directiveFor(instance);
    assert.ok(dir.localHold);
    h.store.directiveServed(listenerId, dir);
    return dir.localHold.grant;
  };
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const wallNow = h.wallNow;
  const classifyAt = (grant: string, pressUs: number, releaseUs: number, capturedAt: number) =>
    h.store.classifyUtterance(`${grant}:${pressUs}`, releaseUs, capturedAt, { startUs: pressUs, endMs: Math.floor(releaseUs / 1000) });

  // 1) Hold released strictly before a spoken reply starts posts while playback holds the speaker.
  const grant1 = serve();
  h.advance(2);
  const press1 = h.hostNowUs();
  const captured1 = wallNow() - 10_000; // Strictly before playback starts.
  h.advance(5);
  const release1 = h.hostNowUs();
  h.advance(5);
  const line1 = h.store.speech.open("audition", "First reply.", null);
  assert.ok(line1);
  await flush();
  const speaking1 = h.store.directiveFor(instance);
  assert.equal(speaking1.localHold, undefined, "playback withdraws the active grant");
  h.store.directiveServed(listenerId, speaking1);
  h.store.acknowledgeDirective(listenerId, speaking1.revision);
  assert.equal(h.store.speech.event(line1.id, instance, "started"), "accepted");
  assert.equal(classifyAt(grant1, press1, release1, captured1).kind, "released",
    "draining hold finished before playback is delivered while reply plays");
  assert.equal(classifyAt(grant1, press1, release1, captured1).kind, "rejected", "replay is rejected");
  h.advance(50);
  assert.equal(h.store.speech.event(line1.id, instance, "ended", "finished"), "accepted");
  h.store.publish();

  // 2) Hold released before a reply posts after the reply ends, even before the replacement grant is polled.
  const grant2 = serve();
  assert.notEqual(grant2, grant1);
  h.advance(2);
  const press2 = h.hostNowUs();
  const captured2 = wallNow() - 10_000;
  h.advance(5);
  const release2 = h.hostNowUs();
  h.advance(5);
  const line2 = h.store.speech.open("audition", "Second reply.", null);
  assert.ok(line2);
  await flush();
  const speaking2 = h.store.directiveFor(instance);
  assert.equal(speaking2.localHold, undefined);
  h.store.directiveServed(listenerId, speaking2);
  h.store.acknowledgeDirective(listenerId, speaking2.revision);
  assert.equal(h.store.speech.event(line2.id, instance, "started"), "accepted");
  h.advance(50);
  assert.equal(h.store.speech.event(line2.id, instance, "ended", "finished"), "accepted");
  h.store.publish();
  // Replacement grant is computed but not yet served (issuedAt is undefined).
  const unpolled3 = h.store.directiveFor(instance);
  assert.ok(unpolled3.localHold);
  assert.notEqual(unpolled3.localHold.grant, grant2);
  assert.equal(classifyAt(grant2, press2, release2, captured2).kind, "released",
    "draining hold is accepted even before the replacement grant is polled");
  // An unpolled grant itself still cannot accept presses until served.
  h.advance(2);
  const unservedPress = h.hostNowUs();
  h.advance(2);
  assert.equal(classifyAt(unpolled3.localHold.grant, unservedPress, h.hostNowUs(), captured2).kind, "rejected",
    "unserved replacement grant cannot authorize holds");

  // 3) Original grant issuance time is preserved for while-speaking checks after a newer grant is served.
  h.store.directiveServed(listenerId, unpolled3);
  const grant3 = unpolled3.localHold.grant;
  h.advance(2);
  const press3 = h.hostNowUs();
  h.advance(5);
  const release3 = h.hostNowUs();
  h.advance(5);
  const line3 = h.store.speech.open("audition", "Third reply.", null);
  assert.ok(line3);
  await flush();
  const speaking3 = h.store.directiveFor(instance);
  assert.equal(speaking3.localHold, undefined);
  h.store.directiveServed(listenerId, speaking3);
  h.store.acknowledgeDirective(listenerId, speaking3.revision);
  const speechStartedAt = wallNow();
  assert.equal(h.store.speech.event(line3.id, instance, "started"), "accepted");
  h.advance(100);
  assert.equal(h.store.speech.event(line3.id, instance, "ended", "finished"), "accepted");
  h.store.publish();
  h.advance(5);
  const grant4 = serve();
  assert.notEqual(grant4, grant3);
  // Capture timestamp falls inside line3's playback interval: grant3 was issued BEFORE line3 ended, so
  // while-speaking must fire even though grant4 was issued AFTER line3 ended.
  assert.equal(classifyAt(grant3, press3, release3, speechStartedAt + 10).kind, "while-speaking",
    "while-speaking uses the original retired grant's issuance time, not the newer grant's");

  // 4) A hold still open when a spoken reply withdraws its grant (releaseUs >= withdrawnAtUs) stays rejected.
  h.advance(2);
  const press4 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press4 });
  assert.equal(h.store.directiveFor(instance).capture, true);
  const line4 = h.store.speech.open("audition", "Interrupting reply.", null);
  assert.ok(line4);
  await flush();
  const speaking4 = h.store.directiveFor(instance);
  assert.equal(speaking4.localHold, undefined);
  const cutoffAt = h.hostNowUs();
  assert.equal(classifyAt(grant4, press4, cutoffAt, captured1).kind, "rejected",
    "partial hold cut off at withdrawal is never delivered");
});

test("rolling direct-grant window survives session and mode rotations while enforcing order, hold limit, cap, and safety boundaries", t => {
  const h = shellHoldFixture(t);
  let roster = [rosterAgent("Steve"), rosterAgent("Luna")];
  h.store.useRoster(() => roster);
  h.store.publish();
  const reportCurrent = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.store.hostNowUs(), ...patch });
  };
  const serveCurrent = () => {
    const dir = h.store.directive();
    assert.ok(dir.localHold);
    h.store.directiveServed(listenerId, dir);
    return dir.localHold.grant;
  };
  const rotateViaUnmutedAlwaysOn = () => {
    h.advance(2);
    h.setConfig({ listeningMode: "always-on", muted: false });
    h.store.publish();
    assert.equal(h.store.directive().localHold, undefined);
    h.advance(2);
    h.setConfig({ listeningMode: "push-to-talk", muted: false });
    h.store.publish();
    reportCurrent();
    return serveCurrent();
  };

  // 1a) Draining hold released before an unmuted switch to Always-on delivers while Always-on is still active.
  const grant0 = serveCurrent();
  const press0 = h.nextTimestamp();
  const release0 = h.nextTimestamp();
  h.advance(2);
  h.setConfig({ listeningMode: "always-on", muted: false });
  h.store.publish();
  assert.equal(h.store.state().mode, "listening");
  assert.equal(h.store.directive().localHold, undefined);
  assert.equal(classifyDirectHold(h.store, grant0, press0, release0).kind, "released",
    "draining hold from grant0 is accepted while plain unmuted Always-on is still active");
  h.advance(2);
  h.setConfig({ listeningMode: "push-to-talk", muted: false });
  h.store.publish();
  reportCurrent();

  // 1b) Unmuted mode switch (Push-to-talk -> Always-on -> Push-to-talk) rotates grant after key-up.
  const grant1 = serveCurrent();
  assert.notEqual(grant1, grant0);
  const press1 = h.nextTimestamp();
  const release1 = h.nextTimestamp();
  const grant2 = rotateViaUnmutedAlwaysOn();
  assert.notEqual(grant2, grant1);
  // Active previews and unconfirmed onset capture remain bound strictly to the current grant.
  const stalePress = h.nextTimestamp();
  assert.equal(h.store.reportTranscript(listenerId, `${grant1}:${stalePress}`, { phase: "ready" }), false);
  assert.equal(h.store.speechCapture(`${grant1}:${stalePress}`, stalePress, false), undefined);
  // A direct revision without x-voice-local-release-us is still rejected after grant rotation.
  assert.equal(h.store.classifyUtterance(`${grant1}:${press1}`, undefined, Date.now(),
    { startUs: press1, endMs: Math.floor(release1 / 1000) }).kind, "rejected");
  assert.equal(classifyDirectHold(h.store, grant1, press1, release1).kind, "released",
    "draining hold from grant1 is accepted after rotation to grant2");
  assert.equal(classifyDirectHold(h.store, grant1, press1, release1).kind, "rejected", "replay is rejected");

  // 2) Out-of-order release across rotated grants is rejected once a newer hold is accepted.
  const hold2Press = h.nextTimestamp();
  const hold2Release = h.nextTimestamp();
  const grant3 = rotateViaUnmutedAlwaysOn();
  const hold3Press = h.nextTimestamp();
  const hold3Release = h.nextTimestamp();
  assert.equal(classifyDirectHold(h.store, grant3, hold3Press, hold3Release).kind, "released");
  assert.equal(classifyDirectHold(h.store, grant2, hold2Press, hold2Release).kind, "rejected",
    "older hold from retired grant is rejected after a newer release advanced lastLocalReleaseUs");

  // 3) Transient pushToTalkSession rotation (hotkey loss then recovery) still delivers an earlier draining hold.
  const hold4Press = h.nextTimestamp();
  reportCurrent({ pushToTalk: true, pushToTalkPressedAtHostUs: hold4Press });
  const hold4Release = h.nextTimestamp();
  reportCurrent({ pushToTalk: false, pushToTalkReleasedAtHostUs: hold4Release });
  assert.equal(h.store.releasedCapture(`${grant3}:${hold4Press}`)?.at, Math.floor(hold4Release / 1000));
  h.advance(2);
  h.store.acceptShellReport({ ...REPORT, registeredHotkey: null,
    capabilities: { hotkey: { available: false, reason: "Reserved" } },
    pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.store.hostNowUs() });
  assert.equal(h.store.state().mode, "unavailable");
  assert.equal(h.store.directive().localHold, undefined);
  h.advance(2);
  reportCurrent();
  const grant4 = serveCurrent();
  assert.notEqual(grant4, grant3);
  assert.equal(classifyDirectHold(h.store, grant3, hold4Press, hold4Release).kind, "released",
    "draining hold survives transient pushToTalkSession rotation");

  // 4) Bounded rolling window retains at most 8 grants: rotating 8 more times evicts the oldest retired grant
  //    and drops its retained release so a focus-waiting hold cannot outlive its evicted roster binding.
  const oldPress = h.nextTimestamp();
  reportCurrent({ pushToTalk: true, pushToTalkPressedAtHostUs: oldPress });
  const oldRelease = h.nextTimestamp();
  reportCurrent({ pushToTalk: false, pushToTalkReleasedAtHostUs: oldRelease });
  assert.equal(h.store.releasedCapture(`${grant4}:${oldPress}`)?.at, Math.floor(oldRelease / 1000));
  let latestGrant = grant4;
  let keptGrant = "";
  let keptPress = 0;
  let keptRelease = 0;
  for (let i = 0; i < 8; i++) {
    latestGrant = rotateViaUnmutedAlwaysOn();
    if (i === 0) {
      keptGrant = latestGrant;
      keptPress = h.nextTimestamp();
      keptRelease = h.nextTimestamp();
    }
  }
  assert.notEqual(latestGrant, grant4);
  assert.equal(h.store.releasedCapture(`${grant4}:${oldPress}`), undefined,
    "cap eviction also drops the evicted grant's retained release");
  assert.equal(classifyDirectHold(h.store, grant4, oldPress, oldRelease).kind, "rejected",
    "the 9th served grant evicts the oldest retired grant");
  assert.equal(classifyDirectHold(h.store, keptGrant, keptPress, keptRelease).kind, "released",
    "a retired grant still inside the 8-grant rolling window is accepted");

  // 5) Hold-limit expiration still rejects a retired grant's hold.
  const expPress = h.nextTimestamp();
  const expRelease = h.nextTimestamp();
  const afterExpGrant = rotateViaUnmutedAlwaysOn();
  const limitMs = h.store.state().holdLimitMs ?? VOICE_LEGACY_HOLD_MS;
  for (let elapsed = 0; elapsed < limitMs; elapsed += 5000) {
    h.advance(5000);
    reportCurrent();
  }
  assert.equal(classifyDirectHold(h.store, latestGrant, expPress, expRelease).kind, "rejected",
    "expired hold limit still rejects retired grant");

  // 6) Safety boundaries invalidate the rolling window even after an earlier safe operational rotation.
  // 6a) Two-step roster-rebound across a safe rotation: Steve leaves under afterExpGrant, grant rotates safely,
  //     then Orion takes the name Steve before the draining hold posts -> must reject.
  const reboundPress = h.nextTimestamp();
  const reboundRelease = h.nextTimestamp();
  roster = [rosterAgent("Luna")];
  h.store.publish();
  const postSafeRotate = rotateViaUnmutedAlwaysOn();
  assert.notEqual(postSafeRotate, afterExpGrant);
  roster = [{ ...rosterAgent("Orion"), name: "Steve" }, rosterAgent("Luna")];
  h.store.publish();
  assert.equal(classifyDirectHold(h.store, afterExpGrant, reboundPress, reboundRelease).kind, "rejected",
    "two-step roster-rebound across a safe rotation clears the rolling window");

  // 6b) Input device change clears the rolling window.
  roster = [rosterAgent("Steve"), rosterAgent("Luna")];
  h.store.publish();
  const inputGrant = serveCurrent();
  const inputPress = h.nextTimestamp();
  const inputRelease = h.nextTimestamp();
  rotateViaUnmutedAlwaysOn();
  h.setConfig({ inputDevice: "system-default" });
  h.store.publish();
  assert.equal(classifyDirectHold(h.store, inputGrant, inputPress, inputRelease).kind, "rejected",
    "inputDevice change clears the rolling window");
  h.setConfig({ inputDevice: "built-in" });
  h.store.publish();

  // 6c) VOICE_LOCAL_HOLDS_FLAG opt-out while localHold is temporarily undefined clears the rolling window.
  const flagGrant = serveCurrent();
  const flagPress = h.nextTimestamp();
  const flagRelease = h.nextTimestamp();
  h.advance(2);
  h.setConfig({ listeningMode: "always-on", muted: false });
  h.store.publish();
  assert.equal(h.store.directive().localHold, undefined);
  h.flags.delete(VOICE_LOCAL_HOLDS_FLAG);
  h.store.publish();
  h.flags.add(VOICE_LOCAL_HOLDS_FLAG);
  h.setConfig({ listeningMode: "push-to-talk", muted: false });
  h.store.publish();
  reportCurrent();
  assert.equal(classifyDirectHold(h.store, flagGrant, flagPress, flagRelease).kind, "rejected",
    "opting out of voice-local-holds clears the rolling window even while localHold is absent");

  // 6d) Muting in Always-on clears the rolling window.
  const muteGrant = serveCurrent();
  const mutePress = h.nextTimestamp();
  const muteRelease = h.nextTimestamp();
  h.advance(2);
  h.setConfig({ listeningMode: "always-on", muted: true });
  h.store.publish();
  h.setConfig({ listeningMode: "push-to-talk", muted: false });
  h.store.publish();
  reportCurrent();
  assert.equal(classifyDirectHold(h.store, muteGrant, mutePress, muteRelease).kind, "rejected",
    "muting clears the rolling window");
});

test("retired grant roster binding does not block a newer grant from re-binding after a spoken reply", async t => {
  const home = tempDir("voice-post-reply-rebind-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const h = harness({
    speechDirectory, syncWallClock: true, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  let roster = [rosterAgent("Steve"), rosterAgent("Luna")];
  h.store.useRoster(() => roster);
  report();
  const serve = () => {
    const dir = h.store.directiveFor(instance);
    assert.ok(dir.localHold);
    h.store.directiveServed(listenerId, dir);
    return dir.localHold.grant;
  };
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const playReply = async (text: string) => {
    const line = h.store.speech.open("audition", text, null);
    assert.ok(line);
    await flush();
    const speaking = h.store.directiveFor(instance);
    assert.equal(speaking.localHold, undefined);
    h.store.directiveServed(listenerId, speaking);
    h.store.acknowledgeDirective(listenerId, speaking.revision);
    assert.equal(h.store.speech.event(line.id, instance, "started"), "accepted");
    h.advance(50);
    assert.equal(h.store.speech.event(line.id, instance, "ended", "finished"), "accepted");
    h.store.publish();
  };

  // A) Under grant1, a prior hold is recorded in `this.releases` and Steve exits before a spoken reply rotates to grant2.
  const grant1 = serve();
  h.advance(2);
  const oldPress = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: oldPress });
  h.advance(5);
  const oldRelease = h.hostNowUs();
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: oldRelease });
  assert.ok(h.store.releasedCapture(`${grant1}:${oldPress}`), "prior hold sits in releases before reply");

  // Steve exits before the reply; grant1 retains Steve in its own frozen roster binding when retired.
  // Clear pending dictation so the reply hands off while the retained release stays in `this.releases`.
  h.store.noteDictation(listenerId, "0", "1");
  roster = [rosterAgent("Luna")];
  h.store.publish();
  h.advance(5);
  await playReply("First reply.");

  // grant2 starts fresh against [Luna], unaffected by retired grant1 or its retained release.
  const grant2 = serve();
  assert.notEqual(grant2, grant1);
  h.advance(2);
  const freshPress = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: freshPress });
  const held = h.store.directiveFor(instance);
  assert.equal(held.capture, true);
  assert.equal(held.localHold?.grant, grant2);

  // Mid-hold on grant2, Orion takes the old departed name Steve: grant2 must stay open and deliver,
  // while retired grant1 must be evicted so its stale draining hold cannot misroute to Orion.
  roster = [{ ...rosterAgent("Orion"), name: "Steve" }, rosterAgent("Luna")];
  h.store.publish();
  const afterTakeover = h.store.directiveFor(instance);
  assert.equal(afterTakeover.capture, true, "fresh hold on grant2 is not falsely withdrawn by retired grant1's stale name");
  assert.equal(afterTakeover.localHold?.grant, grant2);
  assert.equal(h.store.state().pushToTalkBlocked, undefined);
  assert.equal(h.store.classifyUtterance(`${grant1}:${oldPress}`, oldRelease, h.wallNow() - 10_000,
    { startUs: oldPress, endMs: Math.floor(oldRelease / 1000) }).kind, "rejected",
    "retired grant1 was evicted by its own frozen roster binding");

  h.advance(5);
  const freshRelease = h.hostNowUs();
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: freshRelease });
  assert.equal(h.store.classifyUtterance(`${grant2}:${freshPress}`, freshRelease, h.wallNow(),
    { startUs: freshPress, endMs: Math.floor(freshRelease / 1000) }).kind, "released",
    "fresh hold on grant2 is delivered cleanly");
  h.store.settlePendingRelease(`${grant2}:${freshPress}`);

  // B) Name changes owner directly while idle after a reply rotation, then a later fresh hold delivers.
  h.advance(5);
  await playReply("Second reply.");
  const grant3 = serve();
  assert.notEqual(grant3, grant2);
  h.advance(2);
  const stalePress3 = h.hostNowUs();
  h.advance(2);
  const staleRelease3 = h.hostNowUs();
  roster = [{ ...rosterAgent("Nova"), name: "Steve" }, rosterAgent("Luna")];
  h.store.publish();
  const grant4 = serve();
  assert.notEqual(grant4, grant3);
  h.advance(2);
  const nextPress = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: nextPress });
  h.advance(5);
  const nextRelease = h.hostNowUs();
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: nextRelease });
  assert.equal(h.store.classifyUtterance(`${grant3}:${stalePress3}`, staleRelease3, h.wallNow() - 10_000,
    { startUs: stalePress3, endMs: Math.floor(staleRelease3 / 1000) }).kind, "rejected");
  assert.equal(h.store.classifyUtterance(`${grant4}:${nextPress}`, nextRelease, h.wallNow(),
    { startUs: nextPress, endMs: Math.floor(nextRelease / 1000) }).kind, "released");
});

test("rolling direct-grant window clears on microphone loss, listener replacement, retireCapture, backend switch, Voice off, captureSeconds edit, and Always-on conversation", t => {
  const speechDirectory = tempDir("voice-rolling-invalidation-");
  t.after(() => rmSync(speechDirectory, { recursive: true, force: true }));
  const h = harness({
    speechDirectory, config: { listeningMode: "push-to-talk", backend: "fluidaudio" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG, VOICE_CONVERSATION_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, async synthesize() { assert.fail("Unexpected synthesis"); } },
    },
  });
  t.after(() => h.store.reset());
  const finch = mkSession({ id: "finch-invalidation", name: "Finch", runtime: "sdk", state: "idle", task: null });
  h.store.connectConversation({
    registry: {
      getSession: id => id === finch.id ? finch : undefined, getTask: () => undefined, listResidentRuns: () => [],
      actionablePendingReviews: () => [], operatorReplyIdentity: () => "episode", subscribe: () => () => {},
    },
    operatorName: () => "Avery", retract() {}, submit: () => assert.fail("Unexpected turn"),
  });
  let currentOwner = listenerId;
  const sup1 = fixtureVoiceSupervisor();
  const sup2 = fixtureVoiceSupervisor();
  h.store.speech.supervised(sup1.instance, "started", sup1.proof("started"));
  h.store.speech.supervised(sup2.instance, "started", sup2.proof("started"));
  let currentInstance = sup1.instance;

  const hello = (patch: Partial<VoiceListenerHello> = {}, owner = currentOwner, instance = currentInstance) =>
    h.store.acceptHello(owner, { ...HELLO, backend: "fluidaudio", version: "4.3", configurableCapture: true,
      speech: { audio: true, systemVoices: [] }, ...patch }, instance);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  const armAndRetire = () => {
    h.advance(2);
    assert.ok(hello().ok);
    report();
    const dir = h.store.directive();
    assert.ok(dir.localHold);
    h.store.directiveServed(currentOwner, dir);
    const grant = dir.localHold.grant;
    h.advance(2);
    const press = h.hostNowUs();
    h.advance(2);
    const release = h.hostNowUs();
    // Safe operational rotation into the rolling window.
    h.advance(2);
    h.setConfig({ listeningMode: "always-on", muted: false });
    h.store.publish();
    assert.equal(h.store.directive().localHold, undefined);
    h.advance(2);
    h.setConfig({ listeningMode: "push-to-talk", muted: false });
    h.store.publish();
    report();
    const next = h.store.directive();
    assert.ok(next.localHold && next.localHold.grant !== grant);
    h.store.directiveServed(currentOwner, next);
    return { grant, press, release };
  };

  // 0) Control: without an invalidation boundary, the retired hold produced by `armAndRetire()` is accepted.
  {
    const hold = armAndRetire();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "released",
      "control: retired hold is accepted before any invalidation boundary crosses");
  }

  // 1) Microphone permission loss (listener denied/restricted, and shell-only denied) clears the rolling window.
  for (const microphone of ["denied", "restricted"] as const) {
    const hold = armAndRetire();
    h.advance(2);
    assert.ok(hello({ microphone }).ok);
    assert.equal(h.store.directive().localHold, undefined);
    h.advance(2);
    assert.ok(hello({ microphone: "granted" }).ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      `microphone=${microphone} clears the rolling window`);
  }
  {
    const hold = armAndRetire();
    h.advance(2);
    report({ microphone: "denied" });
    assert.ok(h.store.state().reasons.includes("microphone"));
    assert.equal(h.store.directive().localHold, undefined);
    h.advance(2);
    report({ microphone: "granted" });
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "shell-reported microphone denial clears the rolling window even when listener hello stays granted");
  }

  // 2) Listener replacement with a different speechInstance clears the rolling window.
  {
    const hold = armAndRetire();
    currentInstance = sup2.instance;
    h.advance(2);
    assert.ok(hello({}, currentOwner, currentInstance).ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "replacing speechInstance clears the rolling window");
  }

  // 3) retireCapture clears the rolling window even if the same listener re-hellos.
  {
    const hold = armAndRetire();
    h.store.retireCapture(currentInstance);
    h.advance(2);
    assert.ok(hello({}, currentOwner, currentInstance).ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "retireCapture clears the rolling window");
  }

  // 4) Replacing listener ownerId (after lapse) clears the rolling window, even if the prior owner later returns.
  {
    const priorOwner = currentOwner;
    const hold = armAndRetire();
    h.elapseWithoutTimers(VOICE_HELLO_LAPSE_MS + 1);
    currentOwner = crypto.randomUUID();
    assert.ok(hello({}, currentOwner, currentInstance).ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "replacing listener ownerId rejects prior owner's retired grant");
    h.elapseWithoutTimers(VOICE_HELLO_LAPSE_MS + 1);
    currentOwner = priorOwner;
    assert.ok(hello({}, currentOwner, currentInstance).ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "prior owner returning within holdLimitMs still cannot use a retired grant cleared on owner change");
  }

  // 5) Backend deselection clears the rolling window.
  {
    const hold = armAndRetire();
    h.setConfig({ backend: "sherpa-onnx" });
    h.store.publish();
    h.setConfig({ backend: "fluidaudio" });
    h.advance(2);
    assert.ok(hello().ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "deselecting backend clears the rolling window");
  }

  // 6) Turning Voice off clears the rolling window.
  {
    const hold = armAndRetire();
    h.flags.delete("voice");
    h.store.publish();
    h.flags.add("voice");
    h.advance(2);
    assert.ok(hello().ok);
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "disabling Voice clears the rolling window");
  }

  // 7) captureSeconds change clears the rolling window.
  {
    const hold = armAndRetire();
    h.setConfig({ captureSeconds: 120 });
    h.store.publish();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "captureSeconds edit clears the rolling window");
  }

  // 8) Switching into an Always-on conversation clears the rolling window (stays cleared after ending).
  {
    const hold = armAndRetire();
    assert.ok(hello({
      reportsSpeechOnset: true,
      interruption: { method: "near-end-v1", inputDevice: VOICE_CONFIG_DEFAULTS.inputDevice, route: crypto.randomUUID() },
    }).ok);
    h.setConfig({ listeningMode: "always-on", muted: false });
    h.store.publish();
    const conv = h.store.state().conversation!;
    assert.equal(h.store.conversation!.change({ action: "start", sessionId: finch.id, generation: conv.generation }), null);
    assert.ok(h.store.directive().conversation?.generation !== undefined);
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "retired hold is rejected during an Always-on conversation");
    const connected = h.store.state().conversation!;
    assert.equal(h.store.conversation!.change({ action: "end", sessionId: finch.id, generation: connected.generation }), null);
    h.setConfig({ listeningMode: "push-to-talk", muted: false });
    h.store.publish();
    report();
    assert.equal(classifyDirectHold(h.store, hold.grant, hold.press, hold.release).kind, "rejected",
      "Always-on conversation cleared the rolling window even after returning to push-to-talk");
  }
});

test("retired direct-grant withdrawal boundaries enforce exact microsecond cutoffs for press and release", t => {
  const h = shellHoldFixture(t);
  const reportCurrent = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3" });
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession, reportedAtHostUs: h.store.hostNowUs(), ...patch });
  };
  const serveCurrent = () => {
    const dir = h.store.directive();
    assert.ok(dir.localHold);
    h.store.directiveServed(listenerId, dir);
    return dir.localHold.grant;
  };
  const retireAndSwitchBack = () => {
    const withdrawnAtUs = h.store.hostNowUs();
    h.setConfig({ listeningMode: "always-on", muted: false });
    h.store.publish();
    assert.equal(h.store.directive().localHold, undefined);
    h.advance(2);
    h.setConfig({ listeningMode: "push-to-talk", muted: false });
    h.store.publish();
    reportCurrent();
    return withdrawnAtUs;
  };

  // 1) releaseUs === withdrawnAtUs WITH a shell-confirmed release in `this.releases` is accepted.
  {
    const grant = serveCurrent();
    const press = h.nextTimestamp();
    reportCurrent({ pushToTalk: true, pushToTalkPressedAtHostUs: press });
    const release = h.nextTimestamp();
    reportCurrent({ pushToTalk: false, pushToTalkReleasedAtHostUs: release });
    assert.equal(h.store.releasedCapture(`${grant}:${press}`)?.at, Math.floor(release / 1000));
    // Retire at the exact same host microsecond as the confirmed key-up.
    const withdrawnAtUs = retireAndSwitchBack();
    assert.equal(withdrawnAtUs, release);
    const replacement = serveCurrent();
    assert.notEqual(replacement, grant);
    assert.equal(classifyDirectHold(h.store, grant, press, release).kind, "released",
      "releaseUs === withdrawnAtUs is accepted when key-up was already confirmed before withdrawal");
  }

  // 2) Unconfirmed release boundary: press === grantFromUs - 1, press === withdrawnAtUs,
  //    releaseUs === withdrawnAtUs, and releaseUs === withdrawnAtUs + 1 are all rejected;
  //    exact lower bound press === grantFromUs and exact upper bound releaseUs === withdrawnAtUs - 1 are accepted.
  {
    // Rotate to an unserved grant first so `grantFromUs` is captured at the exact moment `serveCurrent()` runs.
    retireAndSwitchBack();
    h.advance(2);
    const grantFromUs = h.store.hostNowUs();
    const grant = serveCurrent();
    const earlyRelease = grantFromUs + 1500;
    h.advance(2);
    const validPress = h.store.hostNowUs();
    h.advance(4);
    const withdrawnAtUs = retireAndSwitchBack();
    const replacement = serveCurrent();
    assert.notEqual(replacement, grant);
    assert.ok(earlyRelease < validPress && validPress < withdrawnAtUs);
    assert.equal(classifyDirectHold(h.store, grant, grantFromUs - 1, withdrawnAtUs - 1).kind, "rejected",
      "press one microsecond before grant issuance is rejected on a retired grant");
    assert.equal(classifyDirectHold(h.store, grant, withdrawnAtUs, withdrawnAtUs + 1000).kind, "rejected",
      "press exactly at withdrawnAtUs is rejected on a retired grant");
    assert.equal(classifyDirectHold(h.store, grant, validPress, withdrawnAtUs).kind, "rejected",
      "unconfirmed releaseUs === withdrawnAtUs is rejected on a retired grant");
    assert.equal(classifyDirectHold(h.store, grant, validPress, withdrawnAtUs + 1).kind, "rejected",
      "releaseUs one microsecond past withdrawnAtUs is rejected on a retired grant");
    assert.equal(classifyDirectHold(h.store, grant, grantFromUs, earlyRelease).kind, "released",
      "press at exact grantFromUs is accepted on a retired grant");
    assert.equal(classifyDirectHold(h.store, grant, validPress, withdrawnAtUs - 1).kind, "released",
      "unconfirmed releaseUs one microsecond before withdrawnAtUs is accepted");
  }
});

test("talk-key interrupt fires interruptForPress, conversation.input.interrupt, and its warning log once per press", async t => {
  const home = tempDir("voice-interrupt-reentry-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const finch = mkSession({ id: "finch", name: "Finch", runtime: "sdk", state: "idle", task: null });
  const h = harness({
    speechDirectory, syncWallClock: true, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG, VOICE_CONVERSATION_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  t.after(() => h.store.reset());
  h.store.connectConversation({
    registry: {
      getSession: id => id === finch.id ? finch : undefined,
      getTask: () => undefined, listResidentRuns: () => [],
      actionablePendingReviews: () => [], operatorReplyIdentity: () => "episode", subscribe: () => () => {},
    },
    operatorName: () => "Avery", retract() {}, submit: () => assert.fail("Unexpected turn"),
  });
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession,
      reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();

  const line = h.store.speech.open("audition", "Active spoken reply.", null);
  assert.ok(line);
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.store.speech.held, true);
  assert.equal(h.store.speech.live?.id, line.id);

  const interruptForPressSpy = t.mock.method(h.store.speech, "interruptForPress");
  const convInterruptSpy = t.mock.method(h.store.conversation!.input, "interrupt");
  const warnings: string[] = [];
  t.mock.method(console, "warn", (msg: string) => { warnings.push(String(msg)); });

  h.advance(10);
  const press = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press });

  const interruptLogs = warnings.filter(line => line.includes(`[voice] talk key interrupted a spoken reply pressUs=${press}`));
  assert.equal(interruptForPressSpy.mock.callCount(), 1, "interruptForPress must not re-enter synchronously");
  assert.equal(convInterruptSpy.mock.callCount(), 1, "conversation.input.interrupt must fire once per talk-key interrupt");
  assert.deepEqual(convInterruptSpy.mock.calls[0]!.arguments, [press, line.id]);
  assert.equal(interruptLogs.length, 1, "talk-key interrupt must log once");

  // Re-publishing while the same press remains down and stopping must not fire or log again.
  h.store.publish();
  assert.equal(interruptForPressSpy.mock.callCount(), 1);
  assert.equal(convInterruptSpy.mock.callCount(), 1);
  assert.equal(warnings.filter(line => line.includes(`[voice] talk key interrupted a spoken reply pressUs=${press}`)).length, 1);
});

test("unsettled daemon draining releases defer spoken replies when dictation POST was missed, and resume on settlement or grace expiry", async t => {
  const home = tempDir("voice-draining-defer-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const h = harness({
    speechDirectory, syncWallClock: true, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession,
      reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

  const armed = h.store.directiveFor(instance);
  assert.ok(armed.localHold);
  h.store.directiveServed(listenerId, armed);
  const grant = armed.localHold.grant;

  // 1) Key-down and key-up recorded on the daemon WITHOUT any noteDictation(1) from the listener.
  h.advance(5);
  const press1 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press1 });
  h.advance(50);
  const release1 = h.hostNowUs();
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: release1 });
  assert.equal(h.store.drainingRevisions().includes(`${grant}:${press1}`), true);
  assert.equal(h.store.dictationOpen(), false, "listener never posted dictation open");
  assert.equal(h.store.pendingReleaseOpen(), true, "daemon tracks unsettled key-up release");

  // A spoken reply opened now must defer while the release is unsettled.
  const line1 = h.store.speech.open("audition", "Deferred during missed dictation.", null);
  assert.ok(line1);
  await flush();
  assert.equal(line1.state, "preparing", "speech handoff defers while unsettled release is draining");
  assert.equal(h.store.speech.held, false);

  // Stale idle poll carrying open=0, seq=0 must not prematurely clear the pending release.
  h.store.noteDictation(listenerId, "0", "0");
  await flush();
  assert.equal(h.store.pendingReleaseOpen(), true);
  assert.equal(line1.state, "preparing");

  // Settling the release (as /voice/utterances or /voice/listener/dropped does) resumes playback
  // even though the release record stays in this.releases for validation.
  h.store.settlePendingRelease(`${grant}:${press1}`);
  await flush();
  assert.equal(h.store.drainingRevisions().includes(`${grant}:${press1}`), true, "settled release stays for validation");
  assert.equal(h.store.pendingReleaseOpen(), false);
  assert.equal(line1.state, "ready", "speech hands off once the pending release settles");
  const pause1 = h.store.directiveFor(instance);
  h.store.directiveServed(listenerId, pause1);
  h.store.acknowledgeDirective(listenerId, pause1.revision);
  assert.equal(h.store.speech.event(line1.id, instance, "ended", "finished"), "accepted");

  // 2) Short silent tap: a fresh zero-open observation (seq > 0) clears the pending release immediately.
  const armed2 = h.store.directiveFor(instance);
  assert.ok(armed2.localHold);
  h.store.directiveServed(listenerId, armed2);
  h.advance(5);
  const press2 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press2 });
  h.advance(20);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  const line2 = h.store.speech.open("audition", "After silent tap.", null);
  assert.ok(line2);
  await flush();
  assert.equal(line2.state, "preparing");
  h.store.noteDictation(listenerId, "0", "2");
  await flush();
  assert.equal(line2.state, "ready", "fresh zero-open dictation clears silent tap immediately");
  const pause2 = h.store.directiveFor(instance);
  h.store.directiveServed(listenerId, pause2);
  h.store.acknowledgeDirective(listenerId, pause2.revision);
  assert.equal(h.store.speech.event(line2.id, instance, "ended", "finished"), "accepted");

  // 3) If neither settlement nor zero-open arrives, deferral is strictly bounded by VOICE_DICTATION_HANDOFF_GRACE_MS.
  const armed3 = h.store.directiveFor(instance);
  assert.ok(armed3.localHold);
  h.store.directiveServed(listenerId, armed3);
  h.advance(5);
  const press3 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press3 });
  h.advance(20);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  const line3 = h.store.speech.open("audition", "After grace expires.", null);
  assert.ok(line3);
  await flush();
  assert.equal(line3.state, "preparing");
  // Keep hello and shell report fresh while waiting through the 30 s drain grace.
  for (const step of [10_000, 10_000, 9_900]) {
    h.advance(step);
    assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
      speech: { audio: true, systemVoices: [] } }, instance).ok);
    report();
    await flush();
  }
  assert.equal(line3.state, "preparing", "still deferred just before grace expires");
  h.advance(200);
  await flush();
  assert.equal(line3.state, "ready", "bounded grace expiry wakes and hands off waiting speech");
  const pause3 = h.store.directiveFor(instance);
  h.store.directiveServed(listenerId, pause3);
  h.store.acknowledgeDirective(listenerId, pause3.revision);
  assert.equal(h.store.speech.event(line3.id, instance, "ended", "finished"), "accepted");

  // 4) A classic hold whose directive was never served to a listener cannot be draining, so it
  // does not defer waiting speech on key-up.
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "sherpa-onnx",
    speech: { audio: true, systemVoices: [] } }, instance).ok);
  h.advance(5);
  const unservedPress = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: unservedPress });
  h.advance(20);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  assert.equal(h.store.pendingReleaseOpen(), false, "unserved hold does not mark pendingReleaseOpen");
  const line4 = h.store.speech.open("audition", "Unserved hold does not defer.", null);
  assert.ok(line4);
  await flush();
  assert.equal(line4.state, "ready", "speech hands off immediately after an unserved hold");
});

test("queued spoken replies wait through the post-dictation grace and re-defer on rapid back-to-back holds", async t => {
  const home = tempDir("voice-post-dictation-grace-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const h = harness({
    speechDirectory, syncWallClock: true, config: { listeningMode: "push-to-talk" },
    flags: new Set([...ALL_FLAGS, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
    announcementClaims: { admit: () => true, handOff: () => true, handedOff: () => false, inheritHandoff: () => {} },
  });
  t.after(() => h.store.reset());
  const { instance, proof } = fixtureVoiceSupervisor();
  h.store.speech.supervised(instance, "started", proof("started"));
  assert.ok(h.store.acceptHello(listenerId, { ...HELLO, backend: "fluidaudio", version: "4.3",
    configurableCapture: true, speech: { audio: true, systemVoices: [] } }, instance).ok);
  const report = (patch: Partial<VoiceShellReport> = {}) => {
    h.store.acceptShellReport({ ...REPORT, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey,
      capabilities: { hotkey: { available: true, reason: null } },
      pushToTalkSession: h.store.state().pushToTalkSession,
      reportedAtHostUs: h.hostNowUs(), ...patch });
  };
  report();
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const openAnnouncement = (key: string) => {
    const job = h.store.speech.open("announcement", "", null, {
      eventKey: key, priority: "background", voice: { engine: "neural", id: VOICE_SPEECH_NEURAL_VOICES[0]!.id },
      speaker: "session:agent", kind: "update", valid: () => true, render: () => "Build finished.",
    });
    assert.ok(job);
    return job;
  };

  // Hold #1 (focused-editor dictation, no Cancel window): reply queues during the hold.
  const armed1 = h.store.directiveFor(instance);
  assert.ok(armed1.localHold);
  h.store.directiveServed(listenerId, armed1);
  h.advance(5);
  const press1 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press1 });
  h.store.noteDictation(listenerId, "1", "1");
  const reply = openAnnouncement("report:back-to-back");
  await flush();
  assert.equal(reply.state, "preparing");

  // Release and settle hold #1 (no Cancel window active).
  h.advance(100);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  h.store.settlePendingRelease(`${armed1.localHold.grant}:${press1}`);
  h.store.noteDictation(listenerId, "0", "2");
  await flush();

  // Immediately and 590 ms later (observed rapid back-to-back hold gap), reply must still wait.
  assert.equal(reply.state, "preparing", "queued reply must not steal the speaker immediately after dictation settles");
  assert.equal(h.store.speech.held, false);
  h.advance(590);
  await flush();
  assert.equal(reply.state, "preparing", "queued reply stays deferred across a 590 ms gap between holds");

  // Hold #2 starts inside the grace window -> cancels grace cleanly and re-defers the reply.
  const press2 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press2 });
  h.store.noteDictation(listenerId, "1", "3");
  h.advance(300);
  await flush();
  assert.equal(reply.state, "preparing", "second hold keeps queued reply deferred even past original grace window");

  // Release and settle hold #2 -> arms a fresh 700 ms post-dictation grace.
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  h.store.settlePendingRelease(`${armed1.localHold.grant}:${press2}`);
  h.store.noteDictation(listenerId, "0", "4");
  await flush();
  assert.equal(reply.state, "preparing");
  h.advance(699);
  await flush();
  assert.equal(reply.state, "preparing", "reply still waits 1 ms before the fresh grace window expires");
  h.advance(1);
  await flush();
  assert.equal(reply.state, "ready", "reply hands off cleanly once the post-dictation grace expires");
  assert.equal(h.store.speech.event(reply.id, instance, "ended", "finished"), "accepted");

  // Immediate operator/routing speech (`audition`, `confirmation`) is NOT delayed by post-dictation grace.
  const armed3 = h.store.directiveFor(instance);
  assert.ok(armed3.localHold);
  h.store.directiveServed(listenerId, armed3);
  h.advance(5);
  const press3 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press3 });
  h.store.noteDictation(listenerId, "1", "5");
  h.advance(50);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  h.store.settlePendingRelease(`${armed3.localHold.grant}:${press3}`);
  h.store.noteDictation(listenerId, "0", "6");
  const sample = h.store.speech.open("audition", "Immediate sample.", null);
  assert.ok(sample);
  await flush();
  assert.equal(sample.state, "ready", "non-announcement speech is not delayed by post-dictation grace");
  assert.equal(h.store.speech.event(sample.id, instance, "ended", "finished"), "accepted");

  // When a Cancel window IS active at settlement, post-dictation grace does not arm.
  const armed4 = h.store.directiveFor(instance);
  assert.ok(armed4.localHold);
  h.store.directiveServed(listenerId, armed4);
  h.advance(5);
  const press4 = h.hostNowUs();
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: press4 });
  h.store.noteDictation(listenerId, "1", "7");
  const replyWithCancel = openAnnouncement("report:with-cancel-window");
  h.advance(50);
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: h.hostNowUs() });
  h.store.setCancelWindowOpen(true, 4_000);
  h.store.settlePendingRelease(`${armed4.localHold.grant}:${press4}`);
  h.store.noteDictation(listenerId, "0", "8");
  await flush();
  assert.equal(replyWithCancel.state, "preparing");
  h.store.setCancelWindowOpen(false);
  await flush();
  assert.equal(replyWithCancel.state, "ready", "after a Cancel window closes, queued reply hands off without an extra grace");
});

test("the wake word state is published on every change and goes out when a listener never finishes its phrase", t => {
  const h = harness({ flags: new Set(["voice", VOICE_WAKE_WORD_FLAG]), config: { wakeWordRequired: true, showTranscript: false } });
  t.after(() => h.store.reset());
  h.store.acceptHello(listenerId, HELLO);
  const shown = () => h.published.map(state => state.wakeWord?.heard).filter((heard, i, all) => heard !== all[i - 1]);
  assert.deepEqual(h.store.state().wakeWord, { word: "Houston", heard: false });
  h.published.length = 0;
  const onset = h.hostNowUs();
  const grant = h.store.directive().revision;
  const say = (text: string) => h.store.reportTranscript(listenerId, grant, { phase: "words", onset, text });
  say("Steve, check the build");
  assert.equal(h.published.length, 0, "speech without the word publishes nothing");
  say("Houston, Steve");
  assert.deepEqual(shown(), [true]);
  // Each report keeps it lit, and publishes nothing more.
  const count = h.published.length;
  h.advance(WAKE_PHRASE_HEARD_MS - 1000);
  h.store.acceptHello(listenerId, HELLO);
  say("Houston, Steve, check the build");
  h.advance(WAKE_PHRASE_HEARD_MS - 1000);
  h.store.acceptHello(listenerId, HELLO);
  assert.equal(h.store.state().wakeWord?.heard, true);
  assert.ok(h.published.slice(count).every(state => state.wakeWord?.heard));
  h.advance(1000);
  assert.deepEqual(shown(), [true, false], "a lost finish puts it out on its own");
  // Only the light went out: the phrase is still open for routing.
  assert.equal(h.store.hearWakeWord("Houston", listenerId, grant, onset), "Steve, check the build");
  h.store.finishWakePhrase(listenerId, grant, onset);
  assert.equal(h.store.hearWakeWord("Houston", listenerId, grant, onset), undefined);
});

test("the wake word field is absent unless listening needs the word, and a change to it is a new state", t => {
  const h = harness({ flags: new Set(["voice", VOICE_WAKE_WORD_FLAG]), config: { wakeWordRequired: true } });
  t.after(() => h.store.reset());
  assert.equal(h.store.state().mode, "unavailable");
  assert.equal("wakeWord" in h.store.state(), false, "no listener");
  assert.equal(h.store.state().alwaysOnWakeWord, "Houston", "hints still show the word");
  h.store.acceptHello(listenerId, HELLO);
  const state = h.store.state();
  assert.deepEqual(state.wakeWord, { word: "Houston", heard: false });
  assert.notEqual(canonicalVoiceState(state), canonicalVoiceState({ ...state, wakeWord: { word: "Houston", heard: true } }));
  assert.notEqual(canonicalVoiceState(state), canonicalVoiceState({ ...state, wakeWord: { word: "Jupiter", heard: false } }));
  assert.notEqual(canonicalVoiceState(state), canonicalVoiceState({ ...state, alwaysOnWakeWord: "Jupiter" }));
  for (const [patch, context] of [[{ muted: true }, "muted"], [{ muted: false, wakeWordRequired: false }, "not required"],
    [{ wakeWordRequired: true, listeningMode: "push-to-talk" }, "Push-to-talk"]] as const) {
    h.setConfig(patch);
    assert.equal("wakeWord" in h.store.state(), false, context);
    assert.equal(h.store.state().alwaysOnWakeWord, context === "muted" ? "Houston" : undefined, context);
  }
  h.setConfig({ listeningMode: "always-on" });
  h.store.acceptShellReport({ ...REPORT, callActive: true });
  assert.equal(h.store.state().mode, "auto-muted");
  assert.equal("wakeWord" in h.store.state(), false, "on a call");
  assert.equal(h.store.state().alwaysOnWakeWord, "Houston", "on a call");
  h.store.acceptShellReport(REPORT);
  h.flags.delete(VOICE_WAKE_WORD_FLAG);
  assert.equal("wakeWord" in h.store.state(), false, "the flag is off");
  assert.equal("alwaysOnWakeWord" in h.store.state(), false, "the flag is off");
});

test("hints leave the wake word out during a conversation, which needs none", t => {
  const { h, finch, conversation } = conversationBeforeLeaseExpiry(t);
  h.flags.add(VOICE_WAKE_WORD_FLAG);
  h.setConfig({ wakeWordRequired: true, listeningMode: "always-on" });
  assert.equal(h.store.conversation!.current?.sessionId, finch.id);
  assert.equal(h.store.state().alwaysOnWakeWord, undefined);
  assert.equal(h.store.conversation!.change({ action: "end", sessionId: finch.id, generation: conversation().generation }), null);
  assert.equal(h.store.state().alwaysOnWakeWord, "Houston");
});
