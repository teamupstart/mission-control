import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { before, describe, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import type { FormCaptureSubscriber, FormCaptureUpdate } from "../src/server/voice/form-capture.ts";
import { VoiceFormOwner } from "../src/server/voice/form-owner.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { dispatchForm, dispatchVoiceAction, type FormState } from "../src/shared/voice-form-targets.ts";
import {
  VOICE_FORM_CAPTURE_HEADER, VOICE_FORM_CAPTURE_VERSION, VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS, VOICE_FORM_ONSET_HEADER, VOICE_HELD_REVISION_HEADER,
  VOICE_HELLO_LAPSE_MS, VOICE_LISTENER_ID_HEADER, VOICE_LISTENER_PROTOCOL_VERSION,
  VOICE_RELEASE_TIME_HEADER, VOICE_SPEECH_START_HEADER, type VoiceFormActivity, type VoiceFormCheck, type VoiceFormCoverage, type VoiceListenerDirective,
} from "../src/shared/voice.ts";
import { ListenerClient } from "../src/voice-listener/client.ts";
import { playRecording } from "../src/voice-listener/playback.ts";
import { recordingSegments, WINDOW } from "../src/voice-listener/segments.ts";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { app, applyFeatureFlagIntent, capture, home, listenerId, queued, token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";

const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId };
const listener = async (route: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.request("/voice/listener/" + route, { headers: { ...headers, ...extra },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }) });
async function config(body: object) {
  const response = await app.request("/api/voice/config", { method: "PUT", headers, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
}
async function hello(backend = "fluidaudio", activity = true) {
  const response = await listener("hello", {
    backend, version: backend === "fluidaudio" ? "4.3" : VOICE_LISTENER_PROTOCOL_VERSION,
    devices: [], microphone: "granted", modelLoaded: true,
  }, activity ? { [VOICE_FORM_CAPTURE_HEADER]: VOICE_FORM_CAPTURE_VERSION } : {});
  assert.equal(response.status, 200);
}
async function directive(): Promise<VoiceListenerDirective> {
  const response = await listener("directive");
  assert.equal(response.status, 200);
  return response.json();
}
const claimFinal: FormCaptureSubscriber = update => update.phase === "final";
function fixture(t: TestContext, receive?: FormCaptureSubscriber) {
  let now = 10_000_000;
  t.mock.method(voiceStateStore, "hostNowUs", () => now);
  const events: FormCaptureUpdate[] = [];
  const stop = voiceStateStore.subscribeFormCapture(update => { events.push(update); return receive?.(update); });
  t.after(stop);
  return { events, stop, now: () => now, move: (us: number) => { now += us; } };
}
async function activity(revision: string, sample: VoiceFormActivity, extra?: Record<string, string>) {
  const response = await listener("form-activity?revision=" + encodeURIComponent(revision), sample, extra);
  assert.equal(response.status, 200);
  return (await response.json()).accepted;
}
function sample(stream: string, onsetUs: number, sequence: number, phase: "start" | "pause" | "invalidated", atUs = onsetUs) {
  return { stream, onsetUs, atUs, sequence, phase };
}
async function coverage(stream: string, check: VoiceFormCheck, range: { fromUs: number; throughUs: number } | null) {
  return (await (await listener("form-coverage", { stream, ...check, coverage: range })).json()).accepted;
}
async function shell(now: number, press?: number, release?: number) {
  return app.request("/voice/shell-report", { method: "POST", headers,
    body: JSON.stringify({ capabilities: { hotkey: { available: true } }, registeredHotkey: "cmd+ctrl+alt+v",
      pushToTalkSession: voiceStateStore.state().pushToTalkSession, reportedAtHostUs: now, pushToTalk: press !== undefined,
      pushToTalkPressedAtHostUs: press, pushToTalkReleasedAtHostUs: release }),
  });
}
async function until(ready: () => boolean, description: string) {
  const timeout = performance.now() + 5000;
  while (!ready()) {
    assert.ok(performance.now() < timeout, description);
    await delay(10);
  }
}
async function final(revision: string, text: string, id: string, onset?: number, endUs?: number, releaseUs?: number, signal?: AbortSignal) {
  return app.request(utterancePath(revision), { method: "POST", headers: {
    ...headers,
    ...(onset !== undefined && { "x-voice-capture-start-host-us": String(onset), "x-voice-speech-start-host-us": String(onset),
      "x-voice-capture-end-host-ms": String(Math.ceil((endUs ?? onset + 1_000) / 1000)) }),
    ...(releaseUs !== undefined && { "x-voice-local-release-us": String(releaseUs) }),
  }, body: JSON.stringify(capture(text, id)), signal });
}

test("a capable listener sends ordinary finals without a subscriber and rotates the stream on resubscribe", async t => {
  let now = 10_000_000;
  t.mock.method(voiceStateStore, "hostNowUs", () => now);
  await config({ backend: "fluidaudio", cancelWindow: { enabled: false } });
  await hello();
  const grant = await directive();
  assert.equal(grant.formCapture, undefined);
  const pollLifetime = new AbortController();
  t.after(() => pollLifetime.abort());
  const poll = app.request("/voice/listener/directive?revision=" + grant.revision, { headers, signal: pollLifetime.signal });
  await new Promise<void>(resolve => setImmediate(resolve));
  const updates: FormCaptureUpdate[] = [];
  const stop = voiceStateStore.subscribeFormCapture(update => { updates.push(update); });
  t.after(stop);
  const negotiated = await Promise.race([poll, delay(1000, undefined, { ref: false })]);
  assert.ok(negotiated, "subscription wakes the pending poll before its normal timeout");
  const stream = (await negotiated.json()).formCapture.stream as string;
  now += 20_000;
  assert.equal(await activity(grant.revision, sample(stream, now, 1, "start")), true);
  const pending = voiceStateStore.beginFormDeadlineCheck(now + 100_000);
  stop();
  assert.deepEqual(await pending, { kind: "unavailable" });
  assert.equal(updates.at(-1)?.phase, "invalidated");
  assert.equal(await activity(grant.revision, sample(stream, now, 2, "pause")), false);
  assert.deepEqual(await (await final(grant.revision, "Steve ordinary message", randomUUID(), now)).json(), { accepted: true });
  assert.deepEqual(queued("Steve"), ["ordinary message"]);

  const replacementUpdates: FormCaptureUpdate[] = [];
  now += 20_000;
  const enrolledAtUs = now;
  const stopReplacement = voiceStateStore.subscribeFormCapture(update => { replacementUpdates.push(update); });
  t.after(stopReplacement);
  const replacement = await directive();
  assert.ok(replacement.formCapture);
  assert.equal(replacement.revision, grant.revision, "the capture grant predates enrollment");
  const replacementStream = replacement.formCapture.stream;
  assert.notEqual(replacementStream, stream, "resubscribing issues a fresh stream");
  stop();

  now += 20_000;
  assert.equal(await activity(grant.revision, sample(stream, enrolledAtUs, 1, "start")), false,
    "a valid start on the retired stream is refused");
  assert.equal(replacementUpdates.length, 0);
  assert.equal(await activity(grant.revision, sample(replacementStream, enrolledAtUs - 1, 1, "start")), false,
    "an onset one microsecond before enrollment is refused on the active stream");
  assert.equal(replacementUpdates.length, 0);
  assert.equal(await activity(grant.revision, sample(replacementStream, enrolledAtUs, 1, "start")), true,
    "the replacement stream accepts an onset exactly at enrollment after stale cleanup");
  assert.deepEqual(replacementUpdates.map(event => [event.phase, event.onsetUs, event.sequence]), [["start", enrolledAtUs, 1]]);
  assert.deepEqual(updates.map(event => event.phase), ["start", "invalidated"]);
});

test("a directive poll delivers enrollment and removal that happened between requests", { timeout: 2500 }, async t => {
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  assert.equal(grant.formCapture, undefined);
  const poll = async (formStream: string) => {
    const response = await app.request("/voice/listener/directive?" + new URLSearchParams({ revision: grant.revision, formStream }),
      { headers, signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    const result: VoiceListenerDirective = await response.json();
    assert.equal(result.revision, grant.revision, "stream changes retain capture authorization");
    return result.formCapture;
  };
  const stop = voiceStateStore.subscribeFormCapture(() => {});
  t.after(stop);
  const form = await poll("");
  assert.ok(form);
  stop();
  assert.equal(await poll(form.stream), undefined);
});

test("rejecting a second form capture subscriber preserves the original stream and subscriber", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  assert.ok(grant.formCapture);
  const { stream } = grant.formCapture;
  const secondEvents: FormCaptureUpdate[] = [];
  assert.throws(() => {
    const stop = voiceStateStore.subscribeFormCapture(update => { secondEvents.push(update); });
    t.after(stop);
  }, { name: "Error", message: "A form capture subscriber is already active." });

  f.move(20_000);
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true,
    "a valid start still reaches the original stream");
  assert.deepEqual(f.events.map(event => [event.phase, event.onsetUs, event.sequence]), [["start", onset, 1]]);
  assert.deepEqual(secondEvents, []);
});

test("negotiated activity and untruncated corrections are private with the transcript off", async t => {
  const f = fixture(t, claimFinal);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false }); });
  await config({ backend: "fluidaudio", showTranscript: false, transcriptWords: 1,
    customWords: [{ word: "GitHub", heardAs: ["git hub"] }] });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  const onset = f.now() + 10_000;
  f.move(20_000);
  const start = sample(stream, onset, 1, "start");
  assert.equal(await activity(grant.revision, start, { "x-voice-listener-id": randomUUID() }), false);
  assert.equal((await listener("form-activity?revision=" + grant.revision, start, { "x-harness-token": "wrong" })).status, 401);
  assert.equal((await listener("form-activity?revision=" + grant.revision, { ...start, text: "spoof" })).status, 400);
  assert.equal(await activity(grant.revision, { ...start, atUs: f.now() + 1 }), false);
  assert.equal(await activity(grant.revision, start), true);
  assert.equal(await activity(grant.revision, start), false);

  const words = { stream, onsetUs: onset, atUs: f.now(), sequence: 2, phase: "words" as const, text: "Steve the old git hub spelling" };
  const beforeWords = f.events.slice();
  assert.equal(await activity(grant.revision, { ...words, atUs: f.now() + 1 }), false,
    "future words on an already open capture are refused");
  assert.deepEqual(f.events, beforeWords);
  assert.equal(await activity(grant.revision, words), true);
  assert.deepEqual(f.events.slice(beforeWords.length).map(event => [event.id, event.phase, event.atUs, event.sequence]),
    [[beforeWords[0]?.id, "words", f.now(), words.sequence]]);
  f.move(10_000);
  const firstWords = f.events.slice();
  assert.equal(await activity(grant.revision, { ...words, sequence: 3, atUs: f.now() }), true);
  assert.deepEqual(f.events, firstWords, "newer identical text advances the wire sequence without emitting");
  f.move(10_000);
  assert.equal(await activity(grant.revision, { ...words, sequence: 4, atUs: f.now(), text: words.text + " today" }), true);
  assert.equal(f.events.at(-1)?.replacement, false);
  const appended = f.events.slice();
  assert.equal(await activity(grant.revision, { ...words, sequence: 5, text: "older text that differs" }), true);
  assert.deepEqual(f.events, appended, "older audio cannot replace newer appended words");
  f.move(900_000);
  assert.equal(await activity(grant.revision, sample(stream, onset, 6, "pause", f.now())), true);

  const fullText = "word ".repeat(3276) + "last";
  assert.equal(fullText.length, 16_384);
  const atLimit = { ...words, atUs: f.now(), sequence: 7, text: fullText };
  const beforeLongWords = f.events.slice();
  const overLimit = await listener("form-activity?revision=" + encodeURIComponent(grant.revision), { ...atLimit, text: fullText + "x" });
  assert.equal(overLimit.status, 400, "private words one character over the limit are rejected");
  assert.deepEqual(f.events, beforeLongWords);
  assert.equal(await activity(grant.revision, atLimit), true);
  assert.deepEqual(f.events.slice(beforeLongWords.length).map(event => [event.id, event.phase, event.text]),
    [[beforeWords[0]?.id, "words", fullText]]);
  assert.equal(voiceStateStore.state().transcript, undefined);

  const id = randomUUID();
  const previous = queued("Steve").length;
  const result = await final(grant.captureRevision!, "Steve the corrected spelling", id, onset, f.now());
  assert.deepEqual(await result.json(), { accepted: true });
  assert.equal(await activity(grant.revision, { ...words, sequence: 8, atUs: f.now(), text: "arrived after final" }), true);
  assert.deepEqual(await (await final(grant.captureRevision!, "Steve the corrected spelling", id, onset, f.now())).json(), { accepted: true });
  assert.equal(queued("Steve").length, previous);
  assert.deepEqual(f.events.map(e => [e.phase, e.sequence, e.text, e.replacement]), [
    ["start", 1, undefined, false], ["words", 2, "Steve the old GitHub spelling", false],
    ["words", 3, "Steve the old GitHub spelling today", false], ["pause", 4, "Steve the old GitHub spelling today", false],
    ["words", 5, fullText, true], ["final", 6, "Steve the corrected spelling", true],
  ]);
  assert.equal(new Set(f.events.map(e => e.id)).size, 1);
});

