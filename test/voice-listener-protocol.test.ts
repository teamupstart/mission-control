import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import { deferred } from "./helpers/deferred.ts";
import assert from "node:assert/strict";
import test, { before, after, describe } from "node:test";
import { Hono } from "hono";
import { playRecording } from "../src/voice-listener/playback.ts";
import { recordingSegments } from "../src/voice-listener/segments.ts";
import { ListenerClient } from "../src/voice-listener/client.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { FakeVoiceListener } from "./helpers/fake-voice-listener.ts";
import { registerVoiceRoutes, registerVoiceUtteranceRoutes } from "../src/server/voice/routes.ts";
import { voiceStateStore, wireVoiceStateEvents } from "../src/server/voice/state.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { ensureToken } from "../src/server/auth.ts";
import { tokenPath } from "../src/shared/harness-runtime.mjs";
import {
  VOICE_CAPTURE_START_HEADER, VOICE_CAPTURE_END_HEADER, VOICE_HELD_REVISION_HEADER, VOICE_HELLO_LAPSE_MS,
  VOICE_RELEASE_REVISION_HEADER, VOICE_RELEASE_TIME_HEADER, VoiceShellReportSchema,
} from "../src/shared/voice.ts";
import { setVoiceConfig } from "../src/server/voice/config.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { VoiceNameRegistry, wireVoiceNameEvents } from "../src/server/voice/names.ts";
import { Registry } from "../src/server/registry.ts";
import { mkTask } from "./helpers/session-fixture.ts";

const app = new Hono();
registerVoiceRoutes(app);
const router = registerVoiceUtteranceRoutes(app, { deliver: async () => "queued" }, () => {});
applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
ensureToken();
const stop = wireVoiceStateEvents(() => {});
after(() => { stop(); router.reset(); });

