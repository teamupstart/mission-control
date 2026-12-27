import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import test, { before } from "node:test";
import { Hono } from "hono";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import {
  VOICE_CONFIG_DEFAULTS,
  VOICE_FLAG,
  VOICE_LOCAL_HOLDS_FLAG,
  VOICE_MODEL_STATE_NONE,
  type VoiceConfig,
  type VoiceShellReport,
} from "../src/shared/voice.ts";
import { SPEAKER_VOICE_IDS, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import type { VoiceAnswer } from "../src/shared/voice-answers.ts";
import type { VoiceDecisionResult } from "../src/shared/voice-decide.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { VoiceCard, VoiceUtterance } from "../src/shared/voice-routing.ts";
import type { VoiceQuestions } from "../src/server/voice/questions.ts";
import { VoiceRouter } from "../src/server/voice/router.ts";
import { registerVoiceUtteranceRoutes } from "../src/server/voice/routes.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { ensureToken } from "../src/server/auth.ts";
import { VoiceSettingsPanel } from "../src/web/components/VoiceSettingsPanel.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import type { VoiceConfigState } from "../src/web/useVoiceConfig.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import { tempDir } from "./temp-root.mjs";

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

function renderVoicePanel(config: VoiceConfig | null): string {
  const state = {
    config,
    error: null,
    update: async () => true,
    confirmedDecisionProvider: undefined,
    pendingDecisionProvider: undefined,
    keyReportVersion: "",
    observeProvider: () => true,
    clock: { observe: () => {} },
  } as unknown as VoiceConfigState;
  return renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: FEATURE_FLAGS_DEFAULTS },
      createElement(VoiceSettingsPanel, { state, voice: null, onNavigate: () => {} }),
    ),
  );
}

function cancelWindowOptions(html: string): { value: string; label: string; selected: boolean }[] {
  const select = html.match(/<select[^>]*aria-label="Cancel window"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  assert.ok(select, "Cancel window select should render");
  return Array.from(select.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g), (m) => ({
    value: m[1]!,
    label: m[3]!,
    selected: m[2]!.includes("selected"),
  }));
}

test("VoiceSettingsPanel lists 0.5 s and 1 s with existing choices, default 4 s, Off, and custom stored values", () => {
  const defaults = cancelWindowOptions(renderVoicePanel(VOICE_CONFIG_DEFAULTS));
  assert.deepEqual(
    defaults.map((o) => [o.value, o.label]),
    [
      ["0.5", "0.5 s"],
      ["1", "1 s"],
      ["2", "2 s"],
      ["3", "3 s"],
      ["4", "4 s"],
      ["5", "5 s"],
      ["6", "6 s"],
      ["8", "8 s"],
      ["10", "10 s"],
      ["15", "15 s"],
      ["20", "20 s"],
      ["30", "30 s"],
      ["off", "Off"],
    ],
  );
  assert.deepEqual(defaults.filter((o) => o.selected).map((o) => o.value), ["4"]);

  const half = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 0.5 } }));
  assert.deepEqual(half.filter((o) => o.selected).map((o) => o.value), ["0.5"]);

  const one = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 1 } }));
  assert.deepEqual(one.filter((o) => o.selected).map((o) => o.value), ["1"]);

  const off = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: false, seconds: 0.5 } }));
  assert.deepEqual(off.filter((o) => o.selected).map((o) => o.value), ["off"]);

  const custom = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 1.5 } }));
  assert.deepEqual(custom.filter((o) => o.selected).map((o) => o.value), ["1.5"]);
  assert.equal(custom.findIndex((o) => o.value === "1.5"), 2, "custom 1.5 s sorts between 1 s and 2 s");
});

const steve: SpokenName = {
  key: "task:steve",
  name: "Steve",
  kind: "session",
  sessionId: "steve",
  taskId: "steve",
  role: "",
  colorId: null,
  agent: "codex",
  state: "running",
};