test("invalid speech transitions preserve the capture and allow a same-sequence pause", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true);
  f.move(750_000);
  assert.equal(await activity(grant.revision, sample(stream, onset, 2, "pause", f.now())), true);
  f.move(100_000);
  const resumedAt = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 3, "start", resumedAt)), true);
  f.move(750_000);
  const beforePause = f.events.slice();
  const pause = sample(stream, onset, 4, "pause", f.now());
  assert.equal(await activity(grant.revision, { ...pause, phase: "start" }), false,
    "a consecutive start while speaking is refused");
  assert.deepEqual(f.events, beforePause);
  assert.equal(await activity(grant.revision, { ...pause, atUs: resumedAt - 1 }), false,
    "a pause before the most recent speech boundary is refused");
  assert.deepEqual(f.events, beforePause);
  assert.equal(await activity(grant.revision, pause), true);
  assert.deepEqual(f.events.slice(beforePause.length).map(({ id, phase, sequence, atUs }) => [id, phase, sequence, atUs]),
    [[beforePause[0]?.id, "pause", pause.sequence, pause.atUs]]);
});

test("a sequence gap invalidates its reservation once and settles the pending deadline", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  f.move(1000);
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true);
  const checking = voiceStateStore.beginFormDeadlineCheck(f.now() + 1_000_000);
  const { check } = (await directive()).formCapture!;
  f.move(750_000);
  assert.equal(await activity(grant.revision, sample(stream, onset, 3, "pause", f.now())), false);
  assert.deepEqual(await checking, { kind: "unavailable" });
  assert.equal(await activity(grant.revision, sample(stream, onset, 2, "pause", f.now())), false);
  assert.equal(await coverage(stream, check!, null), false);
  assert.deepEqual(f.events.map(({ phase }) => phase), ["start", "invalidated"]);
  assert.equal(f.events[0]?.id, f.events[1]?.id);
  assert.equal((await directive()).formCapture?.stream, stream);
});

for (const terminal of [true, false]) {
  test("the 65th capture " + (terminal ? "evicts a terminal record" : "invalidates a stream full of unresolved captures"), async t => {
    const f = fixture(t, claimFinal);
    await config({ backend: "fluidaudio" });
    await hello();
    const grant = await directive();
    const { stream } = grant.formCapture!;
    for (let index = 0; index < 64; index++) {
      f.move(2_000);
      assert.equal(await activity(grant.revision, sample(stream, f.now(), 1, "start")), true);
      if (index === 0 && terminal) {
        assert.deepEqual(await (await final(grant.revision, "Steve first capture", randomUUID(), f.now())).json(), { accepted: true });
        assert.equal(await activity(grant.revision, sample(stream, f.now(), 2, "pause")), true,
          "the terminal record still acknowledges an ordered tail without publishing it");
      }
    }
    const starts = f.events.filter(event => event.phase === "start");
    assert.equal(starts.length, 64);
    assert.equal((await directive()).formCapture?.stream, stream);
    f.move(2_000);
    assert.equal(await activity(grant.revision, sample(stream, f.now(), 1, "start")), terminal);
    const invalidations = f.events.filter(event => event.phase === "invalidated").map(event => event.id);
    assert.deepEqual(invalidations, terminal ? [] : starts.map(event => event.id));
    assert.equal((await directive()).formCapture?.stream, terminal ? stream : undefined);
    assert.equal(f.events.filter(event => event.phase === "start").length, terminal ? 65 : 64);
    if (terminal) {
      assert.equal(await activity(grant.revision, sample(stream, starts[0]!.onsetUs!, 3, "pause", f.now())), false,
        "the terminal record is no longer present to acknowledge its tail");
      for (const start of starts.slice(1)) {
        assert.equal(await activity(grant.revision, { stream, onsetUs: start.onsetUs!, atUs: f.now(),
          sequence: 2, phase: "words", text: "Still active" }), true);
        assert.equal(f.events.at(-1)?.id, start.id);
      }
    }
  });
}

test("an invalidation received before its start blocks reopening and keeps ordinary final-only delivery", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio", listeningMode: "always-on", cancelWindow: { enabled: false } });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  f.move(1000);
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 2, "invalidated")), true);
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), false);
  assert.equal(f.events.length, 0, "the subscriber never saw this retired capture");
  const check = voiceStateStore.beginFormDeadlineCheck(f.now() + 1000);
  const offer = (await directive()).formCapture?.check;
  assert.ok(offer);
  f.move(2000);
  assert.equal(await coverage(stream, offer, { fromUs: onset, throughUs: f.now() }), true);
  assert.deepEqual(await check, { kind: "confirmed", captureIds: [] });
  assert.deepEqual(await (await final(grant.revision, "Steve ordinary final", randomUUID(), onset)).json(), { accepted: true });
  assert.deepEqual(f.events.map(event => [event.phase, event.capability]), [["final", "final-only"]]);
  assert.deepEqual(queued("Steve"), ["ordinary final"]);

  f.move(2000);
  assert.equal(await activity(grant.revision, sample(stream, f.now(), 1, "start")), true);
  assert.deepEqual(await (await final(grant.revision, "Steve another final", randomUUID(), f.now())).json(), { accepted: true });
  for (let index = 0; index < 63; index++) {
    f.move(2000);
    assert.equal(await activity(grant.revision, sample(stream, f.now(), 1, "start")), true);
  }
  assert.equal((await directive()).formCapture?.stream, stream, "capacity can evict the other terminal record");
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), false,
    "ordinary final-only delivery and capacity pressure preserve the late-start guard");
});

test("an unresolved capture expires at 310 seconds while its listener stays authorized", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  t.mock.method(performance, "now", () => f.now() / 1000);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true);
  const advance = (ms: number) => { f.move(ms * 1000); t.mock.timers.tick(ms); };
  const heartbeatMs = Math.floor(VOICE_HELLO_LAPSE_MS / 2);
  let remaining = 309_999;
  while (remaining > heartbeatMs) {
    advance(heartbeatMs);
    await hello();
    remaining -= heartbeatMs;
  }
  advance(remaining);
  assert.equal(await activity(grant.revision, { stream, onsetUs: onset, atUs: f.now(), sequence: 2,
    phase: "words", text: "Still active" }), true);
  assert.deepEqual(f.events.map(event => event.phase), ["start", "words"]);
  advance(1);
  assert.deepEqual(f.events.map(event => event.phase), ["start", "words", "invalidated"]);
  assert.equal(f.events.at(-1)?.atUs, onset + 310_000_000);
  assert.equal(await activity(grant.revision, sample(stream, onset, 3, "pause", f.now())), false);
  assert.equal(f.events.filter(event => event.phase === "invalidated").length, 1);
  assert.equal((await directive()).formCapture?.stream, stream);
});

test("legacy peers get final-only once and cannot forge it through form activity", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio", cancelWindow: { enabled: false } });
  await hello();
  const capable = await directive();
  assert.ok(capable.formCapture);
  await hello("fluidaudio", false);
  const grant = await directive();
  assert.equal(grant.formCapture, undefined);
  assert.equal(grant.revision, capable.revision, "the same owner still holds the issued capture");
  assert.equal(voiceStateStore.formCaptureCapability(), "final-only");
  f.move(20_000);
  const start = sample(capable.formCapture.stream, f.now(), 1, "start");
  assert.equal(await activity(grant.revision, start), false);
  assert.equal(f.events.length, 0, "a legacy peer cannot open a private capture");
  assert.equal(await activity(grant.revision, { ...start, phase: "pause" }), false);
  assert.deepEqual(await voiceStateStore.beginFormDeadlineCheck(f.now() + 20_000), { kind: "unavailable" });
  const id = randomUUID();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await final(grant.revision, "Steve read this once", id)).json(), { accepted: true });
  }
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0]?.capability, "final-only");
  assert.deepEqual(queued("Steve"), ["read this once"]);
  await hello();
  assert.equal((await directive()).formCapture?.stream, start.stream);
  assert.equal(await activity(grant.revision, start), true, "the same report is admissible after negotiation");
  assert.equal(f.events.at(-1)?.phase, "start");
});

test("a subscriber exception on an authorized final preserves ordinary delivery exactly once", async t => {
  const f = fixture(t, update => {
    if (update.phase === "final") throw new Error("form subscriber failed");
  });
  await config({ backend: "fluidaudio", cancelWindow: { enabled: false } });
  await hello();
  const grant = await directive();
  assert.ok(grant.formCapture);
  f.move(10_000);
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(grant.formCapture.stream, onset, 1, "start")), true);
  const id = randomUUID();
  f.move(10_000);
  for (let i = 0; i < 2; i++) {
    const response = await final(grant.revision, "Steve fallback delivery", id, onset, f.now());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
  }
  assert.deepEqual(f.events.map(event => event.phase), ["start", "final"]);
  assert.equal(f.events[0]?.id, f.events[1]?.id);
  assert.deepEqual(queued("Steve"), ["fallback delivery"]);
});

test("a late pre-deadline start reserves its capture before recognition and exact-deadline starts are excluded", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  const opened = f.now();
  const deadline = opened + 2_000_000;
  const checking = voiceStateStore.beginFormDeadlineCheck(deadline);
  const { stream, check } = (await directive()).formCapture!;
  assert.equal(check?.deadlineUs, deadline);
  let outcome = "pending";
  void checking.then(result => { outcome = result.kind; });
  assert.equal(await coverage(stream, check!, { fromUs: opened, throughUs: deadline }), false);
  f.move(2_050_000);
  assert.equal(await coverage(stream, { ...check!, deadlineUs: deadline + 1 }, { fromUs: opened, throughUs: f.now() }), false);
  assert.equal(await coverage(stream, check!, { fromUs: opened, throughUs: deadline - 1 }), false);
  assert.equal(outcome, "pending");
  assert.equal(await activity(grant.revision, sample(stream, deadline - 20_000, 1, "start")), true);
  assert.equal(await activity(grant.revision, sample(stream, deadline, 1, "start")), true);
  assert.equal(await coverage(stream, check!, { fromUs: opened, throughUs: f.now() + 1 }), false,
    "a watermark ahead of the daemon clock is refused after the deadline");
  assert.equal(outcome, "pending", "a future watermark cannot settle the check");
  assert.equal(await coverage(stream, check!, { fromUs: opened, throughUs: f.now() }), true);
  assert.deepEqual(await checking, { kind: "confirmed", captureIds: [f.events[0]?.id] });
  assert.equal(await coverage(stream, check!, { fromUs: opened, throughUs: f.now() }), false);
  const response = await final(grant.revision, "stop", randomUUID(), deadline - 20_000);
  assert.equal(response.status, 200);
  assert.equal(f.events.at(-1)?.id, f.events[0]?.id);
  assert.equal(f.events.at(-1)?.phase, "final");
});

for (const [text, wake, kept] of [["Houston, Steve, check the build", "heard", "Steve, check the build"], ["Steve, check the build", "none", "Steve, check the build"]] as const) {
  test(`live form words still in flight when a reply starts keep their wake word state: ${wake}`, async t => {
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled: true });
    t.after(async () => {
      await config({ wakeWordRequired: false });
      applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled: false });
    });
    await config({ backend: "fluidaudio", wakeWordRequired: true, wakeWord: "Houston" });
    await hello();
    const { events, now, move } = fixture(t);
    const grant = await directive();
    const stream = grant.formCapture!.stream;
    move(20_000);
    const onset = now();
    assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true);
    move(1_000);
    const words = { stream, onsetUs: onset, atUs: now(), sequence: 2, phase: "words" as const, text };
    // The reply took the speaker after these words were heard and before they arrived.
    t.mock.method(voiceStateStore, "speechCapture", () => undefined);
    t.mock.method(voiceStateStore as unknown as { repliedOverGrant(): object }, "repliedOverGrant",
      () => ({ captureRevision: grant.captureRevision, issuedHostUs: onset - 1, withdrawnAtUs: now() + 1 }));
    assert.equal(await activity(grant.revision, words), true);
    assert.deepEqual([events.at(-1)?.wake, events.at(-1)?.text], [wake, kept]);
  });
}

test("coverage admission stops at the host-clock acknowledgement deadline even before the timer fires", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  await directive();
  const deadlineUs = f.now() + 1000;
  const within = voiceStateStore.beginFormDeadlineCheck(deadlineUs);
  const expired = voiceStateStore.beginFormDeadlineCheck(deadlineUs);
  const first = (await directive()).formCapture;
  const second = (await directive()).formCapture;
  assert.ok(first?.check && second?.check);

  const cutoffUs = deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000;
  f.move(cutoffUs - f.now() - 1);
  assert.equal(await coverage(first.stream, first.check, { fromUs: first.check.openedUs, throughUs: f.now() }), true);
  assert.deepEqual(await within, { kind: "confirmed", captureIds: [] });
  f.move(1);
  assert.equal(await coverage(second.stream, second.check, { fromUs: second.check.openedUs, throughUs: f.now() }), false);
  assert.deepEqual(await expired, { kind: "unavailable" });
});