for (const [backend, Client] of [["fluidaudio", FakeVoiceListener], ["sherpa-onnx", ListenerClient]] as const) {
  describe(backend + " listener protocol", () => {
    const listener = new Client("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
    const registry = new Registry();
    let stopNames: () => void;
    before(() => {
      setVoiceConfig({ muted: false, inputDevice: "built-in", backend: "auto" });
      voiceStateStore.reset();
      const names = new VoiceNameRegistry(registry, { now: Date.now, enabled: () => true, taskStored: () => true });
      stopNames = wireVoiceNameEvents(names, () => {});
    });
    after(() => stopNames());

    test("token-gated directives reflect capture, device and spoken roster changes, including a missed mute cycle", { timeout: 3000 }, async () => {
      assert.equal((await app.request("/voice/listener/directive")).status, 401);
      assert.ok((await listener.hello()).ok);
      setVoiceConfig({ muted: false });
      const initial = await listener.poll();
      assert.ok(initial.captureRevision && initial.captureRevision !== initial.revision);
      // The first-preview hold is on by default, so an untouched install's directive carries it.
      assert.deepEqual(initial, { revision: initial.revision, captureRevision: initial.captureRevision, speak: null, capture: true, inputDevice: "built-in", roster: [], endOfSpeechMs: 2000, separator: "bagel", pauseMs: null, firstPreviewVoicedMs: 300 });
      const words = [{ text: "hello", startMs: 0, endMs: 320 }];
      assert.deepEqual(await (await listener.utterance("hello", words, initial.revision)).json(), { accepted: true });
      const pending = listener.poll(initial.revision);
      await app.request("/api/voice/mute", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"muted":true}' });
      const muted = await pending;
      assert.equal(muted.capture, false);
      assert.deepEqual(await (await listener.utterance("hello", words, muted.revision)).json(), { accepted: false });
      setVoiceConfig({ muted: false });
      assert.notEqual((await listener.poll(initial.revision)).revision, initial.revision);

      const change = listener.poll((await listener.poll()).revision);
      await new Promise<void>((resolve) => setImmediate(resolve));
      registry.upsertTask(mkTask({ callSign: "Luna", status: "running", dispatchedAt: 10, sessionId: "sdk:luna" }));
      const named = await change;
      assert.deepEqual(named.roster, ["Luna"]);
      const device = listener.poll(named.revision);
      setVoiceConfig({ inputDevice: "system-default" });
      let directive = await device;
      assert.equal(directive.inputDevice, "system-default");
      const captureRevision = directive.captureRevision;
      assert.ok(captureRevision);
      const previousPoll = directive.revision;
      for (const endOfSpeechMs of [500, 5000, 2000] as const) {
        const waiting = listener.poll(directive.revision);
        setVoiceConfig({ endOfSpeechMs });
        const next = await waiting;
        assert.notEqual(next.revision, directive.revision);
        assert.equal(next.endOfSpeechMs, endOfSpeechMs);
        assert.equal(next.captureRevision, captureRevision);
        directive = next;
      }
      assert.deepEqual(await (await listener.utterance("hello", words, previousPoll)).json(), { accepted: true });
      assert.deepEqual(await (await listener.utterance("hello", words, captureRevision + ":99999")).json(), { accepted: false });
      assert.deepEqual(await (await listener.utterance("hello", words, named.revision)).json(), { accepted: false });
      // A decode started before the timing edits may finish afterward.
      assert.deepEqual(await (await listener.utterance("hello", words, captureRevision)).json(), { accepted: true });
      setVoiceConfig({ muted: true });
      setVoiceConfig({ endOfSpeechMs: 500, muted: false });
      assert.deepEqual(await (await listener.utterance("hello", words, captureRevision)).json(), { accepted: false });
      assert.deepEqual(await (await listener.utterance("hello", words, previousPoll)).json(), { accepted: false });
      setVoiceConfig({ endOfSpeechMs: 2000 });
    });

    test("the wake word is sent only while Always-on speech needs it, and a change keeps the capture grant", { timeout: 5000 }, async t => {
      const flag = (enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
      t.after(() => {
        setVoiceConfig({ wakeWordRequired: false, wakeWord: "Houston", listeningMode: "always-on" });
        flag(false);
      });
      assert.ok((await listener.hello()).ok);
      const today = await listener.poll();
      assert.ok(today.capture && !("wakeWord" in today));
      let directive = today;
      // Each change wakes the waiting listener. Neither the flag nor the switch is enough alone.
      const next = async (change: () => void) => {
        const waiting = listener.poll(directive.revision);
        await new Promise<void>(resolve => setImmediate(resolve));
        change();
        directive = await waiting;
        assert.equal(directive.captureRevision, today.captureRevision, "the microphone stays open");
        return directive.wakeWord;
      };
      flag(true);
      assert.equal((await listener.poll()).revision, today.revision);
      assert.equal(await next(() => setVoiceConfig({ wakeWordRequired: true })), "Houston");
      assert.equal(await next(() => setVoiceConfig({ wakeWord: "Pineapple" })), "Pineapple");
      assert.equal(await next(() => flag(false)), undefined);
      const { revision: _now, ...off } = directive;
      const { revision: _then, ...before } = today;
      assert.deepEqual(off, before, "with the gate off, the directive is today's");
      assert.equal(await next(() => flag(true)), "Pineapple");
      setVoiceConfig({ listeningMode: "push-to-talk" });
      assert.equal((await listener.poll()).wakeWord, undefined);
    });

    test("poll holds through identical hellos then returns unchanged at 25 seconds", async (t) => {
      assert.ok((await listener.hello()).ok);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const initial = await listener.poll();
      let answered = false;
      const response = listener.poll(initial.revision).then((value) => { answered = true; return value; });
      assert.ok((await listener.hello()).ok);
      t.mock.timers.tick(24_999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(answered, false);
      t.mock.timers.tick(1);
      assert.deepEqual(await response, initial);
    });

    test("disabling Voice returns 404 to an outstanding directive poll", { timeout: 3000 }, async (t) => {
      voiceStateStore.reset();
      t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true }); });
      assert.ok((await listener.hello()).ok);
      const current = await listener.poll();
      const pending = assert.rejects(listener.poll(current.revision), /404/);
      await new Promise<void>(resolve => setImmediate(resolve));
      applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
      await pending;
    });

    test("a terminal denial releases capture immediately while Setup retains the denial", async () => {
      voiceStateStore.reset();
      const replacement = new Client("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
      assert.ok((await listener.hello({ microphone: "denied" })).ok);
      assert.deepEqual(voiceStateStore.microphoneReading(), { permission: "denied", source: "listener" });
      await assert.rejects(listener.poll(), /409/);
      assert.ok((await replacement.hello()).ok, "first hello reported denial, so a retry can start immediately");
      setVoiceConfig({ muted: true });
      const initial = await replacement.poll();
      assert.equal(initial.capture, false);
      const pending = assert.rejects(replacement.poll(initial.revision), /409/);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok((await replacement.hello({ microphone: "denied" })).ok);
      await pending;
      assert.deepEqual(voiceStateStore.microphoneReading(), { permission: "denied", source: "listener" });
      assert.ok((await listener.hello()).ok, "an existing owner also releases its lease on denial");
      setVoiceConfig({ muted: false });
      const current = await listener.poll();
      assert.equal(current.capture, true);
      assert.notEqual(current.revision, initial.revision);
      assert.deepEqual(voiceStateStore.microphoneReading(), { permission: "granted", source: "listener" });
      assert.deepEqual(await (await replacement.utterance("hello", [], current.revision)).json(), { accepted: false });
    });

    test("a granted listener takes over immediately from a live helper without microphone access", async () => {
      const replacement = new Client("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
      setVoiceConfig({ muted: false });
      for (const permission of ["not-determined", "restricted", "unknown"] as const) {
        voiceStateStore.reset();
        assert.ok((await listener.hello({ microphone: permission })).ok);
        assert.deepEqual(voiceStateStore.microphoneReading(), { permission, source: "listener" });
        const waiting = await listener.poll();
        assert.equal(waiting.capture, false);
        assert.deepEqual(await (await listener.utterance("old", [], waiting.revision)).json(), { accepted: false });
        assert.ok((await listener.hello({ microphone: permission })).ok, "still sending heartbeats");
        const displaced = assert.rejects(listener.poll(waiting.revision), /409/);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok((await replacement.hello()).ok, "no heartbeat lapse is required");
        await displaced;
        const current = await replacement.poll();
        assert.equal(current.capture, true);
        assert.notEqual(current.revision, waiting.revision);
        assert.deepEqual(voiceStateStore.microphoneReading(), { permission: "granted", source: "listener" });
        assert.equal((await listener.hello({ microphone: permission })).status, 409);
        assert.deepEqual(await (await listener.utterance("old", [], current.revision)).json(), { accepted: false });
        assert.deepEqual(await (await replacement.utterance("fresh", [], current.revision)).json(), { accepted: true });
      }
    });
  });
}

test("switching backends releases the previous owner and refuses its heartbeats", async (t) => {
  const listener = new FakeVoiceListener("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "auto" });
  t.after(() => { setVoiceConfig({ backend: "auto" }); });
  const sherpa = new ListenerClient("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
  assert.ok((await listener.hello()).ok);
  const active = await listener.poll();
  assert.equal(active.capture, true);
  const stopped = assert.rejects(listener.poll(active.revision), /409/);
  await new Promise<void>(resolve => setImmediate(resolve));
  setVoiceConfig({ backend: "sherpa-onnx" });
  await stopped;
  assert.deepEqual(await (await listener.utterance("old", [], active.revision)).json(), { accepted: false });
  const refused = await listener.hello();
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "backend_not_selected");
  assert.ok((await sherpa.hello()).ok);
  const selected = await sherpa.poll();
  assert.equal(selected.capture, true);
  assert.notEqual(selected.revision, active.revision);
  assert.deepEqual(await (await sherpa.utterance("new", [], selected.revision)).json(), { accepted: true });
  setVoiceConfig({ backend: "auto" });
  assert.equal((await (await listener.hello()).json()).error, "listener_in_use");
});

test("sherpa waits for capture, discards a stale decode and posts the next file segment after a mute cycle", { timeout: 3000 }, async () => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: true, backend: "sherpa-onnx" });
  let resumed = false;
  const posts: { text: string; accepted: boolean; revision: string | null }[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const response = app.request(url, init);
    if (url.includes("directive?revision=")) {
      resumed = true;
      setVoiceConfig({ muted: false });
    }
    if (new URL(url).pathname === "/voice/utterances") {
      const { accepted } = await (await response).clone().json();
      posts.push({ text: JSON.parse(String(init.body)).text, accepted, revision: new URL(url).searchParams.get("revision") });
    }
    return response;
  });
  function* samples() {
    assert.ok(resumed, "speech detection waited for the released mute directive");
    yield { samples: Float32Array.of(1) };
    yield { samples: Float32Array.of(2) };
  }
  await playRecording(client, () => Object.assign(samples(), { exhausted: false }), async segment => {
    if (segment[0] === 1) {
      setVoiceConfig({ muted: true });
      setVoiceConfig({ muted: false });
    }
    return { text: segment[0] === 1 ? "stale" : "fresh", tokens: [], timestamps: [], durations: [] };
  });
  assert.deepEqual(posts.map(({ text, accepted }) => [text, accepted]), [["stale", false], ["fresh", true]]);
  assert.notEqual(posts[0]!.revision, posts[1]!.revision);
});