function makeQuestion(id = "q-1"): ReviewItem {
  return {
    id,
    sessionId: steve.sessionId!,
    kind: "input",
    title: "Which database?",
    body: "",
    status: "pending",
    response: null,
    createdAt: 1,
    resolvedAt: null,
    decisions: [{
      id: "d-1",
      question: "Which database?",
      options: [
        { id: "sqlite", label: "SQLite", recommended: false },
        { id: "postgres", label: "Postgres", recommended: true },
      ],
      multiSelect: false,
      allowOther: true,
    }],
  };
}

function routerHarness(
  t: test.TestContext,
  initialWindow: VoiceConfig["cancelWindow"],
) {
  const startWall = 1_700_000_000_000;
  let elapsedMs = 0;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startWall });
  t.mock.method(performance, "now", () => elapsedMs);
  const tick = async (ms: number) => {
    elapsedMs += ms;
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  let windowConfig = { ...initialWindow };
  const cards = new Map<string, VoiceCard>();
  const delivered: { name: string; text: string }[] = [];
  const pendingQuestions: ReviewItem[] = [];
  const publishedAnswers = new Map<string, VoiceAnswer | null>();
  const resolvedAnswers: VoiceAnswer[] = [];
  const questions: VoiceQuestions = {
    pending: () => pendingQuestions,
    forSession: (sessionId) => pendingQuestions.filter((q) => q.sessionId === sessionId),
    resolve: async (answer) => {
      resolvedAnswers.push(answer);
      const index = pendingQuestions.findIndex((q) => q.id === answer.reviewId);
      if (index >= 0) pendingQuestions.splice(index, 1);
      return true;
    },
    publish: (reviewId, answer) => { publishedAnswers.set(reviewId, answer); },
    removeCompanion: () => {},
    open: () => {},
    confirmFocus: () => {},
  };
  const hostNowUs = () => 10_000_000 + elapsedMs * 1000;
  const router = new VoiceRouter(
    () => ({ backend: "fluidaudio", mode: "listening", roster: [steve] }),
    () => windowConfig,
    {
      deliver: async (target, text) => {
        delivered.push({ name: target.name, text });
        return "sent";
      },
    },
    (card) => { cards.set(card.id, card); },
    undefined,
    hostNowUs,
    questions,
  );
  t.after(() => router.reset());
  let seq = 0;
  const say = (text: string, id = `u-${++seq}`, extra: Partial<VoiceUtterance> = {}) => {
    const atUs = hostNowUs();
    return router.accept(
      { id, text, capturedAt: Date.now(), backend: "fluidaudio", words: [], ...extra },
      { startHostUs: atUs, speechStartHostUs: atUs },
    );
  };
  const setWindow = (next: VoiceConfig["cancelWindow"]) => { windowConfig = { ...next }; };
  return { router, cards, delivered, pendingQuestions, publishedAnswers, resolvedAnswers, say, tick, setWindow, hostNowUs };
}

test("0.5-second cancel window holds voice messages for 500 ms and honors cancel before expiry", async (t) => {
  const { router, cards, delivered, say, tick } = routerHarness(t, { enabled: true, seconds: 0.5 });

  await say("Steve, check the build", "msg-deliver");
  const pending = cards.get("msg-deliver");
  assert.equal(pending?.state, "pending");
  assert.equal(pending?.windowMs, 500);

  await tick(499);
  assert.deepEqual(delivered, [], "must not deliver before 500 ms");
  assert.equal(cards.get("msg-deliver")?.state, "pending");

  await tick(1);
  assert.deepEqual(delivered, [{ name: "Steve", text: "check the build" }]);
  assert.equal(cards.get("msg-deliver")?.state, "sent");

  // Spoken cancel inside the 500 ms window stops delivery.
  await say("Steve, abort via speech", "msg-cancel-speech");
  await tick(400);
  await say("cancel", "cancel-speech");
  assert.equal(cards.get("msg-cancel-speech")?.state, "cancelled");
  await tick(200);
  assert.equal(delivered.length, 1);

  // Explicit button cancel inside 500 ms stops delivery.
  await say("Steve, abort via click", "msg-cancel-click");
  await tick(450);
  assert.equal(router.cancel("msg-cancel-click"), true);
  assert.equal(cards.get("msg-cancel-click")?.state, "cancelled");
  await tick(200);
  assert.equal(delivered.length, 1);

  // Spoken cancel at 500 ms is too late.
  await say("Steve, late cancel", "msg-late");
  await tick(500);
  assert.equal(delivered.length, 2);
  await say("cancel", "cancel-late");
  assert.equal(cards.get("msg-late")?.state, "sent");
});