test("confirmed onset coverage reserves pending recognition and later discard invalidates that identity", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  const { stream } = grant.formCapture!;
  f.move(1000);
  const onset = f.now();
  assert.equal(await activity(grant.revision, sample(stream, onset, 1, "start")), true);
  const checking = voiceStateStore.beginFormDeadlineCheck(onset + 1000);
  const check = (await directive()).formCapture?.check;
  assert.ok(check);
  f.move(1000);
  assert.equal(await coverage(stream, check, { fromUs: onset, throughUs: f.now() }), true);
  const capture = f.events[0];
  assert.ok(capture);
  assert.deepEqual(await checking, { kind: "confirmed", captureIds: [capture.id] });
  assert.equal(await activity(grant.revision, sample(stream, onset, 2, "invalidated", f.now())), true);
  assert.deepEqual(f.events.map(event => [event.id, event.phase]), [[capture.id, "start"], [capture.id, "invalidated"]]);

  const next = voiceStateStore.beginFormDeadlineCheck(f.now() + 1000);
  const fresh = (await directive()).formCapture?.check;
  assert.ok(fresh);
  f.move(1000);
  assert.equal(await coverage(stream, fresh, { fromUs: fresh.openedUs, throughUs: f.now() }), true);
  assert.deepEqual(await next, { kind: "confirmed", captureIds: [] });
});

test("quiet is proved by classified input, while timeout, gaps and a revoked grant return unavailable", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const active = await directive();
  const checking = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
  // Peek at the pending request so the pre-offer POST has genuinely valid check fields.
  const pending = voiceStateStore.formCaptureDirective(listenerId, false);
  assert.ok(pending?.check);
  const { check, stream } = pending;
  assert.equal(stream, active.formCapture?.stream);
  let settled = false;
  void checking.then(() => { settled = true; });
  f.move(10_000);
  const complete = { fromUs: check.openedUs, throughUs: f.now() };
  assert.equal(await coverage(stream, check, complete), false, "coverage before the directive offer is refused");
  assert.equal(settled, false);
  assert.deepEqual((await directive()).formCapture, pending);
  assert.equal(await coverage(randomUUID(), check, complete), false, "coverage from another stream is refused");
  assert.equal(settled, false);
  assert.equal(await coverage(stream, check, { ...complete, fromUs: check.openedUs + 1 }), false);
  assert.equal(await coverage(stream, check, complete), true);
  assert.deepEqual(await checking, { kind: "confirmed", captureIds: [] });

  const gap = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
  const gapCheck = (await directive()).formCapture!.check!;
  assert.equal(await coverage(stream, gapCheck, null), true);
  assert.deepEqual(await gap, { kind: "unavailable" });

  const timeout = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
  await directive();
  t.mock.timers.tick(5010);
  assert.deepEqual(await timeout, { kind: "unavailable" });

  const revoked = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
  const revokedCheck = (await directive()).formCapture!.check!;
  const onset = f.now();
  assert.equal(await activity(active.revision, sample(stream, onset, 1, "start")), true);
  await config({ muted: true });
  assert.deepEqual(await revoked, { kind: "unavailable" });
  assert.equal(f.events.at(-1)?.phase, "invalidated");
  assert.equal(await activity(active.revision, sample(stream, onset, 2, "pause")), false);
  assert.equal(await coverage(stream, revokedCheck, null), false);
  f.stop();
  assert.equal((await directive()).formCapture, undefined);
});

test("form deadline admission includes opening time and ten seconds, and rejects out-of-range or fractional timestamps", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const grant = await directive();
  assert.ok(grant.formCapture);
  const { stream } = grant.formCapture;
  const openedUs = f.now();
  const latestUs = openedUs + 10_000_000;

  for (const deadlineUs of [openedUs - 1, latestUs + 1, openedUs + 0.5]) {
    const pending = voiceStateStore.beginFormDeadlineCheck(deadlineUs);
    assert.deepEqual(await Promise.race([pending, Promise.resolve("pending")]),
      { kind: "unavailable" }, `invalid deadline ${deadlineUs} settles immediately`);
    const offered = (await directive()).formCapture;
    assert.equal(offered?.stream, stream);
    assert.equal(offered?.check, undefined);
  }

  const limits = [openedUs, latestUs];
  const pending = limits.map(deadlineUs => voiceStateStore.beginFormDeadlineCheck(deadlineUs));
  const checks: VoiceFormCheck[] = [];
  for (const deadlineUs of limits) {
    const offered = (await directive()).formCapture;
    assert.equal(offered?.stream, stream);
    assert.ok(offered?.check);
    assert.equal(offered.check.openedUs, openedUs);
    assert.equal(offered.check.deadlineUs, deadlineUs);
    checks.push(offered.check);
  }
  for (const [i, check] of checks.entries()) {
    f.move(check.deadlineUs - f.now());
    assert.equal(await coverage(stream, check, { fromUs: openedUs, throughUs: f.now() }), true);
    assert.deepEqual(await pending[i], { kind: "confirmed", captureIds: [] });
  }
});

test("four pending deadline checks can confirm and settling one frees a slot", async t => {
  const f = fixture(t);
  await config({ backend: "fluidaudio" });
  await hello();
  const current = await directive();
  assert.ok(current.formCapture);
  const { stream } = current.formCapture;
  const deadlines = Array.from({ length: 4 }, (_, i) => f.now() + (i + 1) * 10_000);
  const pending = deadlines.map(deadline => voiceStateStore.beginFormDeadlineCheck(deadline));
  const overflow = voiceStateStore.beginFormDeadlineCheck(f.now() + 50_000);
  assert.deepEqual(await Promise.race([overflow, Promise.resolve("pending")]), { kind: "unavailable" });
  async function offer(deadline: number) {
    const next = (await directive()).formCapture;
    assert.equal(next?.stream, stream);
    assert.ok(next?.check);
    assert.equal(next.check.deadlineUs, deadline);
    return next.check;
  }
  const offered = [];
  for (const deadline of deadlines) offered.push(await offer(deadline));
  assert.equal((await directive()).formCapture?.check, undefined);
  f.move(40_000);
  async function confirm(check: VoiceFormCheck) {
    assert.equal(await coverage(stream, check, { fromUs: check.openedUs, throughUs: f.now() }), true);
  }
  await confirm(offered[0]!);
  assert.deepEqual(await pending[0], { kind: "confirmed", captureIds: [] });
  const freshDeadline = f.now() + 20_000;
  const fresh = voiceStateStore.beginFormDeadlineCheck(freshDeadline);
  const freshOffer = await offer(freshDeadline);
  assert.equal(new Set([...offered, freshOffer].map(check => check.id)).size, 5);
  f.move(20_000);
  for (const check of offered.slice(1)) await confirm(check);
  await confirm(freshOffer);
  for (const outcome of [...pending.slice(1), fresh]) {
    assert.deepEqual(await outcome, { kind: "confirmed", captureIds: [] });
  }
  assert.deepEqual(f.events, []);
});

for (const mode of ["direct", "daemon-directed"] as const) {
  test(mode + " pauses retain one capture and Dispatch claims the command only after key-up", async t => {
    const { createVoiceFormService } = await import("../src/server/voice/form-conversation.ts");
    const { VoiceFormProviders } = await import("../src/server/voice/form-providers.ts");
    const windowId = randomUUID();
    const requests: string[] = [];
    const service = createVoiceFormService({ providers: new VoiceFormProviders({
      decisionSettings: () => ({ preference: "off", saved: {}, env: {} }),
      model: () => null,
    }) });
    const owner = new VoiceFormOwner({
      enabled: () => true, current: () => ({ windowId, focused: true, cards: [], formTargets: [dispatchForm.id] }),
      confirm: async () => true, protected: () => false, editorClaimed: () => false,
      open: scope => service.open(scope), request: (_window, reference) => requests.push(reference),
      nowUs: () => voiceStateStore.hostNowUs(),
      cover: (deadline, signal) => voiceStateStore.beginFormDeadlineCheck(deadline, signal),
    });
    const f = fixture(t, update => owner.receive(update));
    t.after(() => owner.dispose());
    await config({ listeningMode: "push-to-talk", backend: "fluidaudio", showTranscript: false, muted: false });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: mode === "direct" });
    t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: false }); });
    await hello();
    assert.equal((await shell(f.now())).status, 200);
    const armed = await directive();
    assert.equal(!!armed.localHold, mode === "direct");
    assert.equal(owner.receive({ id: "opening", onsetUs: f.now(), atUs: f.now(), phase: "final", speech: "ended",
      text: "Dispatch", capability: "activity", sequence: 1, held: false, releaseVerified: false, replacement: false }), true);
    await until(() => requests.length === 1, "Dispatch opens");
    const opening = requests.shift()!;
    const binding = owner.exchange({ kind: "take", reference: opening, windowId });
    assert.ok(binding && binding !== true && binding.kind === "open");
    const fields = dispatchForm.fields;
    const draft: FormState = {
      snapshot: { formId: dispatchForm.id, version: 6, fields: [
        { ...fields.repository, id: "repository", version: 1, value: "demo", options: [{ id: "demo", label: "Demo" }] },
        { ...fields.kind, id: "kind", version: 2, value: "ship", options: [{ id: "ship", label: "Ship" }] },
        { ...fields.intent, id: "intent", version: 3, value: "Fix login" },
        { ...fields.labels, id: "labels", version: 4, value: "" },
        { ...fields.model, id: "model", version: 5, value: null },
        { ...fields.effort, id: "effort", version: 6, value: null },
      ] },
      actions: [dispatchVoiceAction("dispatch", true)],
    };
    assert.equal(owner.exchange({ kind: "snapshot", reference: opening, windowId, instance: binding.instance, ...draft }), true);
    f.move(10_000);
    const press = f.now();
    let revision: string;
    if (mode === "direct") revision = armed.localHold!.grant + ":" + press;
    else {
      assert.equal((await shell(f.now(), press)).status, 200);
      const held = await listener("directive");
      revision = held.headers.get(VOICE_HELD_REVISION_HEADER)!;
      assert.ok(revision);
    }
    const stream = armed.formCapture!.stream;
    f.move(30_000);
    const onset = f.now();
    assert.equal(await activity(revision, sample(stream, onset, 1, "start")), true);
    for (const [sequence, phase] of [[2, "pause"], [3, "start"], [4, "pause"]] as const) {
      f.move(800_000);
      assert.equal(await activity(revision, sample(stream, onset, sequence, phase, f.now())), true);
    }
    assert.ok(f.events.every(event => event.held && !event.releaseVerified));
    assert.deepEqual(await voiceStateStore.beginFormDeadlineCheck(f.now() + 20_000), { kind: "unavailable" });
    const premature = new AbortController();
    const id = randomUUID();
    let responded = false;
    const attempt = final(revision, "send it", id, onset, f.now(), undefined, premature.signal)
      .then(response => { responded = true; return response; });
    if (mode === "daemon-directed") {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(responded, false, "the daemon-directed final waits on key-up");
      assert.equal(f.events.at(-1)?.phase, "pause");
      premature.abort();
    }
    assert.deepEqual(await (await attempt).json(), { accepted: false });
    assert.equal(f.events.at(-1)?.phase, "pause");
    f.move(100_000);
    const release = f.now();
    if (mode === "daemon-directed") assert.equal((await shell(f.now(), undefined, release)).status, 200);
    const localRelease = mode === "direct" ? release : undefined;
    const clipped = await final(revision, "send it", id, onset, release + 1000, localRelease);
    assert.deepEqual(await clipped.json(), { accepted: false });
    assert.equal(clipped.headers.get(VOICE_RELEASE_TIME_HEADER), String(release / 1000));
    assert.equal(f.events.at(-1)?.phase, "pause");

    // The clipped upload also registers key-up in direct mode. Let host time
    // pass the tail sample so the release cutoff is the only reason to refuse it.
    f.move(2_000);
    const previous = f.events.slice();
    const words: VoiceFormActivity = { stream, onsetUs: onset, sequence: 5, phase: "words", atUs: release + 1000, text: "submit" };
    assert.equal(await activity(revision, words), false, "private words beyond key-up are refused");
    assert.deepEqual(f.events, previous);
    const inBounds = { ...words, atUs: release - 1000 };
    assert.equal(await activity(revision, inBounds), true);
    assert.deepEqual(f.events.slice(previous.length), [{
      ...previous.at(-1), phase: "words", atUs: inBounds.atUs, sequence: words.sequence, text: words.text,
    }]);

    assert.deepEqual(requests, [], "the recognized preview still cannot execute before the final");
    assert.deepEqual(await (await final(revision, "send it", id, onset, release - 1000, localRelease)).json(), { accepted: true });
    assert.equal(f.events.at(-1)?.phase, "final");
    assert.equal(f.events.at(-1)?.releaseVerified, true);
    assert.equal(new Set(f.events.map(event => event.id)).size, 1);
    assert.equal(requests.length, 1);
    const execution = owner.exchange({ kind: "take", reference: requests[0]!, windowId });
    assert.ok(execution && execution !== true && execution.kind === "execute");
    const claim = { kind: "claim" as const, reference: execution.attempt, windowId, instance: execution.instance, ...draft,
      binding: { target: "dispatch" as const, submissionDigest: "a".repeat(64) } };
    assert.equal(owner.exchange(claim), true);
    assert.equal(owner.exchange(claim), undefined);
  });
}

test("a dropped-dictation report invalidates the private held capture for its revision exactly once", async t => {
  const f = fixture(t);
  await config({ listeningMode: "push-to-talk", backend: "fluidaudio", showTranscript: false, muted: false });
  await hello();
  assert.equal((await shell(f.now())).status, 200);
  f.move(10_000);
  const press = f.now();
  assert.equal((await shell(f.now(), press)).status, 200);
  const held = await listener("directive");
  assert.equal(held.status, 200);
  const revision = held.headers.get(VOICE_HELD_REVISION_HEADER);
  const grant: VoiceListenerDirective = await held.json();
  assert.ok(revision && grant.formCapture);
  const { stream } = grant.formCapture;

  f.move(30_000);
  assert.equal(await activity(revision, sample(stream, f.now(), 1, "start")), true);
  const [start] = f.events;
  assert.ok(start?.phase === "start" && start.held);
  assert.equal(f.events.length, 1);

  f.move(800_000);
  const drop = { reason: "interrupted", released: false, holdMs: (f.now() - press) / 1000, phrases: 1 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await listener("dropped?revision=" + encodeURIComponent(revision), drop);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
    assert.deepEqual(f.events.map(event => [event.phase, event.id, event.sequence]),
      [["start", start.id, 1], ["invalidated", start.id, 2]], "the dropped route retires the original capture once");
  }
});