test("sherpa skips a blank decode and posts speech from the next file segment", async () => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "sherpa-onnx" });
  const posts: string[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    if (new URL(url).pathname === "/voice/utterances") posts.push(JSON.parse(String(init.body)).text);
    return app.request(url, init);
  });
  const blank = Float32Array.of(1);
  const speech = Float32Array.of(2);
  const decoded: Float32Array[] = [];
  await playRecording(client, () => Object.assign([{ samples: blank }, { samples: speech }].values(), { exhausted: false }), async segment => {
    decoded.push(segment);
    return { text: segment[0] === blank[0] ? " \t" : "check the build", tokens: [], timestamps: [], durations: [] };
  });
  assert.deepEqual(decoded, [blank, speech]);
  assert.deepEqual(posts, ["check the build"]);
});

test("sherpa says it boosts custom words and decodes each segment with the directive's vocabulary", async t => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "sherpa-onnx" });
  const customWords = [{ word: "kubectl", heardAs: ["cube control"], boost: "strong" as const }];
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  setVoiceConfig({ customWords });
  t.after(() => {
    setVoiceConfig({ customWords: [] });
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
  });
  let boosts: unknown;
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    if (new URL(url).pathname === "/voice/listener/hello") boosts = JSON.parse(String(init.body)).boostsVocabulary;
    return app.request(url, init);
  });
  const decoded: unknown[] = [];
  await playRecording(client, () => Object.assign([{ samples: Float32Array.of(1) }].values(), { exhausted: false }),
    async (_segment, _roster, vocabulary) => {
      decoded.push(vocabulary);
      return { text: "restart kubectl", tokens: [], timestamps: [], durations: [] };
    });
  assert.equal(boosts, true);
  assert.deepEqual(decoded, [customWords]);
});

test("a supervised direct grant survives a directive before heartbeat renewal and is revoked on supervisor exit", async t => {
  ensureNativeStateLockAddon();
  voiceStateStore.reset();
  Object.assign(process.env, fixtureSupervisorEnv);
  const supervisor = fixtureVoiceSupervisor();
  setVoiceConfig({ listeningMode: "push-to-talk", backend: "fluidaudio", muted: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: true });
  t.after(() => {
    voiceStateStore.reset();
    setVoiceConfig({ listeningMode: "always-on", backend: "auto" });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: false });
  });
  const monotonic = performance.now.bind(performance);
  let stallMs = 0;
  t.mock.method(performance, "now", () => monotonic() + stallMs);
  t.mock.method(voiceStateStore, "hostNowUs", () => voiceHostTimeUs() + stallMs * 1000);
  const token = ensureToken();
  const supervised = (state: "started" | "exited") => app.request("/voice/listener/supervised", {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": token, ...supervisor.headers(state) },
    body: JSON.stringify({ state, instance: supervisor.instance }),
  });
  assert.equal((await supervised("started")).status, 200);
  const headers = new Headers({ "x-mission-voice-instance": supervisor.instance });
  const listener = new FakeVoiceListener("http://localhost", tokenPath(), async (url, init) => {
    const merged = new Headers(init.headers);
    headers.forEach((value, key) => merged.set(key, value));
    return app.request(url, { ...init, headers: merged });
  });
  assert.ok((await listener.hello({ version: "4.3" })).ok);
  const registration = { registeredHotkey: "cmd+ctrl+alt+v", capabilities: { hotkey: { available: true } },
    pushToTalkSession: voiceStateStore.state().pushToTalkSession };
  const report = () => voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
    ...registration, reportedAtHostUs: voiceStateStore.hostNowUs(),
  }));
  report();
  const armed = await listener.poll();
  assert.ok(armed.localHold);
  const press = voiceStateStore.hostNowUs();
  stallMs = VOICE_HELLO_LAPSE_MS + 1;
  // The directive is the first request processed after both the listener and desktop readings lapse.
  assert.deepEqual(await listener.poll(), armed);
  const other = new FakeVoiceListener("http://localhost", tokenPath(), async (url, init) => app.request(url, init));
  await assert.rejects(other.poll(), /409/);
  const release = voiceStateStore.hostNowUs();
  const revision = `${armed.localHold.grant}:${press}`;
  headers.set("x-voice-local-release-us", String(release));
  headers.set(VOICE_CAPTURE_START_HEADER, String(press));
  headers.set(VOICE_CAPTURE_END_HEADER, String(Math.floor(release / 1000)));
  assert.deepEqual(await (await listener.utterance("hello", [], revision)).json(), { accepted: true });
  report();
  assert.ok((await listener.hello({ version: "4.3" })).ok);
  assert.deepEqual((await listener.poll()).localHold, armed.localHold);
  assert.deepEqual(await (await listener.utterance("hello", [], revision)).json(), { accepted: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: false });
  assert.equal((await listener.poll()).localHold, undefined);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: true });
  const rearmed = await listener.poll();
  assert.ok(rearmed.localHold);
  assert.notEqual(rearmed.localHold.grant, armed.localHold.grant);
  stallMs += VOICE_HELLO_LAPSE_MS + 1;
  assert.equal((await supervised("exited")).status, 200);
  await assert.rejects(listener.poll(), /409/);
  assert.equal(voiceStateStore.directive().localHold, undefined);
});