test("1-second cancel window retains 1000 ms timing and cancels past 500 ms", async (t) => {
  const { cards, delivered, say, tick } = routerHarness(t, { enabled: true, seconds: 1 });

  await say("Steve, hold full second", "msg-1s-deliver");
  assert.equal(cards.get("msg-1s-deliver")?.windowMs, 1000);
  await tick(500);
  assert.deepEqual(delivered, [], "1 s window must stay pending at 500 ms");
  await tick(499);
  assert.deepEqual(delivered, [], "1 s window must stay pending at 999 ms");
  await tick(1);
  assert.deepEqual(delivered, [{ name: "Steve", text: "hold full second" }]);

  await say("Steve, cancel at 700 ms", "msg-1s-cancel");
  await tick(700);
  await say("cancel", "cancel-1s");
  assert.equal(cards.get("msg-1s-cancel")?.state, "cancelled");
  await tick(500);
  assert.equal(delivered.length, 1);
});

test("voice answers honor 0.5-second, 1-second and Off cancel windows", async (t) => {
  const { cards, pendingQuestions, publishedAnswers, resolvedAnswers, say, tick, setWindow } =
    routerHarness(t, { enabled: true, seconds: 0.5 });

  const q1 = makeQuestion("q-half");
  pendingQuestions.push(q1);
  await say("Steve, option B", "ans-half-cancel");
  assert.equal(publishedAnswers.get("q-half")?.windowMs, 500);
  assert.equal(cards.get("ans-half-cancel")?.windowMs, 500);
  await tick(400);
  assert.equal(resolvedAnswers.length, 0);
  await say("cancel", "ans-cancel");
  assert.equal(publishedAnswers.get("q-half"), null);
  await tick(200);
  assert.equal(resolvedAnswers.length, 0);

  await say("Steve, option B", "ans-half-submit");
  assert.equal(publishedAnswers.get("q-half")?.windowMs, 500);
  await tick(499);
  assert.equal(resolvedAnswers.length, 0);
  await tick(1);
  assert.equal(resolvedAnswers.length, 1);
  assert.equal(resolvedAnswers[0]?.reviewId, "q-half");

  setWindow({ enabled: true, seconds: 1 });
  const q2 = makeQuestion("q-one");
  pendingQuestions.push(q2);
  await say("Steve, option A", "ans-one-cancel");
  assert.equal(publishedAnswers.get("q-one")?.windowMs, 1000);
  await tick(700);
  assert.equal(resolvedAnswers.length, 1);
  await say("cancel", "ans-one-cancel-cmd");
  assert.equal(publishedAnswers.get("q-one"), null);
  await tick(500);
  assert.equal(resolvedAnswers.length, 1, "a 1 s answer cancelled at 700 ms must not submit");
  assert.equal(pendingQuestions.some((q) => q.id === "q-one"), true, "the cancelled question stays pending");

  await say("Steve, option A", "ans-one-submit");
  assert.equal(publishedAnswers.get("q-one")?.windowMs, 1000);
  await tick(999);
  assert.equal(resolvedAnswers.length, 1);
  await tick(1);
  assert.equal(resolvedAnswers.length, 2);
  assert.equal(resolvedAnswers[1]?.reviewId, "q-one");

  setWindow({ enabled: false, seconds: 0.5 });
  const q3 = makeQuestion("q-off");
  pendingQuestions.push(q3);
  await say("Steve, option A", "ans-off-submit");
  assert.equal(resolvedAnswers.length, 3);
  assert.equal(resolvedAnswers[2]?.reviewId, "q-off");
});