function frameVad(pcm: Float32Array, onSegment?: () => void, onsetDelayWindows = 0): Parameters<typeof recordingSegments>[1] {
  return ms => {
    let quiet = 0;
    let voicedWindows = 0;
    let voice = false;
    let ready = false;
    return {
      acceptWaveform(window) {
        const active = window.some(value => value > 0);
        if (active) { voice = true; quiet = 0; voicedWindows++; }
        else if (voice && ++quiet * 32 >= ms) { voice = false; ready = true; voicedWindows = 0; }
      },
      isDetected: () => voice && voicedWindows > onsetDelayWindows,
      isEmpty: () => !ready,
      flush() { ready = voice; },
      front() {
        onSegment?.();
        return { start: 0, samples: pcm };
      },
      pop() { ready = false; },
      reset() { voice = false; quiet = 0; ready = false; voicedWindows = 0; },
    };
  };
}

for (const beyondRelease of [false, true]) {
  test(beyondRelease ? "Sherpa's authorized held final uses the ordinary capture ID when the private onset is beyond key-up"
    : "Sherpa's authorized held final retains the private capture ID when the onset timestamps differ", async t => {
    const f = fixture(t, claimFinal);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", listeningMode: "push-to-talk", showTranscript: false });

    const frameUs = 32_000;
    const pcm = new Float32Array(WINDOW * 32).fill(0.25);
    // The private clock retains the first classified window. Ordinary held
    // speech uses the later window on which the detector confirms the onset.
    const delayWindows = 1;
    const uploads: { speechOnset: string | null; formOnset: string | null; accepted: boolean }[] = [];
    const probes: { speechOnset: number; formOnset: string | null }[] = [];
    let pressed = false;
    let releaseUs: number | undefined;
    let ordinaryId: string | undefined;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const request = new URL(url);
      if (request.pathname === "/voice/listener/directive" && !pressed) {
        pressed = true;
        f.move(10_000);
        assert.equal((await shell(f.now(), f.now())).status, 200);
      }
      if (request.pathname === "/voice/listener/speech") {
        const event = JSON.parse(String(init.body));
        if (event.phase !== "finish") probes.push({
          speechOnset: event.speechStartUs, formOnset: new Headers(init.headers).get(VOICE_FORM_ONSET_HEADER),
        });
      }
      if (request.pathname !== "/voice/utterances") return app.request(url, init);
      const wire = new Headers(init.headers);
      assert.ok(releaseUs !== undefined);
      if (beyondRelease) wire.set(VOICE_FORM_ONSET_HEADER, String(releaseUs + 1000));
      const speechOnset = wire.get(VOICE_SPEECH_START_HEADER);
      ordinaryId = JSON.stringify([wire.get(VOICE_LISTENER_ID_HEADER), request.searchParams.get("revision"), Number(speechOnset)]);
      const response = await app.request(url, { ...init, headers: wire });
      uploads.push({
        speechOnset,
        formOnset: wire.get(VOICE_FORM_ONSET_HEADER),
        accepted: (await response.clone().json()).accepted,
      });
      return response;
    });
    await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm, undefined, delayWindows), signal, () => {
      f.move(frameUs);
      return f.now();
    }, delayWindows), async () => {
      await until(() => f.events.some(event => event.phase === "start"), "the daemon acknowledges the private onset before key-up");
      assert.deepEqual(f.events.map(event => event.phase), ["start"]);
      f.move(10_000);
      releaseUs = f.now();
      assert.equal((await shell(f.now(), undefined, releaseUs)).status, 200);
      // The injected timestamp is after key-up and already in the host clock's past.
      if (beyondRelease) f.move(2000);
      return { text: "Steve held words", tokens: [], timestamps: [], durations: [] };
    });

    const [start, settled] = f.events;
    assert.deepEqual(f.events.map(event => event.phase), ["start", "final"]);
    assert.ok(start?.onsetUs !== undefined && settled && releaseUs !== undefined);
    const ordinaryOnset = start.onsetUs + frameUs;
    assert.ok(probes.length > 0);
    for (const probe of probes) assert.deepEqual(probe, { speechOnset: ordinaryOnset, formOnset: String(start.onsetUs) });
    assert.equal(settled.id, beyondRelease ? ordinaryId : start.id,
      beyondRelease ? "the final uses the ordinary ID when the private onset is beyond key-up" : "the authorized final settles the private capture");
    assert.equal(settled.onsetUs, beyondRelease ? ordinaryOnset : start.onsetUs);
    assert.equal(settled.held, true);
    assert.equal(settled.releaseVerified, true);
    assert.equal(settled.capability, beyondRelease ? "final-only" : "activity");
    assert.deepEqual(uploads, [{
      speechOnset: String(ordinaryOnset), formOnset: String(beyondRelease ? releaseUs + 1000 : start.onsetUs), accepted: true,
    }]);
    assert.equal(voiceStateStore.state().transcript, undefined);
  });
}

for (const scenario of ["live", "completed", "lost invalidation", "lost invalidation acknowledgement"] as const) {
  const completed = scenario === "completed";
  const lost = scenario.startsWith("lost");
  test(completed ? "Sherpa invalidates an acknowledged private capture when the detector returns an overlong segment"
    : lost ? "Sherpa recovers later deadline coverage after an overlong capture's " + scenario
      : "Sherpa invalidates an acknowledged private capture when ongoing speech exceeds the segment limit", { timeout: 8000 }, async t => {
    if (lost) t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", listeningMode: "always-on", showTranscript: false, endOfSpeechMs: 5000 });
    const frameUs = 32_000;
    // EOF flushes the completed case just over 30 seconds, within the live
    // buffer's lead-in allowance. In the live case, speech crosses that
    // allowance with enough trailing quiet to distinguish discard from EOF.
    const voicedWindows = completed ? Math.floor(30_000_000 / frameUs) + 1 : 960;
    const quietWindows = completed ? 0 : lost ? 640 : 64;
    const pcm = new Float32Array(WINDOW * (voicedWindows + quietWindows));
    pcm.fill(0.25, 0, WINDOW * voicedWindows);
    let completedSegments = 0;
    const detector = frameVad(pcm, () => { completedSegments++; });
    const attempted: VoiceFormActivity[] = [];
    const acknowledged: VoiceFormActivity[] = [];
    const coverageReports: VoiceFormCoverage[] = [];
    const dropInvalidation = deferred();
    t.after(dropInvalidation.resolve);
    let invalidationInFlight = false;
    const checks: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck>[] = [];
    const offers: VoiceFormCheck[] = [];
    let uploads = 0;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const path = new URL(url).pathname;
      const report: VoiceFormActivity | undefined = path === "/voice/listener/form-activity"
        ? JSON.parse(String(init.body)) : undefined;
      if (report) attempted.push(report);
      if (lost && report?.phase === "invalidated" && !invalidationInFlight) {
        invalidationInFlight = true;
        await dropInvalidation.promise;
        if (scenario === "lost invalidation acknowledgement") {
          const response = await app.request(url, init);
          assert.deepEqual(await response.json(), { accepted: true });
          acknowledged.push(report);
          throw new Error("lost Sherpa invalidation acknowledgement after daemon acceptance");
        }
        throw new Error("lost Sherpa invalidation before daemon receipt");
      }
      if (scenario === "lost invalidation" && report?.phase === "invalidated" && attempted.length === 3) {
        throw new Error("the first cleanup retry also fails before daemon receipt");
      }
      if (path === "/voice/utterances") uploads++;
      if (path === "/voice/listener/form-coverage") coverageReports.push(JSON.parse(String(init.body)));
      const response = await app.request(url, init);
      if (report && (await response.clone().json()).accepted) acknowledged.push(report);
      if (path === "/voice/listener/directive" && offers.length < checks.length) {
        const next: VoiceListenerDirective = await response.clone().json();
        if (next.formCapture?.check) offers.push(next.formCapture.check);
      }
      return response;
    });
    await playRecording(client, signal => recordingSegments(pcm, detector, signal, () => {
      f.move(frameUs);
      if (invalidationInFlight && !checks.length) {
        // Open on the first fresh frame, while the invalidation is in flight.
        // The restarted detector covers this whole window, so the report gap
        // must be what makes it unavailable.
        checks.push(voiceStateStore.beginFormDeadlineCheck(f.now() + 2_000_000));
        dropInvalidation.resolve();
      }
      if (lost && coverageReports.length === checks.length && checks.length > 0 &&
          checks.length < (scenario === "lost invalidation" ? 4 : 3) &&
          f.now() > (attempted[1]?.atUs ?? Infinity) + 7_000_000) {
        // Wait for the ordinary detector to finish discarding its replayed
        // context, then open each fresh window after the last coverage attempt.
        checks.push(voiceStateStore.beginFormDeadlineCheck(f.now() + 100_000));
      }
      return f.now();
    }), async () => assert.fail("an overlong command must not reach final recognition"));

    if (completed) assert.equal(completedSegments, 1, "segmentation reads the completed overlong result");
    const [start, invalidated] = attempted;
    assert.ok(start && invalidated);
    assert.equal(invalidated.onsetUs, start.onsetUs);
    const elapsedUs = invalidated.atUs - start.atUs;
    assert.ok(elapsedUs >= 30_000_000 && elapsedUs <= voicedWindows * frameUs,
      "the capture is invalidated as soon as the overlong segment is discarded");
    if (lost) {
      const count = scenario === "lost invalidation" ? 4 : 3;
      assert.deepEqual(await Promise.race([checks[1], Promise.resolve("pending")]), { kind: "unavailable" },
        "a later deadline cannot confirm a discarded capture while cleanup is unconfirmed");
      assert.equal(checks.length, count);
      assert.equal(offers.length, count);
      assert.deepEqual(coverageReports.map(report => report.id), offers.map(check => check.id));
      assert.equal(coverageReports[0]?.coverage, null, "the affected window is unavailable");
      assert.equal(coverageReports[1]?.coverage, null, "a later window cannot confirm an unretired capture");
      assert.ok(coverageReports.at(-1)?.coverage, "a fresh check proves coverage after cleanup succeeds");
      assert.equal(new Set(coverageReports.map(report => report.stream)).size, 1);
      assert.deepEqual(await Promise.all(checks.map(check => Promise.race([check, Promise.resolve("pending")]))), [
        ...Array.from({ length: count - 1 }, () => ({ kind: "unavailable" })),
        { kind: "confirmed", captureIds: [] },
      ]);
      assert.deepEqual(attempted.slice(2), Array.from({ length: count - 2 }, () => invalidated),
        "Sherpa retries the original invalidation without advancing its sequence");
      assert.deepEqual(acknowledged.map(report => report.phase), scenario === "lost invalidation"
        ? ["start", "invalidated"] : ["start", "invalidated", "invalidated"]);
    } else {
      assert.deepEqual(attempted, acknowledged);
      assert.deepEqual(acknowledged.map(report => report.phase), ["start", "invalidated"]);
    }
    assert.deepEqual(f.events.map(event => event.phase), ["start", "invalidated"]);
    assert.equal(f.events[0]?.id, f.events[1]?.id);
    assert.equal(uploads, 0);
    assert.deepEqual(queued("Steve"), []);
  });
}

for (const scenario of ["whitespace recognition", "rejected recognition", "upload HTTP error", "upload refusal",
  "upload transport rejection", "exhausted held retries"] as const) {
  test("Sherpa invalidates an acknowledged start once after " + scenario, async t => {
    const held = scenario === "exhausted held retries";
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 5000,
      listeningMode: held ? "push-to-talk" : "always-on" });
    if (held) {
      const report = await app.request("/voice/shell-report", { method: "POST", headers,
        body: JSON.stringify({ capabilities: { hotkey: { available: true } }, registeredHotkey: "cmd+ctrl+alt+v",
          pushToTalkSession: voiceStateStore.state().pushToTalkSession, reportedAtHostUs: f.now(), pushToTalkPressedAtHostUs: f.now(), pushToTalk: true }),
      });
      assert.equal(report.status, 200);
    }
    const pcm = new Float32Array(WINDOW * 32).fill(0.25);
    const failure = new Error("Sherpa final decode failed");
    const uploadFailure = new Error("Sherpa upload transport failed");
    let startAcknowledged = false;
    const uploads: string[] = [];
    let decoded = 0;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/voice/utterances") {
        assert.equal(startAcknowledged, true);
        const { id, text } = JSON.parse(String(init.body));
        assert.equal(text, "Steve decoded words");
        uploads.push(id);
        if (scenario === "upload transport rejection") throw uploadFailure;
        if (scenario === "upload HTTP error") return Response.json({}, { status: 502 });
        return Response.json({ accepted: false }, held
          ? { headers: { [VOICE_HELD_REVISION_HEADER]: parsed.searchParams.get("revision")! } } : undefined);
      }
      const response = await app.request(url, init);
      if (parsed.pathname.endsWith("/form-activity") && JSON.parse(String(init.body)).phase === "start") {
        startAcknowledged = (await response.clone().json()).accepted === true;
      }
      return response;
    });
    const playing = playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
      f.move(32_000); return f.now();
    }), async () => {
      await until(() => startAcknowledged, "daemon acknowledges the start before final recognition settles");
      decoded++;
      if (scenario === "rejected recognition") throw failure;
      return { text: scenario === "whitespace recognition" ? " \t\n " : "Steve decoded words", tokens: [], timestamps: [], durations: [] };
    });
    if (scenario === "rejected recognition") await assert.rejects(playing, error => error === failure);
    else if (scenario === "upload transport rejection") await assert.rejects(playing, error => error === uploadFailure);
    else if (scenario === "upload HTTP error") await assert.rejects(playing, /Utterance HTTP 502/);
    else if (scenario === "upload refusal") await assert.rejects(playing, /Daemon refused the capture/);
    else await playing;
    assert.equal(decoded, 1);
    assert.equal(uploads.length, held ? 3 : scenario.startsWith("upload") ? 1 : 0);
    if (held) assert.equal(new Set(uploads).size, 1);
    assert.deepEqual(f.events.map(event => event.phase), ["start", "invalidated"]);
    assert.equal(f.events[0]?.id, f.events[1]?.id);
    assert.deepEqual(queued("Steve"), []);
  });
}