test("a lost shell-report pair routes once even when the next press arrives before decoding finishes", async t => {
  ensureNativeStateLockAddon();
  voiceStateStore.reset();
  setVoiceConfig({ listeningMode: "push-to-talk", backend: "fluidaudio", muted: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: true });
  t.after(() => {
    applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: false });
    voiceStateStore.reset();
    setVoiceConfig({ listeningMode: "always-on", backend: "auto" });
  });
  let bounds: Record<string, string> = {};
  const client = new FakeVoiceListener("http://localhost", tokenPath(), async (url, init) => {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(bounds)) headers.set(name, value);
    return app.request(url, { ...init, headers, signal: AbortSignal.timeout(3000) });
  });
  assert.ok((await client.hello({ version: "4.3" })).ok);
  voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
    registeredHotkey: "cmd+ctrl+alt+v", capabilities: { hotkey: { available: true } },
    reportedAtHostUs: voiceHostTimeUs(), pushToTalkSession: voiceStateStore.state().pushToTalkSession,
  }));
  const armed = await client.poll();
  assert.ok(armed.localHold);
  const firstPress = voiceHostTimeUs();
  await new Promise(resolve => setTimeout(resolve, 5));
  const firstRelease = voiceHostTimeUs();
  const nextPress = firstRelease + 1;
  const report = (down: boolean, stamp: number) => voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
    registeredHotkey: "cmd+ctrl+alt+v", capabilities: { hotkey: { available: true } },
    reportedAtHostUs: voiceHostTimeUs(), pushToTalkSession: armed.localHold!.session, pushToTalk: down,
    ...(down ? { pushToTalkPressedAtHostUs: stamp } : { pushToTalkReleasedAtHostUs: stamp }),
  }));
  await new Promise(resolve => setTimeout(resolve, 5));
  report(true, nextPress);
  const post = (press: number, release: number, endMs: number, includeRelease = true) => {
    bounds = { [VOICE_CAPTURE_START_HEADER]: String(press), [VOICE_CAPTURE_END_HEADER]: String(endMs),
      "x-voice-speech-start-host-us": String(press), "x-voice-local-release-us": String(release) };
    if (!includeRelease) delete bounds["x-voice-local-release-us"];
    return client.utterance("hello", [], `${armed.localHold!.grant}:${press}`);
  };
  const submit = async (press: number, release: number, includeRelease = true) =>
    (await post(press, release, Math.floor(release / 1000), includeRelease)).json();
  assert.deepEqual(await submit(firstPress, firstRelease, false), { accepted: false }, "missing release cannot authorize routing");
  assert.deepEqual(await submit(firstPress, nextPress + 1), { accepted: false }, "reject a pair spanning the newer press");
  assert.deepEqual(await submit(firstPress, firstRelease), { accepted: true }, "a later press cannot revoke earlier completed audio");
  assert.deepEqual(await submit(firstPress, firstRelease), { accepted: false });
  const nextRelease = voiceHostTimeUs();
  report(false, nextRelease);
  assert.deepEqual(await submit(nextPress, nextRelease, false), { accepted: false }, "a recorded shell release still requires the direct header");
  assert.deepEqual(await submit(nextPress, nextRelease), { accepted: true });
  assert.deepEqual(await submit(nextPress, nextRelease), { accepted: false });

  for (const [name, extraMs] of [
    ["accepts audio ending at the direct release cutoff before shell key-up", 0],
    ["after a cutoff, rejects a clipped retry shifted by one microsecond and accepts the original release exactly once", 1],
  ] as const) {
    await t.test(name, async () => {
      const press = voiceHostTimeUs();
      report(true, press);
      const active = await client.poll();
      assert.equal(active.capture, true);
      assert.equal(active.revision, `${armed.localHold!.grant}:${press}`);
      // Allow a full millisecond of audio before the capture-end header rounds down.
      await new Promise(resolve => setTimeout(resolve, 5));
      const release = voiceHostTimeUs();
      const cutoffMs = Math.floor(release / 1000);
      await new Promise(resolve => setTimeout(resolve, extraMs));
      const response = await post(press, release, cutoffMs + extraMs);
      assert.deepEqual(await response.json(), { accepted: extraMs === 0 });
      if (extraMs > 0) {
        assert.equal(response.headers.get(VOICE_RELEASE_REVISION_HEADER), active.revision);
        const returnedCutoff = response.headers.get(VOICE_RELEASE_TIME_HEADER);
        assert.equal(returnedCutoff, String(cutoffMs));
        const clipped = async (releaseUs: number) => (await post(press, releaseUs, Number(returnedCutoff))).json();
        const shiftedRelease = release % 1000 === 0 ? release + 1 : release - 1;
        assert.equal(Math.floor(shiftedRelease / 1000), cutoffMs);
        assert.deepEqual(await clipped(shiftedRelease), { accepted: false }, "different physical release in the same millisecond");
        assert.deepEqual(await clipped(release), { accepted: true }, "original release remains eligible");
        assert.deepEqual(await clipped(release), { accepted: false }, "replay");
      }
      assert.equal(voiceStateStore.state().mode, "push-to-talk");
      assert.deepEqual(voiceStateStore.directive(), active);
      report(false, release);
      assert.equal(voiceStateStore.directive().capture, false);
    });
  }
  await t.test("a later shell key-up preserves the direct cutoff awaiting a clipped retry", async () => {
    const press = voiceHostTimeUs();
    report(true, press);
    await new Promise(resolve => setTimeout(resolve, 5));
    const release = voiceHostTimeUs();
    const cutoff = Math.floor(release / 1000);
    assert.equal((await post(press, release, cutoff + 1)).headers.get(VOICE_RELEASE_TIME_HEADER), String(cutoff));
    await new Promise(resolve => setTimeout(resolve, 5));
    report(false, voiceHostTimeUs());
    assert.deepEqual(await submit(press, release), { accepted: true });
    assert.deepEqual(await submit(press, release), { accepted: false });
  });
});