test("Off delivers ordinary messages immediately while resend keeps its 4 s fallback and uses 0.5 s when enabled", async (t) => {
  const { cards, delivered, say, tick, setWindow } = routerHarness(t, { enabled: false, seconds: 0.5 });

  await say("Steve, immediate message", "msg-off");
  assert.deepEqual(delivered, [{ name: "Steve", text: "immediate message" }]);
  assert.equal(cards.get("msg-off")?.state, "sent");

  // Create an unsent message so resend has a source.
  await say("Will, dropped words", "msg-missed");
  await say("send that to Steve", "resend-off");
  assert.equal(cards.get("resend-off")?.state, "pending");
  assert.equal(cards.get("resend-off")?.windowMs, 4000);
  await tick(3999);
  assert.equal(delivered.length, 1);
  await tick(1);
  assert.equal(delivered.length, 2);

  // With 0.5 s enabled, a resend uses the configured 500 ms window.
  setWindow({ enabled: true, seconds: 0.5 });
  await say("Will, more dropped words", "msg-missed-2");
  await say("send that to Steve", "resend-half");
  assert.equal(cards.get("resend-half")?.state, "pending");
  assert.equal(cards.get("resend-half")?.windowMs, 500);
  await tick(499);
  assert.equal(delivered.length, 2);
  await tick(1);
  assert.equal(delivered.length, 3);
});

const steven: SpokenName = {
  key: "task:steven",
  name: "Steven",
  kind: "session",
  sessionId: "steven",
  taskId: "steven",
  role: "",
  colorId: null,
  agent: "codex",
  state: "running",
};