for (const discarded of [false, true]) {
  test(discarded ? "Sherpa drops an unsent private start when recognition discards the capture"
    : "Sherpa drops an unsent private start when the ordinary final outwaits the report queue", { timeout: 8000 }, async t => {
    const f = fixture(t, claimFinal);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false });
    const unblock = deferred();
    t.after(unblock.resolve);
    let earlierAccepted = false;
    let submittedSegment = false;
    let uploads = 0;
    const earlierOnset = f.now() + 1000;
    const finalOnset = earlierOnset + 1000;
    const reports: VoiceFormActivity[] = [];
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/form-activity")) {
        const report: VoiceFormActivity = JSON.parse(String(init.body));
        reports.push(report);
        if (report.phase === "start") {
          if (report.onsetUs === earlierOnset) {
            await unblock.promise;
            const response = await app.request(url, init);
            earlierAccepted = (await response.clone().json()).accepted === true;
            return response;
          }
        }
      }
      if (path === "/voice/utterances") {
        uploads++;
        assert.deepEqual(reports.map(report => report.onsetUs), [earlierOnset],
          "ordinary final reaches transport while the private backlog is blocked");
        const response = await app.request(url, init);
        unblock.resolve();
        await until(() => earlierAccepted, "the preceding report finishes");
        return response;
      }
      return app.request(url, init);
    });
    const playing = playRecording(client, () => ({
      exhausted: false,
      hostNowUs: f.now,
      async next({ form }) {
        if (submittedSegment) {
          unblock.resolve();
          await until(() => earlierAccepted, "the preceding report finishes");
          return { done: true, value: undefined };
        }
        assert.ok(form);
        f.move(2000);
        form.activity("start", earlierOnset, earlierOnset);
        form.activity("start", finalOnset, finalOnset);
        submittedSegment = true;
        return { done: false, value: { samples: new Float32Array(WINDOW), formOnset: finalOnset } };
      },
    }), async () => ({ text: discarded ? " " : "Steve final words", tokens: [], timestamps: [], durations: [] }));
    await until(() => earlierAccepted, "settlement must proceed without an unbounded form drain");
    await playing;
    assert.deepEqual(reports.map(report => [report.phase, report.onsetUs]), [["start", earlierOnset]],
      "the queued start cannot reach the daemon after finalization or discard");
    const updates = f.events.filter(event => event.onsetUs === finalOnset);
    assert.deepEqual(updates.map(event => [event.phase, event.capability]), discarded ? [] : [["final", "final-only"]]);
    assert.equal(uploads, discarded ? 0 : 1);
  });
}

test("Sherpa withholds queued coverage while a discard waits for invalidation", { timeout: 8000 }, async t => {
  const f = fixture(t);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false });
  const unblock = deferred();
  const decoding = deferred();
  t.after(unblock.resolve);
  const reports: VoiceFormCoverage[] = [];
  const onsetUs = f.now() + 1000;
  let pausedInFlight = false;
  let batch = 0;
  let affected: Promise<unknown> | undefined;
  let fresh: Promise<unknown> | undefined;
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/form-activity") && JSON.parse(String(init.body)).phase === "pause") {
      pausedInFlight = true;
      await unblock.promise;
    }
    if (path.endsWith("/form-coverage")) reports.push(JSON.parse(String(init.body)));
    assert.notEqual(path, "/voice/utterances", "discarded recognition does not upload a final");
    return app.request(url, init);
  });
  const playing = playRecording(client, () => ({
    exhausted: false,
    hostNowUs: f.now,
    async next({ form }) {
      assert.ok(form);
      switch (batch++) {
        case 0:
          f.move(1000);
          form.activity("start", onsetUs, onsetUs);
          await until(() => f.events.length === 1, "the daemon sees the speech start");
          affected = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
          return { done: false, value: null };
        case 1: {
          const check = form.checks.values().next().value;
          assert.ok(check);
          f.move(20_000);
          form.activity("pause", onsetUs, f.now());
          await until(() => pausedInFlight, "pause holds up the report queue");
          form.cover(check, { fromUs: check.openedUs, throughUs: f.now() });
          return { done: false, value: { samples: new Float32Array(WINDOW), formOnset: onsetUs } };
        }
        case 2:
          assert.equal(f.events.at(-1)?.phase, "invalidated");
          f.move(1000);
          fresh = voiceStateStore.beginFormDeadlineCheck(f.now() + 10_000);
          return { done: false, value: null };
        case 3: {
          const check = form.checks.values().next().value;
          assert.ok(check);
          f.move(20_000);
          form.cover(check, { fromUs: check.openedUs, throughUs: f.now() });
          return { done: true, value: undefined };
        }
        default: return assert.fail("unexpected batch after confirmation");
      }
    },
  }), async () => {
    decoding.resolve();
    return { text: " ", tokens: [], timestamps: [], durations: [] };
  });
  await decoding.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  unblock.resolve();
  await playing;
  assert.equal(reports[0]?.coverage, null, "queued coverage must not confirm while cleanup is pending");
  assert.ok(reports[1]?.coverage, "a check opened after cleanup confirms normally");
  assert.deepEqual(await affected, { kind: "unavailable" });
  assert.deepEqual(await fresh, { kind: "confirmed", captureIds: [] });
  assert.deepEqual(f.events.map(event => event.phase), ["start", "pause", "invalidated"]);
  assert.equal(new Set(f.events.map(event => event.id)).size, 1);
});

test("Sherpa's negotiated detector reports two pauses during a stalled preview without changing final decoding", async t => {
  const f = fixture(t, claimFinal);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 5000 });
  // Relinquish the legacy macOS owner before the Sherpa client's hello.
  voiceStateStore.publish();
  const pcm = new Float32Array(WINDOW * 130);
  pcm.fill(0.25, WINDOW * 2, WINDOW * 20);
  pcm.fill(0.25, WINDOW * 52, WINDOW * 72);
  pcm.fill(0.25, WINDOW * 100, WINDOW * 120);
  const preview = deferred();
  t.after(preview.resolve);
  let finals = 0;
  let previewCalls = 0;
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => app.request(url, init));
  await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => { f.move(32_000); return f.now(); }), async () => {
    finals++;
    return { text: "Steve corrected recording", tokens: [], timestamps: [], durations: [] };
  }, async () => {
    previewCalls++;
    await preview.promise;
    return { text: "stale prefix", tokens: [], timestamps: [], durations: [] };
  });
  assert.equal(previewCalls, 1);
  assert.equal(finals, 1);
  assert.equal(voiceStateStore.state().transcript, undefined);
  assert.deepEqual(f.events.map(event => event.phase), ["start", "pause", "start", "pause", "start", "final"]);
  assert.equal(f.events.at(-1)?.text, "Steve corrected recording");
});

for (const losePause of [false, true]) {
  test(losePause ? "Sherpa invalidates a capture and its deadline when a pending-final pause acknowledgement is lost"
    : "Sherpa reports the form pause while final recognition is blocked without confirming a deadline", { timeout: 8000 }, async t => {
    if (losePause) t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t, losePause ? undefined : claimFinal);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 500, cancelWindow: { enabled: false } });
    const frameUs = 32_000;
    const pcm = new Float32Array(WINDOW * 160);
    // The first quiet batch establishes continuity before the second directive offers the check.
    pcm.fill(0.25, WINDOW * 64, WINDOW * 80);
    const releaseDecode = deferred();
    let decoding = false;
    let polls = 0;
    let ordinaryThroughUs = 0;
    let checking: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    let offered: VoiceFormCheck | undefined;
    let settled = false;
    let acceptedPause = false;
    let pendingAtLoss = false;
    let uploads = 0;
    const reports: { report: VoiceFormCoverage; sentAtUs: number }[] = [];
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === "/voice/listener/directive" && ++polls === 2) {
        checking = voiceStateStore.beginFormDeadlineCheck(f.now() + 1_080_000);
        void checking.then(() => { settled = true; });
        const response = await app.request(url, init);
        const next: VoiceListenerDirective = await response.clone().json();
        offered = next.formCapture?.check;
        return response;
      }
      if (pathname === "/voice/listener/form-coverage") {
        reports.push({ report: JSON.parse(String(init.body)), sentAtUs: f.now() });
      }
      if (pathname === "/voice/utterances") uploads++;
      const response = await app.request(url, init);
      if (losePause && pathname === "/voice/listener/form-activity") {
        const report: VoiceFormActivity = JSON.parse(String(init.body));
        if (report.phase === "pause") {
          acceptedPause = (await response.json()).accepted === true;
          pendingAtLoss = !settled;
          throw new Error("lost Sherpa pause acknowledgement after daemon acceptance");
        }
      }
      return response;
    });
    const playing = playRecording(client, signal => recordingSegments(pcm, frameVad(pcm, () => {
      ordinaryThroughUs = f.now();
    }), signal, () => {
      f.move(frameUs); return f.now();
    }), async () => {
      decoding = true;
      await releaseDecode.promise;
      return { text: "Steve ordinary final", tokens: [], timestamps: [], durations: [] };
    });
    try {
      await until(() => f.events.some(event => event.phase === "pause"), "form pause during final recognition");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(offered && checking);
      assert.equal(decoding, true);
      assert.equal(uploads, 0, "final recognition is still blocked");
      assert.deepEqual(f.events.map(event => event.phase), losePause ? ["start", "pause", "invalidated"] : ["start", "pause"],
        "subscriber boundaries while final recognition is blocked");
      assert.equal(new Set(f.events.map(event => event.id)).size, 1);
      assert.ok(ordinaryThroughUs < offered.deadlineUs && f.now() >= offered.deadlineUs,
        "lookahead can report a pause after the deadline while the ordinary scan is still short of it");
      assert.equal(reports.length, 0, "lookahead sends no coverage report while recognition is blocked");
      if (losePause) {
        assert.equal(acceptedPause, true, "the daemon published the pause before its acknowledgement was lost");
        assert.equal(pendingAtLoss, true);
        assert.deepEqual(await Promise.race([checking, Promise.resolve("pending")]), { kind: "unavailable" });
      } else {
        assert.equal(settled, false, "the daemon check stays pending");
      }
    } finally {
      releaseDecode.resolve();
      await playing;
    }
    assert.equal(uploads, 1);
    assert.deepEqual(f.events.map(event => event.phase), losePause ? ["start", "pause", "invalidated"] : ["start", "pause", "final"]);
    assert.equal(new Set(f.events.map(event => event.id)).size, 1);
    if (losePause) {
      assert.deepEqual(queued("Steve"), ["ordinary final"]);
      return;
    }
    assert.equal(reports.length, 1);
    const { report, sentAtUs } = reports[0]!;
    assert.equal(report.id, offered.id);
    assert.ok(report.coverage && report.coverage.throughUs >= offered.deadlineUs);
    assert.ok(sentAtUs >= offered.deadlineUs + 16 * frameUs, "ordinary scanning covers the onset lookback");
    assert.deepEqual(await checking, { kind: "confirmed", captureIds: [f.events[0]?.id] });
  });
}

test("Sherpa cancels the form pause lookahead when final recognition completes first", async t => {
  const f = fixture(t, claimFinal);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 500 });
  const pcm = new Float32Array(WINDOW * 80);
  pcm.fill(0.25, 0, WINDOW * 16);
  const reports: VoiceFormActivity[] = [];
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/voice/listener/form-activity") reports.push(JSON.parse(String(init.body)));
    if (pathname === "/voice/utterances") {
      // Keep playback alive through the turn in which an uncanceled lookahead would run.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return app.request(url, init);
  });
  await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
    f.move(32_000); return f.now();
  }), async () => ({ text: "Steve ordinary final", tokens: [], timestamps: [], durations: [] }));

  const start = reports.find(report => report.phase === "start");
  assert.ok(start);
  assert.deepEqual(reports.filter(report => report.onsetUs === start.onsetUs).map(report => report.phase),
    ["start"], "the original onset sends no pause to transport");
  assert.deepEqual(f.events.map(event => [event.phase, event.onsetUs]), [
    ["start", start.onsetUs], ["final", start.onsetUs],
  ]);
  assert.equal(f.events[0]?.id, f.events[1]?.id);
});