for (const listeningMode of ["always-on", "push-to-talk"] as const) {
  test(listeningMode + " key release during decoding admits only speech read inside the hold", { timeout: 3000 }, async t => {
    ensureNativeStateLockAddon();
    setVoiceConfig({ backend: "sherpa-onnx", listeningMode, muted: false, autoMuteDuringCalls: true });
    voiceStateStore.reset();
    t.after(() => { voiceStateStore.reset(); setVoiceConfig({ listeningMode: "always-on" }); });
    const controls = { callActive: listeningMode === "always-on", capabilities: { hotkey: { available: true } },
      registeredHotkey: "cmd+ctrl+alt+v", pushToTalkSession: voiceStateStore.state().pushToTalkSession };
    const pressed = voiceHostTimeUs();
    voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ ...controls, reportedAtHostUs: pressed, pushToTalkPressedAtHostUs: pressed, pushToTalk: true }));
    let released = 0;
    let accepted = false;
    const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
      const response = await app.request(url, init);
      if (new URL(url).pathname === "/voice/utterances") {
        const headers = new Headers(init.headers);
        const start = Number(headers.get(VOICE_CAPTURE_START_HEADER));
        const end = Number(headers.get(VOICE_CAPTURE_END_HEADER));
        assert.ok(start >= pressed && start < end * 1000 && end * 1000 <= released);
        accepted = (await response.clone().json()).accepted;
      }
      return response;
    });
    let ready = false;
    await playRecording(client, signal => recordingSegments(new Float32Array(512 * 70), () => ({
      acceptWaveform() {}, flush() { ready = true; }, isDetected: () => true, isEmpty: () => !ready,
      front: () => ({ start: 10 * 512, samples: new Float32Array(60 * 512) }), pop() { ready = false; }, reset() {},
    }), signal, voiceHostTimeUs), async () => {
      setVoiceConfig({ endOfSpeechMs: 5000 });
      await new Promise(resolve => setTimeout(resolve, 4));
      released = voiceHostTimeUs();
      voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ ...controls, reportedAtHostUs: released, pushToTalkReleasedAtHostUs: released }));
      assert.equal(voiceStateStore.state().mode, listeningMode === "always-on" ? "auto-muted" : "waiting-for-key");
      setVoiceConfig({ endOfSpeechMs: 2000 });
      return { text: "speech", tokens: [], timestamps: [], durations: [] };
    });
    assert.equal(accepted, true);
  });
}

test("a still-held response retries the same capture and leaves subsequent speech playable", async () => {
  const requests: { body: string; at: number; bounds: string[] }[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    if (new URL(url).pathname.endsWith("/directive")) return Response.json({ revision: "r", capture: true, inputDevice: "system-default", roster: [] },
      { headers: { [VOICE_HELD_REVISION_HEADER]: "r" } });
    if (!new URL(url).pathname.endsWith("/utterances")) return Response.json({ accepted: true });
    const headers = new Headers(init.headers);
    requests.push({ body: String(init.body), at: performance.now(), bounds: [headers.get(VOICE_CAPTURE_START_HEADER)!, headers.get(VOICE_CAPTURE_END_HEADER)!] });
    return requests.length <= 3 ? Response.json({ accepted: false }, { headers: { [VOICE_HELD_REVISION_HEADER]: "r" } }) : Response.json({ accepted: true });
  });
  const segments = [1, 2].map(i => ({ samples: Float32Array.of(i), capture: { startUs: i * 1000, endMs: i + 1 } }));
  await playRecording(client, () => Object.assign(segments.values(), { exhausted: false }), async samples => ({
    text: String(samples[0]), tokens: [], timestamps: [], durations: [],
  }));
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.slice(0, 3).map(r => r.body), Array(3).fill(requests[0]!.body));
  assert.deepEqual(requests.map(r => r.bounds), [["1000", "2"], ["1000", "2"], ["1000", "2"], ["2000", "3"]]);
  assert.ok(requests[1]!.at - requests[0]!.at >= 245 && requests[2]!.at - requests[1]!.at >= 245);
  assert.equal(JSON.parse(requests[3]!.body).text, "2");
});

test("the listener cancels the held response body before a failing retry", async () => {
  let attempts = 0;
  let cancelled = false;
  const client = new ListenerClient("http://localhost", tokenPath(), async () => {
    if (++attempts === 1) {
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { [VOICE_HELD_REVISION_HEADER]: "hold" } });
    }
    assert.ok(cancelled, "release the previous response before the next POST");
    throw new Error("retry connection closed");
  });
  await assert.rejects(client.utterance("speech", [], "hold", Date.now(), new AbortController().signal,
    { startUs: 1000, endMs: 2 }), /retry connection closed/);
  assert.equal(attempts, 2);
});