function resolvingRouteHarness(
  t: test.TestContext,
  options: {
    listeningMode?: VoiceConfig["listeningMode"];
    cancelWindow: VoiceConfig["cancelWindow"];
    roster?: SpokenName[];
    decider: () => Promise<VoiceDecisionResult>;
    pendingQuestions?: ReviewItem[];
  },
) {
  const home = tempDir("voice-resolving-defer-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  const token = ensureToken();
  const beforeConfig = getVoiceConfig();
  for (const flag of [VOICE_FLAG, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG] as const) {
    applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: false }));
  }
  setVoiceConfig({
    listeningMode: options.listeningMode ?? "push-to-talk",
    cancelWindow: options.cancelWindow,
    whenUnsure: "ask",
    speech: { playback: true, voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! } },
  });
  t.after(() => setVoiceConfig(beforeConfig));

  let now = 1_000_000;
  const wallBase = Date.now() - now;
  const timers: Array<{ fn: () => void; at: number }> = [];
  const store = new VoiceStateStore({
    speechDirectory,
    now: () => now,
    wallNow: () => wallBase + now,
    hostNowUs: () => now * 1000,
    enabled: (id) => id === VOICE_FLAG || id === VOICE_LOCAL_HOLDS_FLAG || id === VOICE_SPOKEN_REPLIES_FLAG,
    config: () => getVoiceConfig(),
    announcementClaims: {
      admit: () => true,
      handOff: () => true,
      handedOff: () => false,
      inheritHandoff: () => {},
    },
    setTimer: (fn, ms) => {
      const entry = { fn, at: now + ms };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      const idx = timers.indexOf(handle as (typeof timers)[number]);
      if (idx >= 0) timers.splice(idx, 1);
    },
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: {
        warm() {},
        stop() {},
        synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }),
      },
    },
  });
  store.useRoster(() => options.roster ?? [steve, steven]);
  t.after(() => store.reset());

  const { instance, proof } = fixtureVoiceSupervisor();
  store.speech.supervised(instance, "started", proof("started"));
  const listenerId = randomUUID();
  const hello = () => assert.ok(store.acceptHello(listenerId, {
    backend: "fluidaudio",
    version: "4.3",
    configurableCapture: true,
    devices: [],
    modelLoaded: true,
    microphone: "granted",
    speech: { audio: true, systemVoices: [] },
  }, instance).ok);
  hello();

  const shellReport = (patch: Partial<VoiceShellReport> = {}) => {
    store.acceptShellReport({
      capabilities: { hotkey: { available: true, reason: null } },
      microphone: null,
      callActive: false,
      pushToTalk: false,
      hotkeyError: null,
      registeredHotkey: getVoiceConfig().hotkey,
      reportedAtHostUs: now * 1000,
      pushToTalkSession: store.state().pushToTalkSession,
      ...patch,
    });
  };
  shellReport();

  const cards: VoiceCard[] = [];
  const delivered: Array<{ name: string; text: string }> = [];
  const pendingQuestions = options.pendingQuestions ?? [];
  const questions: VoiceQuestions = {
    pending: () => pendingQuestions,
    forSession: (sessionId) => pendingQuestions.filter((q) => q.sessionId === sessionId),
    resolve: async () => true,
    publish: () => {},
    removeCompanion: () => {},
    open: () => {},
    confirmFocus: () => {},
  };
  const app = new Hono();
  const router = registerVoiceUtteranceRoutes(
    app,
    {
      deliver: async (target, text) => {
        delivered.push({ name: target.name, text });
        return "sent";
      },
    },
    (card) => { cards.push(card); },
    { ask: () => options.decider() },
    questions,
    () => false,
    store,
  );
  t.after(() => router.reset());

  const flush = async () => {
    for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number) => {
    now += ms;
    for (let due = timers.find((entry) => entry.at <= now); due; due = timers.find((entry) => entry.at <= now)) {
      timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
    await flush();
  };
  let seq = 0;
  const postHoldUtterance = async (text: string, id = randomUUID()) => {
    const armed = store.directiveFor(instance);
    assert.ok(armed.localHold, "expected armed direct push-to-talk grant");
    store.directiveServed(listenerId, armed);
    now += 10;
    const pressUs = now * 1000;
    shellReport({ pushToTalk: true, pushToTalkPressedAtHostUs: pressUs });
    store.noteDictation(listenerId, "1", String(++seq));
    now += 100;
    const releaseUs = now * 1000;
    shellReport({ pushToTalk: false, pushToTalkReleasedAtHostUs: releaseUs });
    const revision = `${armed.localHold.grant}:${pressUs}`;
    const res = await app.request(`/voice/utterances?revision=${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        "x-harness-token": token,
        "x-voice-listener-id": listenerId,
        "x-voice-local-release-us": String(releaseUs),
        "x-voice-capture-start-host-us": String(pressUs),
        "x-voice-capture-end-host-ms": String(Math.floor(releaseUs / 1000)),
      },
      body: JSON.stringify({
        id,
        text,
        backend: "fluidaudio",
        capturedAt: wallBase + now - 50,
        words: [],
      }),
    });
    assert.equal(res.status, 200);
    store.noteDictation(listenerId, "0", String(++seq));
    await flush();
    return id;
  };
  const postAutomaticUtterance = async (text: string, id = randomUUID()) => {
    const armed = store.directiveFor(instance);
    assert.equal(armed.capture, true, "expected armed Always-on capture grant");
    store.directiveServed(listenerId, armed);
    now += 10;
    const startUs = now * 1000;
    now += 100;
    const endMs = now;
    const res = await app.request(`/voice/utterances?revision=${encodeURIComponent(armed.revision)}`, {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        "x-harness-token": token,
        "x-voice-listener-id": listenerId,
        "x-voice-capture-start-host-us": String(startUs),
        "x-voice-speech-start-host-us": String(startUs),
        "x-voice-capture-end-host-ms": String(endMs),
      },
      body: JSON.stringify({
        id,
        text,
        backend: "fluidaudio",
        capturedAt: wallBase + now - 50,
        words: [],
      }),
    });
    assert.equal(res.status, 200);
    await flush();
    return id;
  };
  const queueAnnouncement = (key: string, text = "Build finished.") => {
    const job = store.speech.open("announcement", "", null, {
      eventKey: key,
      priority: "background",
      voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! },
      speaker: "session:other",
      kind: "update",
      valid: () => true,
      render: () => text,
    });
    assert.ok(job);
    return job;
  };
  return { store, router, instance, listenerId, cards, delivered, flush, advance, postHoldUtterance, postAutomaticUtterance, queueAnnouncement };
}

function pendingDecision() {
  let resolve!: (value: VoiceDecisionResult) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<VoiceDecisionResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("a queued spoken reply waits across resolving seamlessly into the Cancel window with no handoff gap", async (t) => {
  const decision = pendingDecision();
  const h = resolvingRouteHarness(t, {
    cancelWindow: { enabled: true, seconds: 4 },
    decider: () => decision.promise,
  });

  // Phonetic ambiguity ("Steev" matches Steve and Steven) enters `resolving` asynchronously.
  const id = await h.postHoldUtterance("Steev, check the build");
  const reply = h.queueAnnouncement("report:resolving-to-cancel");
  await h.flush();

  assert.equal(reply.state, "preparing", "reply must wait while routing is resolving");
  assert.equal(h.store.speech.held, false, "speaker hold must not be taken during resolving");
  assert.ok(h.store.directiveFor(h.instance).localHold, "localHold must stay armed during resolving");

  // Resolve the model decision to Steve -> arms the 4 s Cancel Window.
  decision.resolve({
    rung: "openai",
    answers: [{ choice: steve.key, confidence: 0.99 }],
    detail: "picked Steve",
  });
  await h.router.resolution(id);
  await h.flush();

  assert.equal(reply.state, "preparing", "reply must stay deferred across resolving -> Cancel window with zero gap");
  assert.equal(h.store.speech.held, false);
  assert.ok(h.store.directiveFor(h.instance).localHold, "localHold stays armed for spoken Cancel");

  // Cancelling the pending card closes the Cancel window and releases the queued reply.
  assert.equal(h.router.cancel(id), true);
  await h.flush();
  assert.equal(reply.state, "ready", "reply hands off cleanly once the Cancel window closes");
});

test("resolving releases cleanly on unsure (with ask ahead of queued background replies), cancel, and Cancel window Off", async (t) => {
  // 1a) unsure in Always-on: `ask` ("Steve or Steven?") opens and plays ahead of a queued background reply.
  const unsureDecision = pendingDecision();
  const h1 = resolvingRouteHarness(t, {
    listeningMode: "always-on",
    cancelWindow: { enabled: true, seconds: 4 },
    decider: () => unsureDecision.promise,
  });
  const id1 = await h1.postAutomaticUtterance("Steev, check the build");
  const bg = h1.queueAnnouncement("report:after-unsure");
  await h1.flush();
  assert.equal(bg.state, "preparing");

  unsureDecision.resolve({
    rung: "openai",
    answers: [{ choice: null, confidence: 0.2 }],
    detail: "unsure",
  });
  await h1.router.resolution(id1);
  await h1.flush();
  const askJob = h1.store.speech.live;
  assert.equal(askJob?.purpose, "ask", "routing question opens and takes priority once resolving ends in unsure");
  assert.equal(askJob?.state, "ready", "routing question is not blocked by resolving or post-dictation grace");
  assert.equal(bg.state, "preparing", "queued background reply waits behind the routing question");
  assert.equal(h1.store.speech.event(askJob!.id, h1.instance, "ended", "finished"), "accepted");
  await h1.flush();
  assert.equal(bg.state, "ready", "queued background reply hands off once the routing question finishes");

  // 1b) unsure in Push-to-talk: resolving ends without `ask`, releasing queued reply cleanly.
  const pttUnsure = pendingDecision();
  const h1b = resolvingRouteHarness(t, {
    listeningMode: "push-to-talk",
    cancelWindow: { enabled: true, seconds: 4 },
    decider: () => pttUnsure.promise,
  });
  const id1b = await h1b.postHoldUtterance("Steev, check the build");
  const bgPtt = h1b.queueAnnouncement("report:after-unsure-ptt");
  await h1b.flush();
  assert.equal(bgPtt.state, "preparing");
  pttUnsure.resolve({ rung: "openai", answers: [{ choice: null, confidence: 0.2 }], detail: "unsure" });
  await h1b.router.resolution(id1b);
  await h1b.flush();
  assert.equal(bgPtt.state, "ready", "push-to-talk resolving -> unsure releases queued reply immediately");

  // 2) cancel while resolving: clears resolving and releases queued reply.
  const cancelDecision = pendingDecision();
  const h2 = resolvingRouteHarness(t, {
    cancelWindow: { enabled: true, seconds: 4 },
    decider: () => cancelDecision.promise,
  });
  const id2 = await h2.postHoldUtterance("Steev, cancel while resolving");
  const reply2 = h2.queueAnnouncement("report:after-cancel");
  await h2.flush();
  assert.equal(reply2.state, "preparing");
  assert.equal(h2.router.cancel(id2), true);
  await h2.flush();
  assert.equal(reply2.state, "ready", "cancelling a resolving card immediately releases queued replies");

  // 3) Cancel window Off: resolving sends immediately and releases queued reply.
  const offDecision = pendingDecision();
  const h3 = resolvingRouteHarness(t, {
    cancelWindow: { enabled: false, seconds: 4 },
    decider: () => offDecision.promise,
  });
  const id3 = await h3.postHoldUtterance("Steev, send without countdown");
  const reply3 = h3.queueAnnouncement("report:after-window-off");
  await h3.flush();
  assert.equal(reply3.state, "preparing");
  offDecision.resolve({
    rung: "openai",
    answers: [{ choice: steve.key, confidence: 0.99 }],
    detail: "picked Steve",
  });
  await h3.router.resolution(id3);
  await h3.flush();
  assert.deepEqual(h3.delivered, [{ name: "Steve", text: "send without countdown" }]);
  assert.equal(reply3.state, "ready", "resolving without a countdown releases queued replies once sent");

  // 4) matcher failure on question answer (`reserveAnswer` / `prepareAnswer`): clears resolving and releases queued reply.
  const qDecision = pendingDecision();
  const h4 = resolvingRouteHarness(t, {
    cancelWindow: { enabled: true, seconds: 4 },
    roster: [steve],
    pendingQuestions: [makeQuestion("q-match-fail")],
    decider: () => qDecision.promise,
  });
  // `postHoldUtterance` awaits `prepareAnswer`, so start it without awaiting until we inspect resolving.
  const answerPost = h4.postHoldUtterance("Steve, my answer is maybe something else");
  await h4.flush();
  const reply4 = h4.queueAnnouncement("report:after-answer-fail");
  await h4.flush();
  assert.equal(reply4.state, "preparing", "queued reply waits while answer matching is resolving");
  qDecision.reject(new Error("provider down"));
  await answerPost;
  // Advance past the 700 ms post-dictation grace that arms when dictation settles without a Cancel window.
  await h4.advance(700);
  assert.equal(reply4.state, "ready", "queued reply hands off once failed answer matching clears resolving");
});