test("Sherpa withholds the form pause when speech resumes during lookahead with final recognition pending", { timeout: 8000 }, async t => {
  const f = fixture(t, claimFinal);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 500 });
  const pcm = new Float32Array(WINDOW * 80);
  pcm.fill(0.25, 0, WINDOW * 16);
  // Twenty 32 ms quiet windows put the resumed speech between the two thresholds.
  pcm.fill(0.5, WINDOW * 36);
  const releaseDecode = deferred();
  const makeVad = frameVad(pcm);
  let sawResumedSpeech = false;
  let lookaheadFinished = false;
  let decodes = 0;
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => app.request(url, init));
  const playing = playRecording(client, signal => recordingSegments(pcm, ms => {
    const vad = makeVad(ms);
    if (ms !== 750) return vad;
    const acceptWaveform = vad.acceptWaveform.bind(vad);
    vad.acceptWaveform = window => {
      if (window[0] === 0.5) sawResumedSpeech = true;
      acceptWaveform(window);
    };
    return vad;
  }, signal, () => { f.move(32_000); return f.now(); }), async () => {
    const firstDecode = ++decodes === 1;
    if (firstDecode) {
      // Playback schedules its lookahead before it calls the final decoder.
      setImmediate(() => { lookaheadFinished = true; });
      await releaseDecode.promise;
    }
    return { text: firstDecode ? "Steve first phrase" : "Steve resumed phrase", tokens: [], timestamps: [], durations: [] };
  });
  try {
    await until(() => lookaheadFinished && f.events.some(event => event.phase === "start"), "lookahead completes while final recognition is blocked");
    assert.deepEqual(f.events.map(event => event.phase), ["start"], "lookahead emits no pause for the original capture");
    assert.equal(sawResumedSpeech, true, "the form detector classifies the resumed PCM during lookahead");
    assert.equal(decodes, 1);
  } finally {
    releaseDecode.resolve();
    await playing;
  }
  assert.deepEqual(f.events.map(event => [event.phase, event.text]), [
    ["start", undefined], ["final", "Steve first phrase"],
    ["start", undefined], ["final", "Steve resumed phrase"],
  ], "the original and resumed speech each start and settle once");
  const [firstStart, firstFinal, resumedStart, resumedFinal] = f.events;
  assert.equal(firstStart!.id, firstFinal!.id);
  assert.notEqual(firstStart!.id, resumedStart!.id);
  assert.equal(resumedStart!.id, resumedFinal!.id);
  assert.ok(resumedStart!.onsetUs! > firstStart!.onsetUs!, "the resumed speech gets a later onset");
});

for (const rejectFirst of [false, true]) {
  test(rejectFirst ? "Sherpa resumes private previews on the same hidden capture after a decode rejection"
    : "Sherpa's completed preview decodes replace words under one hidden capture", { timeout: 8000 }, async t => {
    const f = fixture(t, claimFinal);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 5000 });
    const pcm = new Float32Array(WINDOW * 210).fill(0.25);
    const prefixes: number[] = [];
    let wordsBeforeRetry: number | undefined;
    let polls = 0;
    const words = () => f.events.filter(event => event.phase === "words");
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      if (new URL(url).pathname.endsWith("/directive") && ++polls > 1 && polls <= 3) {
        const expected = polls - 1 - Number(rejectFirst);
        if (expected > 0) {
          await until(() => words().length >= expected, "the previous private preview reaches the subscriber");
        }
      }
      return app.request(url, init);
    });
    const recognized = (text: string) => ({ text, tokens: [], timestamps: [], durations: [] });
    await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
      f.move(32_000); return f.now();
    }), async () => recognized("Steve final draft"), async samples => {
      prefixes.push(samples.length);
      if (prefixes.length === 1) {
        if (rejectFirst) throw new Error("Sherpa private preview decode failed");
        return recognized("Steve first draft");
      }
      if (rejectFirst && prefixes.length === 2) wordsBeforeRetry = words().length;
      return recognized("Steve corrected draft");
    });
    assert.ok(prefixes[1]! > prefixes[0]!, "the next decode receives a longer prefix");
    if (rejectFirst) assert.equal(wordsBeforeRetry, 0, "the rejected first prefix emits no words");
    const events = f.events.map(event => [event.phase, event.text, event.replacement]);
    assert.deepEqual(events, [
      ["start", undefined, false],
      ...(!rejectFirst ? [["words", "Steve first draft", false]] : []),
      ["words", "Steve corrected draft", !rejectFirst],
      ["final", "Steve final draft", true],
    ]);
    assert.equal(new Set(f.events.map(event => event.id)).size, 1);
    assert.equal(voiceStateStore.state().transcript, undefined);
  });
}

test("Sherpa decodes later private corrections while an earlier capture's preview is still pending", { timeout: 8000 }, async t => {
  const f = fixture(t, claimFinal);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 2000 });
  const pcm = new Float32Array(WINDOW * 250);
  pcm.fill(0.25, 0, WINDOW * 16);
  pcm.fill(0.25, WINDOW * 100);
  const stale = deferred();
  let staleCompleted = false;
  let firstSettledBeforeNextPreview = false;
  let previews = 0;
  let finals = 0;
  const words = () => f.events.filter(event => event.phase === "words");
  const recognized = (text: string) => ({ text, tokens: [], timestamps: [], durations: [] });
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => app.request(url, init));
  try {
    await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
      f.move(32_000); return f.now();
    }), async () => {
      if (++finals === 2) {
        await until(() => words().length === 2, "second capture publishes both private corrections");
        assert.equal(staleCompleted, false, "both later previews arrive while the old decode is still pending");
        stale.resolve();
        await until(() => staleCompleted, "the old decode completes before the next final is posted");
      }
      return recognized("Steve final draft");
    }, async () => {
      const preview = ++previews;
      if (preview === 1) {
        await stale.promise;
        staleCompleted = true;
        return recognized("late first preview");
      }
      if (preview === 2) {
        firstSettledBeforeNextPreview = f.events.filter(event => event.phase === "final").length === 1;
        return recognized("Steve next draft");
      }
      return recognized("Steve corrected next draft");
    });
  } finally {
    stale.resolve();
  }
  const settled = f.events.filter(event => event.phase === "final");
  assert.equal(settled.length, 2);
  assert.equal(firstSettledBeforeNextPreview, true);
  assert.notEqual(settled[0]?.id, settled[1]?.id);
  assert.equal(staleCompleted, true);
  assert.deepEqual(words().map(event => [event.id, event.text, event.replacement]), [
    [settled[1]?.id, "Steve next draft", false], [settled[1]?.id, "Steve corrected next draft", true],
  ]);
  assert.equal(voiceStateStore.state().transcript, undefined);
});

for (const scenario of ["late stop onset", "genuine silence", "refused start report", "post-deadline speech over steady background"] as const) {
  test("Sherpa deadline coverage settles after lookback with a " + scenario, { timeout: 8000 }, async t => {
    const speak = scenario !== "genuine silence";
    const refuse = scenario === "refused start report";
    const background = scenario === "post-deadline speech over steady background";
    const speechStartFrame = background ? 62 : 60;
    const onsetDelayWindows = 6;
    const frameUs = 32_000;
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 5000, cancelWindow: { enabled: false } });
    const pcm = new Float32Array(WINDOW * 160);
    if (background) pcm.fill(0.02);
    if (speak) pcm.fill(0.25, WINDOW * speechStartFrame, WINDOW * 156);
    const opened = deferred();
    const releaseDecode = deferred();
    let checking: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    let frames = 0;
    let deadline = 0;
    let reports = 0;
    let refused = 0;
    let reportedCoverage: VoiceFormCoverage["coverage"] | undefined;
    let finals = 0;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const path = new URL(url).pathname;
      if (refuse && path.endsWith("/form-activity") && JSON.parse(String(init.body)).phase === "start") {
        refused++;
        return Response.json({ accepted: false });
      }
      if (path.endsWith("/form-coverage")) {
        reports++;
        reportedCoverage = JSON.parse(String(init.body)).coverage;
      }
      return app.request(url, init);
    });
    const playing = playRecording(client, signal => recordingSegments(pcm, () => {
      let consecutive = 0;
      let voice = false;
      let ready = false;
      return {
        acceptWaveform(window) {
          if (window.some(value => value > 0.2)) {
            if (++consecutive > onsetDelayWindows) voice = true;
          } else consecutive = 0;
        },
        isDetected: () => voice,
        isEmpty: () => !ready,
        flush() { ready = voice; },
        front: () => ({ start: speechStartFrame * WINDOW, samples: pcm.subarray(speechStartFrame * WINDOW) }),
        pop() { ready = false; },
        reset() { consecutive = 0; voice = false; ready = false; },
      };
    }, signal, () => {
      f.move(frameUs);
      if (++frames === 60) {
        deadline = f.now() + 52_000;
        checking = voiceStateStore.beginFormDeadlineCheck(deadline);
        opened.resolve();
      }
      if (frames < 77) assert.equal(reports, 0, "The detector has not processed the onset lookback through the deadline");
      return f.now();
    }, onsetDelayWindows), async () => {
      await releaseDecode.promise;
      finals++;
      return { text: refuse ? "Steve ordinary final" : "stop", tokens: [], timestamps: [], durations: [] };
    });
    try {
      await Promise.race([opened.promise, playing]);
      assert.ok(checking);
      const result = await checking;
      assert.equal(reports, 1);
      assert.equal(finals, 0);
      assert.deepEqual(result, refuse ? { kind: "unavailable" }
        : { kind: "confirmed", captureIds: speak && !background ? [f.events[0]?.id] : [] });
      if (refuse) {
        assert.equal(refused, 1);
        assert.equal(reportedCoverage, null);
        assert.ok(f.now() > deadline);
      } else if (speak) {
        assert.deepEqual(f.events.map(event => event.phase), ["start"]);
        assert.equal(f.events[0]?.onsetUs, deadline - 52_000 + (speechStartFrame - 59) * frameUs);
      }
    } finally {
      releaseDecode.resolve();
      await playing;
    }
    if (speak) assert.equal(f.events.at(-1)?.phase, "final");
    if (refuse) assert.deepEqual(queued("Steve"), ["ordinary final"]);
  });
}

for (const reportToLose of ["start", "words"] as const) {
  test("Sherpa invalidates an accepted " + reportToLose + " and its deadline reservation when the acknowledgement is lost", { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, cancelWindow: { enabled: false } });
    const pcm = new Float32Array(WINDOW * 96);
    pcm.fill(0.25, WINDOW * 64);
    const reports: VoiceFormActivity[] = [];
    let coveragePosts = 0;
    let polls = 0;
    let offered: VoiceFormCheck | undefined;
    let checking: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    const draft = "Steve private draft";
    let acceptedAtLoss = false;
    let publishedAtLoss: FormCaptureUpdate | undefined;
    let pendingAtLoss = false;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === "/voice/listener/directive" && ++polls === 2) {
        checking = voiceStateStore.beginFormDeadlineCheck(f.now() + 3_000_000);
        const response = await app.request(url, init);
        const next: VoiceListenerDirective = await response.clone().json();
        offered = next.formCapture?.check;
        return response;
      }
      if (pathname === "/voice/listener/form-coverage") coveragePosts++;
      const response = await app.request(url, init);
      if (pathname === "/voice/listener/form-activity") {
        const report: VoiceFormActivity = JSON.parse(String(init.body));
        reports.push(report);
        if (report.phase === reportToLose) {
          acceptedAtLoss = (await response.json()).accepted === true;
          publishedAtLoss = f.events.at(-1);
          pendingAtLoss = await Promise.race([checking, Promise.resolve("pending")]) === "pending";
          throw new Error("lost Sherpa " + reportToLose + " acknowledgement after daemon acceptance");
        }
      }
      return response;
    });
    await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
      f.move(32_000); return f.now();
    }), async () => {
      if (reportToLose === "words") {
        await until(() => pendingAtLoss, "the daemon publishes the private words before final recognition settles");
      }
      return { text: "Steve ordinary final", tokens: [], timestamps: [], durations: [] };
    }, reportToLose === "words" ? async () => ({ text: draft, tokens: [], timestamps: [], durations: [] }) : undefined);

    assert.ok(offered && checking);
    assert.equal(acceptedAtLoss, true, "the daemon accepts the report before its acknowledgement is lost");
    assert.equal(publishedAtLoss?.phase, reportToLose);
    if (reportToLose === "words") assert.equal(publishedAtLoss?.text, draft);
    assert.equal(pendingAtLoss, true);
    assert.ok(f.now() < offered.deadlineUs, "playback ends before the reserved deadline, with no timeout advanced");
    assert.equal(coveragePosts, 0);
    const phases = reportToLose === "start" ? ["start", "invalidated"] : ["start", "words", "invalidated"];
    assert.deepEqual(f.events.map(event => event.phase), phases,
      "the accepted capture receives exactly one compensating invalidation");
    assert.equal(new Set(f.events.map(event => event.id)).size, 1);
    assert.ok(f.events[0]!.onsetUs! < offered.deadlineUs);
    assert.deepEqual(reports.map(report => report.phase), phases);
    const { stream, onsetUs, atUs, sequence } = reports.at(-2)!;
    assert.deepEqual(reports.at(-1), { stream, onsetUs, atUs, phase: "invalidated", sequence: sequence + 1 });
    assert.deepEqual(await Promise.race([checking, Promise.resolve("pending")]), { kind: "unavailable" });
    assert.deepEqual(queued("Steve"), ["ordinary final"]);
  });
}