test("a mute during speech detection pauses the file scan and resumes at the next unread sample", async () => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "sherpa-onnx" });
  const windows = 256;
  let scanned = 0;
  let pausedAt = 0;
  const decoded: number[] = [];
  const posts: boolean[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const response = app.request(url, init);
    if (url.includes("directive?revision=")) {
      pausedAt = scanned;
      assert.ok(pausedAt > 0 && pausedAt < windows);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(scanned, pausedAt);
      assert.deepEqual(decoded, []);
      setVoiceConfig({ muted: false });
    }
    if (new URL(url).pathname === "/voice/utterances") posts.push((await (await response).clone().json()).accepted);
    return response;
  });
  const samples = new Float32Array(512 * windows);
  let detected = 0;
  let partial = 0;
  await playRecording(client, signal => recordingSegments(samples, () => ({
    acceptWaveform(batch) {
      assert.equal(batch.byteOffset / 4, scanned * 512);
      scanned++;
      if (scanned === 1) partial = scanned;
      if (scanned === windows) detected = partial || scanned;
      if (scanned === 2) setVoiceConfig({ muted: true });
    },
    isDetected: () => partial !== 0, isEmpty: () => detected === 0, front: () => ({ start: 0, samples: Float32Array.of(detected) }),
    pop() { detected = 0; },
    reset() { partial = 0; detected = 0; },
    flush() {},
  }), signal, voiceHostTimeUs), async segment => {
    decoded.push(segment[0]!);
    return { text: "speech", tokens: [], timestamps: [], durations: [] };
  });
  assert.ok(pausedAt > 0, "the scan must observe the mute before EOF");
  assert.equal(scanned, windows);
  assert.deepEqual(decoded, [windows], "only speech captured under the resumed directive is decoded");
  assert.deepEqual(posts, [true]);
});

test("successive Sherpa delay edits after five minutes of quiet replay only the onset lead-in", async t => {
  const batch = 64 * 512;
  const recording = new Float32Array(151 * batch);
  let first = 0;
  let end = 0;
  const segments = recordingSegments(recording, () => {
    first = -1;
    return {
      acceptWaveform(frame) {
        const offset = frame.byteOffset / frame.BYTES_PER_ELEMENT;
        if (first < 0) first = offset;
        end = offset + frame.length;
      },
      isDetected: () => false, isEmpty: () => true, flush() {}, pop() {}, reset() {}, front: () => assert.fail("no speech"),
    };
  }, new AbortController().signal, voiceHostTimeUs);
  const directive = { revision: "original", captureRevision: "capture", endOfSpeechMs: 2000 };
  for (let i = 0; i < 147; i++) await segments.next(directive);
  assert.equal(end, 147 * batch);
  for (const delay of [5000, 500]) {
    const previousEnd = end;
    await segments.next({ ...directive, revision: String(delay), endOfSpeechMs: delay });
    const replay = previousEnd - first;
    assert.ok(replay >= 0.15 * 16_000 && replay <= 16_000, `replayed ${replay} samples`);
    assert.ok(end > previousEnd, "the same poll must reach fresh audio");
    t.diagnostic(`${delay} ms delay: replayed ${replay / 16} ms of lead-in and reached fresh audio in one poll.`);
  }
});

test("a revoked capture skips previously read samples even partway through Sherpa reprocessing", async () => {
  const samples = new Float32Array(512 * 256);
  const offsets: number[] = [];
  const segments = recordingSegments(samples, () => ({
    acceptWaveform(frame) { offsets.push(frame.byteOffset / Float32Array.BYTES_PER_ELEMENT); },
    isDetected: () => true, isEmpty: () => true, flush() {}, pop() {}, reset() {}, front: () => assert.fail("unfinished speech"),
  }), new AbortController().signal, voiceHostTimeUs);
  const original = { revision: "first", endOfSpeechMs: 2000 };
  await segments.next(original);
  await segments.next(original);
  const firstUnread = offsets.at(-1)! + 512;
  offsets.length = 0;
  await segments.next({ revision: "edited", captureRevision: original.revision, endOfSpeechMs: 5000 });
  assert.equal(offsets[0], 0);
  assert.ok(offsets.at(-1)! + 512 < firstUnread);
  offsets.length = 0;
  await segments.next({ revision: "after mute and unmute", endOfSpeechMs: 5000 });
  assert.equal(offsets[0], firstUnread);
});

test("muting during the last decode discards it and ends playback while capture stays muted", async () => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "sherpa-onnx" });
  const accepted: boolean[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    assert.equal(new URL(url).searchParams.has("revision") && url.includes("/directive"), false,
      "a finished recording must not wait for capture to resume");
    const response = await app.request(url, init);
    if (new URL(url).pathname === "/voice/utterances") accepted.push((await response.clone().json()).accepted);
    return response;
  });
  let ready = false;
  await playRecording(client, signal => recordingSegments(Float32Array.of(1), () => ({
    acceptWaveform() {}, flush() { ready = true; }, isDetected: () => true, isEmpty: () => !ready,
    front: () => ({ start: 0, samples: Float32Array.of(1) }), pop() { ready = false; }, reset() { ready = false; },
  }), signal, voiceHostTimeUs), async () => {
    setVoiceConfig({ muted: true });
    return { text: "last", tokens: [], timestamps: [], durations: [] };
  });
  assert.deepEqual(accepted, [false]);
});

test("completed speech is delivered before the scanner reads any trailing silence", async () => {
  voiceStateStore.reset();
  setVoiceConfig({ muted: false, backend: "sherpa-onnx" });
  const windows = 256;
  let scanned = 0;
  let ready = false;
  const deliveredAt: number[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const response = await app.request(url, init);
    if (new URL(url).pathname === "/voice/utterances" && (await response.clone().json()).accepted) deliveredAt.push(scanned);
    return response;
  });
  await playRecording(client, signal => recordingSegments(new Float32Array(512 * windows), () => ({
    acceptWaveform() { ready = ++scanned === 3; },
    isDetected: () => false, isEmpty: () => !ready, front: () => ({ start: 0, samples: Float32Array.of(1) }),
    pop() { ready = false; }, reset() { ready = false; }, flush() {},
  }), signal, voiceHostTimeUs), async () => ({ text: "command", tokens: [], timestamps: [], durations: [] }));
  assert.deepEqual(deliveredAt, [3]);
  assert.equal(scanned, windows);
});

for (const [failure, error] of [
  ["refused hello", "Listener hello refused: 409"],
  ["failed post", "Utterance HTTP 503"],
  ["rejected capture", "Daemon refused the capture"],
] as const) {
  test(`sherpa closes the segment iterator on ${failure}`, async t => {
    const released: string[] = [];
    const response = (name: string, status: number) => new Response(new ReadableStream({ cancel() { released.push(name); } }), { status });
    const client = new ListenerClient("http://localhost", tokenPath(), async url => {
      switch (new URL(url).pathname) {
        case "/voice/listener/hello": return response("hello", failure === "refused hello" ? 409 : 200);
        case "/voice/listener/directive": return Response.json({ revision: "unchanged", capture: true, roster: [], inputDevice: "built-in" });
        case "/voice/utterances": return failure === "failed post" ? response("utterance", 503) : Response.json({ accepted: false });
        default: throw new Error("Unexpected request " + url);
      }
    });
    const segments = Object.assign((function* () { yield { samples: Float32Array.of(1) }; })(), { exhausted: false });
    const close = t.mock.method(segments, "return");
    await assert.rejects(playRecording(client, () => segments, async () => ({
      text: "test", tokens: [], timestamps: [], durations: [],
    })), { message: error });
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(released, failure === "failed post" ? ["hello", "utterance"] : ["hello"]);
    assert.equal(segments.next().done, true);
  });
}

test("the listener client accepts HTTP loopback origins and refuses external hosts and other schemes", () => {
  for (const origin of ["http://localhost:7317", "http://127.0.0.1", "http://[::1]"]) {
    assert.doesNotThrow(() => new ListenerClient(origin, tokenPath()));
  }
  for (const origin of ["http://example.com", "https://localhost"]) {
    assert.throws(() => new ListenerClient(origin, tokenPath()), { message: "Expected a loopback daemon URL" });
  }
});

test("an incompatible directive ends playback before a second poll or a recording read", async () => {
  let polls = 0;
  const client = new ListenerClient("http://localhost", tokenPath(), async url => {
    if (new URL(url).pathname === "/voice/listener/directive") assert.equal(++polls, 1);
    return Response.json({});
  });
  await assert.rejects(playRecording(client, () => ({ exhausted: false, next: () => assert.fail("unexpected recording read") }),
    async () => assert.fail("unexpected decode")), { message: "Invalid voice listener directive" });
  assert.equal(polls, 1);
});

test("a malformed utterance acknowledgment stops playback before the next segment", async () => {
  for (const body of ['{"accepted":"false"}', '{}', 'null', 'invalid JSON']) {
    let reads = 0;
    const client = new ListenerClient("http://localhost", tokenPath(), async url => {
      if (new URL(url).pathname === "/voice/utterances") return new Response(body);
      return Response.json({ revision: "current", capture: true, roster: [], inputDevice: "built-in" });
    });
    await assert.rejects(playRecording(client, () => ({
      exhausted: false,
      next() {
        assert.equal(++reads, 1);
        return { done: false, value: { samples: Float32Array.of(1) } };
      },
    }), async () => ({ text: "test", tokens: [], timestamps: [], durations: [] })),
    { message: "Invalid voice utterance acknowledgment" });
  }
});

test("scanning a silent recording lets the event loop run before reaching EOF", async () => {
  const lifetime = new AbortController();
  const windows = 256;
  let scanned = 0;
  const segments = recordingSegments(new Float32Array(512 * windows), () => ({
    acceptWaveform() {
      if (++scanned === 1) setImmediate(() => lifetime.abort());
    },
    isDetected: () => false, isEmpty: () => true,
    flush() {}, pop() {}, reset() {}, front: () => assert.fail("no speech"),
  }), lifetime.signal, voiceHostTimeUs);
  assert.deepEqual(await segments.next({ revision: "active" }), { done: false, value: null });
  await assert.rejects(segments.next({ revision: "active" }), { name: "AbortError" });
  assert.ok(scanned > 0 && scanned < windows);
});

test("Sherpa publishes quiet, onset and growing partials from unfinished PCM before it addresses the final phrase", async t => {
  setVoiceConfig({ muted: false, showTranscript: true, backend: "sherpa-onnx" });
  voiceStateStore.reset();
  t.after(() => voiceStateStore.reset());
  const states: string[] = [];
  const finals: string[] = [];
  const decoded: number[] = [];
  const quietFrames = 16;
  const frames = 180;
  const pcm = new Float32Array(frames * 512);
  pcm.fill(0.25, quietFrames * 512);
  let scanned = 0;
  let finished = false;
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/voice/utterances") finals.push(JSON.parse(String(init.body)).text);
    const response = await app.request(url, init);
    if (path.endsWith("/transcript")) {
      const snapshot = voiceStateStore.state().transcript;
      assert.ok(snapshot);
      states.push(snapshot.phase + " " + snapshot.text);
    }
    return response;
  });
  const recognition = (text: string) => ({ text, tokens: [], timestamps: [], durations: [] });
  await playRecording(client, signal => recordingSegments(pcm, () => ({
    acceptWaveform() { scanned++; },
    isDetected: () => scanned > quietFrames,
    isEmpty: () => !finished,
    flush() { finished = true; },
    front: () => ({ start: quietFrames * 512, samples: pcm.subarray(quietFrames * 512) }),
    pop() { finished = false; }, reset() {},
  }), signal, voiceHostTimeUs), async samples => {
    assert.deepEqual(samples, pcm.subarray(quietFrames * 512));
    return recognition("Steve, check the build");
  }, async samples => {
    assert.ok(scanned < frames, "preview reached the decoder before EOF");
    assert.deepEqual(finals, []);
    decoded.push(samples.length);
    return recognition(decoded.length === 1 ? "ordinary" : "ordinary words");
  });
  assert.equal(states[0], "ready ");
  assert.equal(states[1], "audio ");
  assert.ok(states.indexOf("words ordinary words") > states.indexOf("words ordinary"));
  assert.ok(decoded.length >= 2 && decoded.every((n, i) => i === 0 || n > decoded[i - 1]!));
  assert.equal(states.at(-1), "words Steve, check the build");
  assert.deepEqual(finals, ["Steve, check the build"]);
});