test("Sherpa cannot confirm a quiet deadline at EOF one window short of the required lookback", { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false });
  const frameMs = 32;
  const frameUs = frameMs * 1000;
  const firstBatchWindows = 64;
  const windowsToDeadline = 4;
  const lookbackWindows = 16;
  const pcm = new Float32Array(WINDOW * (firstBatchWindows + windowsToDeadline + lookbackWindows - 1));
  let polls = 0;
  let checking: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
  let offered: VoiceFormCheck | undefined;
  let settled = false;
  const reports: VoiceFormCoverage[] = [];
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/voice/listener/directive" && ++polls === 2) {
      checking = voiceStateStore.beginFormDeadlineCheck(f.now() + windowsToDeadline * frameUs);
      void checking.then(() => { settled = true; });
      const response = await app.request(url, init);
      const next: VoiceListenerDirective = await response.clone().json();
      offered = next.formCapture?.check;
      return response;
    }
    if (pathname === "/voice/listener/form-coverage") reports.push(JSON.parse(String(init.body)));
    return app.request(url, init);
  });

  const advance = (ms: number) => { f.move(ms * 1000); t.mock.timers.tick(ms); };
  await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
    advance(frameMs);
    return f.now();
  }), async () => assert.fail("quiet PCM should not reach recognition"));

  assert.ok(offered && checking);
  assert.equal(f.now(), offered.deadlineUs + (lookbackWindows - 1) * frameUs);
  assert.equal(reports.length, 0, "EOF cannot send coverage with a window of lookback unread");
  assert.equal(settled, false, "EOF leaves the offered check pending");
  assert.deepEqual(f.events, []);

  const timeoutUs = offered.deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000;
  advance((timeoutUs - f.now()) / 1000 - 1);
  await Promise.resolve();
  assert.equal(settled, false, "the check stays pending one millisecond before its acknowledgement timeout");
  advance(1);
  assert.deepEqual(await checking, { kind: "unavailable" });
});

test("Sherpa confirms a later deadline on the same stream after a refused activity report", { timeout: 8000 }, async t => {
  const f = fixture(t);
  t.after(async () => config({ backend: "fluidaudio" }));
  await config({ backend: "sherpa-onnx", showTranscript: false, endOfSpeechMs: 2000, cancelWindow: { enabled: false } });
  const pcm = new Float32Array(WINDOW * 330);
  pcm.fill(0.25, 0, WINDOW * 16);
  pcm.fill(0.25, WINDOW * 135, WINDOW * 320);
  const checks: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck>[] = [];
  const coverageReports: VoiceFormCoverage[] = [];
  const starts: { stream: string; onsetUs: number }[] = [];
  const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/form-activity")) {
      const sample: VoiceFormActivity = JSON.parse(String(init.body));
      if (sample.phase === "start") {
        starts.push(sample);
        if (starts.length === 1) {
          // Close the affected window only after the later utterance has started.
          checks.push(voiceStateStore.beginFormDeadlineCheck(f.now() + 4_600_000));
          return Response.json({ accepted: false });
        }
        const response = await app.request(url, init);
        assert.deepEqual(await response.clone().json(), { accepted: true });
        assert.equal(f.events.some(event => event.onsetUs === starts[0]?.onsetUs && event.phase === "final"), true);
        return response;
      }
    }
    if (path.endsWith("/form-coverage")) {
      coverageReports.push(JSON.parse(String(init.body)));
      const response = await app.request(url, init);
      assert.deepEqual(await response.clone().json(), { accepted: true });
      if (coverageReports.length === 1) {
        assert.equal(f.events.some(event => event.phase === "start" && event.onsetUs === starts[1]?.onsetUs), true);
        checks.push(voiceStateStore.beginFormDeadlineCheck(f.now() + 100_000));
      }
      return response;
    }
    return app.request(url, init);
  });
  await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
    f.move(32_000); return f.now();
  }), async () => ({ text: "Steve ordinary final", tokens: [], timestamps: [], durations: [] }));
  assert.equal(starts.length, 2);
  assert.equal(starts[0]?.stream, starts[1]?.stream);
  assert.equal(coverageReports.length, 2);
  const [affected, recovered] = coverageReports;
  assert.equal(affected?.coverage, null);
  assert.ok(recovered?.coverage && affected && recovered.coverage.fromUs > affected.openedUs);
  const laterStart = f.events.find(event => event.phase === "start");
  assert.ok(laterStart && laterStart.onsetUs === starts[1]?.onsetUs);
  assert.deepEqual(await Promise.all(checks), [
    { kind: "unavailable" }, { kind: "confirmed", captureIds: [laterStart.id] },
  ]);
  assert.deepEqual(queued("Steve"), ["ordinary final", "ordinary final"]);
});

for (const outcome of ["final", "discarded", "cleanup lost"] as const) {
  const discarded = outcome !== "final";
  const loseCleanup = outcome === "cleanup lost";
  test(loseCleanup ? "Sherpa withholds coverage when queue overflow cleanup is lost until a later check retries it"
    : discarded ? "Sherpa invalidates a discarded capture after the full report queue drains"
    : "Sherpa marks deadlines unavailable when its full report queue drops activity or coverage, then recovers on the same stream", { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false, cancelWindow: { enabled: false } });
    const releaseReport = deferred();
    const affectedOnset = f.now() + 10_000;
    const otherOnset = affectedOnset + 10_000;
    const sent: VoiceFormActivity[] = [];
    const accepted: VoiceFormActivity[] = [];
    const checked: { report: VoiceFormCoverage; accepted: boolean }[] = [];
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/form-activity")) {
        const report: VoiceFormActivity = JSON.parse(String(init.body));
        sent.push(report);
        if (report.onsetUs === otherOnset && report.sequence === 2) await releaseReport.promise;
        if (loseCleanup && report.onsetUs === affectedOnset && report.phase === "invalidated" &&
            sent.filter(item => item.onsetUs === affectedOnset).length === 2) return Response.json({ accepted: false });
        const response = await app.request(url, init);
        if ((await response.clone().json()).accepted) accepted.push(report);
        return response;
      }
      if (path.endsWith("/form-coverage")) {
        const report: VoiceFormCoverage = JSON.parse(String(init.body));
        const response = await app.request(url, init);
        checked.push({ report, accepted: (await response.clone().json()).accepted });
        return response;
      }
      return app.request(url, init);
    });

    let batch = 0;
    let droppedAtUs: number | undefined;
    let unseenOnset: number | undefined;
    let droppedCoverage: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    let droppedCheck: VoiceFormCheck | undefined;
    let affected: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    let fresh: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    let retrying: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
    await playRecording(client, () => ({
      exhausted: false,
      hostNowUs: f.now,
      async next({ form }) {
        assert.ok(form);
        switch (batch++) {
          case 0:
            // The first check's deadline is the affected onset, so it has no
            // reservation and its dropped coverage POST must still time out.
            droppedCoverage = voiceStateStore.beginFormDeadlineCheck(affectedOnset);
            f.move(10_000);
            form.activity("start", affectedOnset, f.now());
            await until(() => accepted.length === 1, "the daemon acknowledges the capture before the queue fills");
            return { done: false, value: null };
          case 1:
            droppedCheck = form.checks.values().next().value;
            assert.ok(droppedCheck);
            affected = voiceStateStore.beginFormDeadlineCheck(f.now() + 150_000);
            return { done: false, value: null };
          case 2:
            assert.ok(droppedCheck && form.checks.size === 2, "both checks are offered before the queue fills");
            f.move(10_000);
            form.activity("start", otherOnset, f.now());
            await until(() => accepted.length === 2, "the second capture can supply queued updates");
            f.move(1_000);
            form.activity("pause", otherOnset, f.now());
            try {
              await until(() => sent.length === 3, "the next report is in flight with its response held");
              for (let i = 0; i < 63; i++) {
                f.move(1_000);
                form.activity(i % 2 === 0 ? "start" : "pause", otherOnset, f.now());
              }
              form.cover(droppedCheck, { fromUs: droppedCheck.openedUs, throughUs: f.now() });
              f.move(1_000);
              droppedAtUs = f.now();
              form.activity("pause", affectedOnset, droppedAtUs);
              if (discarded) form.activity("invalidated", affectedOnset, f.now());
              f.move(1_000);
              unseenOnset = f.now();
              form.activity("start", unseenOnset, unseenOnset);
              form.activity("invalidated", unseenOnset, f.now());
            } finally {
              releaseReport.resolve();
            }
            await until(() => accepted.filter(report => report.onsetUs === otherOnset).length === 65,
              "all 64 queued reports drain successfully");
            return { done: false, value: discarded ? null : { samples: new Float32Array(WINDOW), formOnset: affectedOnset } };
          case 3: {
            const check = form.checks.values().next().value;
            assert.ok(check && droppedAtUs && check.openedUs < droppedAtUs && droppedAtUs < check.deadlineUs);
            assert.ok(droppedCoverage && droppedCheck);
            assert.notEqual(check.id, droppedCheck.id);
            f.move(check.deadlineUs - f.now());
            // The interval spanning the drop cannot confirm. The invalidation
            // settles the reserved check even though its coverage arrives later.
            form.cover(check, { fromUs: check.openedUs, throughUs: f.now() });
            await until(() => checked.some(({ report }) => report.id === check.id), "the activity gap reports null coverage");
            assert.deepEqual(checked.map(({ report }) => report.id), [check.id], "the acknowledgement dropped locally never reaches transport");

            let settled = false;
            const expired = droppedCoverage.then(outcome => { settled = true; return outcome; });
            const expiryUs = droppedCheck.deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000;
            f.move(expiryUs - f.now() - 1000);
            t.mock.timers.tick(Math.ceil((expiryUs - droppedCheck.openedUs) / 1000) - 1);
            await Promise.resolve();
            assert.equal(settled, false, "the check with the dropped acknowledgement is still pending");
            f.move(1_000);
            t.mock.timers.tick(1);
            assert.deepEqual(await expired, { kind: "unavailable" });
            fresh = voiceStateStore.beginFormDeadlineCheck(f.now() + 150_000);
            return { done: false, value: null };
          }
          case 4:
          case 5: {
            const check = form.checks.values().next().value;
            assert.ok(check);
            f.move(check.deadlineUs - f.now());
            form.cover(check, { fromUs: check.openedUs, throughUs: f.now() });
            if (loseCleanup && !retrying) {
              await until(() => checked.some(receipt => receipt.report.id === check.id), "the retry of the lost invalidation settles");
              retrying = fresh;
              f.move(1000);
              fresh = voiceStateStore.beginFormDeadlineCheck(f.now() + 150_000);
              return { done: false, value: null };
            }
            return { done: true, value: undefined };
          }
          default: return assert.fail("unexpected recording batch");
        }
      },
    }), async () => ({ text: "Steve ordinary final", tokens: [], timestamps: [], durations: [] }));

    assert.ok(affected && fresh && droppedCheck);
    const second = f.events.find(event => event.phase === "start" && event.onsetUs === otherOnset);
    assert.ok(second);
    assert.deepEqual(await fresh, { kind: "confirmed", captureIds: [second.id] },
      "a fresh deadline excludes the capture whose queue overflowed");
    if (loseCleanup) {
      assert.ok(retrying);
      assert.deepEqual(await retrying, { kind: "unavailable" });
    }
    assert.deepEqual(sent.filter(report => report.onsetUs === affectedOnset).map(({ phase, sequence }) => [phase, sequence]),
      loseCleanup ? [["start", 1], ["invalidated", 2], ["invalidated", 2]] : [["start", 1], ["invalidated", 2]],
      "the queue sends an invalidation for the visible capture and retries only when it was lost");
    assert.ok(unseenOnset && sent.every(report => report.onsetUs !== unseenOnset), "a dropped start needs no compensation");
    assert.deepEqual(accepted.filter(report => report.onsetUs === otherOnset).map(report => report.sequence),
      Array.from({ length: 65 }, (_, i) => i + 1));
    assert.deepEqual(checked.map(reception => reception.accepted), loseCleanup ? [true, false, true] : [false, true]);
    assert.ok(checked.every(({ report }) => report.id !== droppedCheck?.id));
    assert.equal(new Set([...accepted.map(report => report.stream), ...checked.map(receipt => receipt.report.stream)]).size, 1);
    assert.equal(checked[0]?.report.coverage, null);
    assert.ok(checked.at(-1)?.report.coverage);
    assert.deepEqual(await affected, { kind: "unavailable" });
    const retired = f.events.filter(event => event.onsetUs === affectedOnset);
    assert.deepEqual(retired.map(event => event.phase), ["start", "invalidated"]);
    assert.equal(retired[0]?.id, retired[1]?.id);
    assert.deepEqual(queued("Steve"), discarded ? [] : ["ordinary final"]);
  });
}