for (const failure of ["start acknowledgement", "prefix decode", "preview POST"] as const) {
  test("Sherpa recovers the onset after a failed " + failure, async () => {
    const phases: string[] = [];
    const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/directive")) return Response.json({ capture: true, revision: "active", roster: [], inputDevice: "built-in" });
      const body = JSON.parse(String(init.body));
      if (path.endsWith("/speech")) {
        phases.push(body.phase);
        if (failure === "start acknowledgement" && body.phase === "start") throw new Error("lost acknowledgement");
        if (failure === "preview POST" && body.phase === "preview" && body.text === "first") return new Response(null, { status: 503 });
      } else if (path.endsWith("/utterances")) phases.push(body.text);
      return Response.json({ accepted: true }, { headers: { "x-voice-dictation": "1" } });
    });
    let exhausted = false;
    const play = playRecording(client, () => ({
      get exhausted() { return exhausted; },
      async next({ preview }) {
        assert.ok(preview);
        await preview.update(1, new Float32Array(1));
        await preview.update(1, new Float32Array(2));
        exhausted = true;
        return { done: false, value: { samples: new Float32Array(3) } };
      },
    }), async samples => {
      if (failure === "prefix decode" && samples.length === 1) throw new Error("incomplete prefix");
      return { text: ["first", "interim", "final"][samples.length - 1]!, tokens: [], timestamps: [], durations: [] };
    });
    if (failure === "start acknowledgement") {
      await assert.rejects(play, /lost acknowledgement/);
      assert.deepEqual(phases, ["start", "finish"]);
    } else {
      await play;
      assert.deepEqual(phases, failure === "preview POST" ? ["start", "preview", "preview", "final"] : ["start", "preview", "final"]);
    }
  });
}

test("a stalled preview coalesces new prefixes and lets final addressing finish first", { timeout: 3000 }, async () => {
  const started = deferred();
  const release = deferred();
  const decoded: number[] = [];
  const delivered: string[] = [];
  const published: string[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/directive")) return Response.json({ revision: "active", capture: true, roster: ["Steve"], inputDevice: "built-in" });
    const body = JSON.parse(String(init.body));
    if (path.endsWith("/utterances")) delivered.push(body.text);
    if (path.endsWith("/transcript") && body.text) published.push(body.text);
    return Response.json({ accepted: true });
  });
  const recognition = (text: string) => ({ text, tokens: [], timestamps: [], durations: [] });
  const pcm = new Float32Array(25);
  let exhausted = false;
  const secondPreview = deferred();
  const finish = deferred();
  try {
    await playRecording(client, () => ({
      get exhausted() { return exhausted; },
      async next({ observe }) {
        assert.ok(observe);
        const offer = (length: number) => observe({ preview: "audio", onset: 1, samples: pcm.subarray(0, length) });
        offer(1);
        await started.promise;
        for (let length = 2; length <= 24; length++) offer(length);
        release.resolve();
        await secondPreview.promise;
        offer(25);
        exhausted = true;
        return { done: false, value: { samples: pcm, onset: 1 } };
      },
    }), async () => recognition("Steve, check the build"), async samples => {
      decoded.push(samples.length);
      if (samples.length === 1) {
        started.resolve();
        await release.promise;
        return recognition("first prefix");
      }
      secondPreview.resolve();
      await finish.promise;
      return recognition("stale prefix");
    });
  } finally {
    finish.resolve();
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(decoded, [1, 24]);
  assert.deepEqual(delivered, ["Steve, check the build"]);
  assert.deepEqual(published, ["first prefix", "Steve, check the build"]);
});

test("a one-batch recording can publish a pending prefix while final recognition runs", { timeout: 3000 }, async () => {
  const finalStarted = deferred();
  const partialPublished = deferred();
  const phases: string[] = [];
  const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/directive")) return Response.json({ revision: "active", capture: true, roster: ["Steve"], inputDevice: "built-in" });
    const body = JSON.parse(String(init.body));
    if (path.endsWith("/transcript")) {
      if (body.phase === "audio") await finalStarted.promise;
      phases.push(body.text ?? body.phase);
      if (body.text === "unfinished words") partialPublished.resolve();
    }
    if (path.endsWith("/utterances")) phases.push("addressed " + body.text);
    return Response.json({ accepted: true });
  });
  const recognition = (text: string) => ({ text, tokens: [], timestamps: [], durations: [] });
  const pcm = new Float32Array(512 * 48);
  let frames = 0;
  let finished = false;
  await playRecording(client, signal => recordingSegments(pcm, () => ({
    acceptWaveform() { frames++; },
    isDetected: () => frames > 3,
    isEmpty: () => !finished,
    flush() { finished = true; }, pop() { finished = false; }, reset() {},
    front: () => ({ start: 0, samples: pcm }),
  }), signal, voiceHostTimeUs), async () => {
    finalStarted.resolve();
    await partialPublished.promise;
    return recognition("Steve, check the build");
  }, async () => recognition("unfinished words"));
  assert.equal(frames, 48);
  assert.deepEqual(phases, ["ready", "audio", "unfinished words", "addressed Steve, check the build", "Steve, check the build"]);
});