for (const lost of [false, true]) {
  test(lost ? "Sherpa confirms a second overlapping deadline when the first acknowledgement is lost"
    : "Sherpa acknowledges both overlapping deadlines on the same quiet recording", { timeout: 8000 }, async t => {
    if (lost) t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t);
    t.after(async () => config({ backend: "fluidaudio" }));
    await config({ backend: "sherpa-onnx", showTranscript: false });
    const pcm = new Float32Array(WINDOW * 250);
    const checks: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck>[] = [];
    const offers: { check: VoiceFormCheck; stream: string }[] = [];
    const reports: VoiceFormCoverage[] = [];
    const acknowledged: string[] = [];
    let failedAtUs: number | undefined;
    let polls = 0;
    const client = new ListenerClient("http://localhost", join(home, "token"), async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/directive") && ++polls === 2) {
        checks.push(voiceStateStore.beginFormDeadlineCheck(f.now() + 3_000_000),
          voiceStateStore.beginFormDeadlineCheck(f.now() + 4_200_000));
      }
      if (path.endsWith("/form-coverage")) {
        const report: VoiceFormCoverage = JSON.parse(String(init.body));
        reports.push(report);
        if (lost && report.id === offers[0]?.check.id) {
          failedAtUs = f.now();
          throw new Error("lost coverage POST before daemon receipt");
        }
        const response = await app.request(url, init);
        assert.deepEqual(await response.clone().json(), { accepted: true });
        acknowledged.push(report.id);
        return response;
      }
      const response = await app.request(url, init);
      if (path.endsWith("/directive")) {
        const next: VoiceListenerDirective = await response.clone().json();
        if (next.formCapture?.check) {
          assert.equal(reports.length, 0, "both checks must be offered before the first acknowledgement");
          assert.ok(f.now() < next.formCapture.check.deadlineUs);
          offers.push({ check: next.formCapture.check, stream: next.formCapture.stream });
        }
      }
      return response;
    });
    await playRecording(client, signal => recordingSegments(pcm, frameVad(pcm), signal, () => {
      f.move(32_000); return f.now();
    }), async () => assert.fail("quiet PCM should not reach recognition"));
    assert.equal(offers.length, 2);
    const [first, second] = offers;
    assert.ok(first && second);
    assert.equal(first.stream, second.stream);
    assert.notEqual(first.check.id, second.check.id);
    assert.deepEqual(reports.map(({ coverage, stream, ...check }) => {
      assert.ok(coverage && coverage.throughUs >= check.deadlineUs);
      return { stream, check };
    }), offers);
    assert.deepEqual(acknowledged, lost ? [second.check.id] : [first.check.id, second.check.id]);
    assert.deepEqual(await checks[1], { kind: "confirmed", captureIds: [] });
    if (lost) {
      assert.ok(failedAtUs !== undefined && failedAtUs < second.check.deadlineUs,
        "the first POST fails before coverage of the second deadline");
      let settled = false;
      const firstResult = checks[0]!.then(result => { settled = true; return result; });
      const expiryUs = first.check.deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000;
      f.move(expiryUs - f.now() - 1000);
      t.mock.timers.tick(Math.ceil((expiryUs - first.check.openedUs) / 1000) - 1);
      await Promise.resolve();
      assert.equal(settled, false, "the first check stays pending until its own acknowledgement timeout");
      f.move(1000);
      t.mock.timers.tick(1);
      assert.deepEqual(await firstResult, { kind: "unavailable" });
    } else {
      assert.deepEqual(await checks[0], { kind: "confirmed", captureIds: [] });
    }
    assert.deepEqual(f.events, []);
  });
}

describe("Swift form capture through the daemon", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, () => {
  let binary: string;
  before(() => {
    const dir = tempDir("swift-form-listener-");
    binary = join(dir, "listener");
    execFileSync("swiftc", ["-parse-as-library", "-module-cache-path", join(dir, "modules"),
      "native/voice-listener/Sources/VoiceListener/Listener.swift", "native/voice-listener/Sources/VoiceListener/Playback.swift",
      "native/voice-listener/Tests/Fixtures/LifecycleDevices.swift", "-o", binary]);
  });

  for (const scenario of ["preview", "held preview", "refused onset", "lost onset acknowledgement", "stalled preview", "failed final"] as const) {
    const held = scenario === "held preview";
    const lost = scenario === "lost onset acknowledgement";
    const failed = lost || scenario === "refused onset";
    const stalled = scenario === "stalled preview";
    const failedFinal = scenario === "failed final";
    const previewName = stalled ? "Swift publishes later private corrections while an earlier capture's preview is still pending"
      : held ? "Swift reports private held corrections before key-up and the authorized final after release"
        : "Swift's completed preview decodes replace words under one hidden capture";
    const name = failedFinal ? "Swift invalidates a capture after final recognition fails and delivers the next utterance"
      : failed ? "Swift recovers private activity on the next utterance after a " + scenario : previewName;
    test(name, { timeout: 10_000 }, async t => {
      voiceStateStore.reset();
      await config({ backend: "fluidaudio", inputDevice: "form-review", showTranscript: false,
        cancelWindow: { enabled: false }, listeningMode: held ? "push-to-talk" : "always-on" });
      if (held) {
        applyFeatureFlagIntent({ kind: "flag", id: "voice-local-holds", enabled: false });
        assert.equal((await shell(voiceHostTimeUs())).status, 200);
      }
      t.after(async () => config({ inputDevice: "built-in" }));
      const events: FormCaptureUpdate[] = [];
      t.after(voiceStateStore.subscribeFormCapture(event => { events.push(event); }));
      let failedStarts = 0;
      let affectedStream: string | undefined;
      let polling = false;
      let utterances = 0;
      let interruptedCheck: { deadlineUs: number; outcome: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> } | undefined;
      const coverageReports: { report: VoiceFormCoverage; receivedAt: number }[] = [];
      const server = serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/directive")) polling = true;
          if (path.endsWith("/utterances")) utterances++;
          if (failed && path.endsWith("/form-activity") && failedStarts === 0) {
            const sample: VoiceFormActivity = await request.clone().json();
            if (sample.phase === "start") {
              affectedStream = sample.stream;
              failedStarts++;
              if (lost) {
                const accepted = await app.fetch(request);
                assert.deepEqual(await accepted.json(), { accepted: true });
                const deadlineUs = voiceHostTimeUs() + 5_000_000;
                interruptedCheck = { deadlineUs, outcome: voiceStateStore.beginFormDeadlineCheck(deadlineUs) };
                // The daemon accepted the onset. Swift receives no acknowledgement body.
                return new Response(null, { status: accepted.status });
              }
              return Response.json({ accepted: false });
            }
          }
          if (path.endsWith("/form-coverage")) {
            coverageReports.push({ report: await request.clone().json(), receivedAt: voiceHostTimeUs() });
          }
          return app.fetch(request);
        },
      });
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const model = tempDir("swift-form-controls-");
      const stalledFinished = join(model, "stalled-preview-finished");
      if (stalled) writeFileSync(join(model, "stall-form-review"), "");
      if (failedFinal) writeFileSync(join(model, "fail-form-review-final"), "");
      const child = spawn(binary, [], { env: {
        ...process.env, MISSION_VOICE_DAEMON_URL: "http://127.0.0.1:" + address.port,
        MISSION_VOICE_TOKEN_FILE: join(home, "token"), MISSION_VOICE_MODEL_DIR: model, MISSION_VOICE_HOLD_PIPE: "0",
        MISSION_VOICE_DAEMON_CERT: undefined, MISSION_VOICE_LISTENER_INSTANCE: undefined, VOICE_FIXTURE_PERMISSION: "granted",
      }, stdio: "ignore" });
      const closed = once(child, "close");
      t.after(async () => {
        child.kill();
        await closed;
        if ("closeAllConnections" in server) server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      });
      if (held) {
        await until(() => polling, "the Swift listener polls while the hold is idle");
        const press = voiceHostTimeUs();
        assert.equal((await shell(press, press)).status, 200);
      }
      if (lost) {
        await until(() => events.some(event => event.phase === "invalidated"), "Swift compensates for the lost acknowledgement");
        assert.ok(interruptedCheck);
        assert.deepEqual(await interruptedCheck.outcome, { kind: "unavailable" });
        assert.ok(voiceHostTimeUs() < interruptedCheck.deadlineUs, "invalidation settles the reserved deadline before timeout");
        assert.deepEqual(coverageReports, []);
        assert.deepEqual(events.map(event => event.phase), ["start", "invalidated"]);
        assert.equal(events[0]?.id, events[1]?.id);
      } else if (failed) {
        await until(() => failedStarts === 1, "Swift sends its physical onset to the refused route");
        const deadlineUs = voiceHostTimeUs() + 150_000;
        assert.deepEqual(await voiceStateStore.beginFormDeadlineCheck(deadlineUs), { kind: "unavailable" });
        const firstCoverage = coverageReports[0];
        assert.equal(firstCoverage?.report.deadlineUs, deadlineUs);
        assert.equal(firstCoverage?.report.coverage, null);
        assert.ok(firstCoverage && firstCoverage.receivedAt >= deadlineUs);
      } else if (stalled) {
        await until(() => existsSync(join(model, "stalled-preview-started")), "the first private preview is decoding");
        assert.deepEqual(events.map(event => event.phase), ["start"]);
      } else if (failedFinal) {
        await until(() => events.some(event => event.phase === "start"), "the daemon accepts the start before final recognition fails");
      } else {
        const words = () => events.filter(event => event.phase === "words");
        await until(() => words().length === 1, "Swift's first private preview reaches the subscriber");
        writeFileSync(join(model, "correct-form-review"), "");
        await until(() => words().length === 2, "Swift's corrected private preview reaches the subscriber");
        assert.deepEqual(words().map(event => [event.text, event.replacement]), [
          ["Steve first draft", false], ["Steve corrected draft", true],
        ]);
        assert.equal(new Set(words().map(event => event.id)).size, 1);
        assert.deepEqual(words().map(event => event.atUs % 1000), [137, 137], "private words use the exact host-microsecond frame end");
      }
      assert.equal(voiceStateStore.state().transcript, undefined);
      if (held) {
        writeFileSync(join(model, "pause-form-review"), "");
        await until(() => events.at(-1)?.phase === "pause", "Swift reports the hold's classified pause before key-up");
        assert.deepEqual(events.map(event => event.phase), ["start", "words", "words", "pause"]);
        assert.ok(events.every(event => event.held && !event.releaseVerified));
        assert.equal(utterances, 0);
        assert.deepEqual(queued("Steve"), []);
        const release = voiceHostTimeUs();
        assert.equal((await shell(release, undefined, release)).status, 200);
      } else {
        writeFileSync(join(model, "finish-form-review"), "");
      }
      if (failedFinal) {
        await until(() => events.at(-1)?.phase === "invalidated", "the failed final emits a private invalidation");
        assert.equal(utterances, 0);
        assert.deepEqual(queued("Steve"), []);
      } else {
        await until(() => queued("Steve").length === 1, "Swift's ordinary final reaches its recipient");
        assert.deepEqual(queued("Steve"), ["ordinary final"]);
        assert.equal(events.at(-1)?.phase, lost ? "invalidated" : "final");
      }
      if (!failed && !stalled && !failedFinal) {
        assert.equal(new Set(events.map(event => event.id)).size, 1);
        if (held) {
          assert.equal(utterances, 1);
          assert.equal(events.at(-1)?.releaseVerified, true);
          assert.deepEqual(events.map(event => event.phase), ["start", "words", "words", "pause", "final"]);
        }
        return;
      }
      const first = events[0];
      assert.equal(first?.capability, failed && !lost ? "final-only" : "activity");
      const previousEvents = events.length;
      writeFileSync(join(model, "resume-form-review"), "");
      const words = () => events.slice(previousEvents).filter(event => event.phase === "words");
      await until(() => words().length === 1, "Swift sends preview words for the next utterance on the same subscription");
      writeFileSync(join(model, "correct-form-review"), "");
      await until(() => words().length === 2, "the next utterance reports its correction");
      if (stalled) {
        assert.equal(existsSync(stalledFinished), false, "both later corrections arrive during the earlier decode");
        writeFileSync(join(model, "release-stalled-preview"), "");
        await until(() => existsSync(stalledFinished), "the old decode returns while the next capture is still active");
      }
      writeFileSync(join(model, "pause-form-review"), "");
      await until(() => events.some(event => event.phase === "pause"), "the next utterance reports its classified pause");
      const resumed = events.slice(previousEvents);
      assert.deepEqual(resumed.map(event => [event.phase, event.text, event.replacement]), [
        ["start", undefined, false], ["words", "Steve first draft", false],
        ["words", "Steve corrected draft", true], ["pause", "Steve corrected draft", false],
      ]);
      assert.notEqual(resumed[0]?.id, first?.id);
      assert.equal(new Set(resumed.map(event => event.id)).size, 1);
      if (failed) {
        const recovered = await voiceStateStore.beginFormDeadlineCheck(voiceHostTimeUs() + 150_000);
        assert.deepEqual(recovered, { kind: "confirmed", captureIds: [resumed[0]?.id] });
        assert.equal(coverageReports.at(-1)?.report.stream, affectedStream);
      }
      assert.equal(voiceStateStore.state().transcript, undefined);
      writeFileSync(join(model, "finish-form-review-second"), "");
      await until(() => queued("Steve").length === (failedFinal ? 1 : 2), "the recovered utterance reaches ordinary delivery");
      assert.equal(events.at(-1)?.phase, "final");
      assert.equal(events.at(-1)?.id, resumed[0]?.id);
      if (failedFinal) {
        const abandoned = events.filter(event => event.id === first?.id).map(event => event.phase);
        assert.equal(abandoned[0], "start");
        assert.equal(abandoned.filter(phase => phase === "invalidated").length, 1);
        assert.equal(abandoned.includes("final"), false);
        assert.equal(utterances, 1);
        assert.deepEqual(queued("Steve"), ["ordinary final"]);
      }
    });
  }
});
