import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { deferred } from "./helpers/deferred.ts";
import { applyFeatureFlagIntent, home, token } from "./helpers/voice-http.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "../src/server/voice/speech.ts";
import { canonicalVoiceState, VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, type VoicePlaybackWaitResponse, type VoiceState } from "../src/shared/voice.ts";
import { sameSpeechPart, VOICE_INSTANCE_HEADER, type SpeakerOverlayState } from "../src/shared/voice-speech.ts";
import { SPEAKER_VOICE_IDS, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";

// The listener protocol for multi-part jobs (`voice-answer-length`, Phase 3), over the real routes:
// `audioParts` in the hello, `part` and `last` on the audio directive, `?part=` on the audio fetch
// and `part-ended` between parts. A listener that never advertises parts gets single parts only.

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const ANSWER = "Finch fixed the flaky test. The cause was a race in the scan. CI is green.";
const APPLE_VOICE = { id: "fixture-voice", name: "Fixture", language: "en-US", quality: "enhanced" } as const;

function rig(t: TestContext, audioParts: boolean | undefined, secondPart?: Promise<void>, now = () => performance.now(), recording?: Buffer) {
  const synthesized: string[] = [];
  const speeds: Array<number | undefined> = [];
  const store = new VoiceStateStore({
    now, enabled: featureEnabled, config: getVoiceConfig, announcementClaims,
    speechDirectory: join(home, "speech-parts-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async (text, _voice, options) => {
        synthesized.push(text);
        speeds.push(options?.speed);
        if (secondPart && synthesized.length === 2) await secondPart;
        return recording
          ? { durationMs: recording.readUInt32LE(40) / recording.readUInt32LE(28) * 1_000, wav: Uint8Array.from(recording) }
          : { durationMs: 40, wav: new Uint8Array([82, 73, 70, 70, synthesized.length]) };
      } },
    },
  });
  const server = new Hono();
  registerVoiceRoutes(server, store);
  t.after(() => store.reset());
  const supervisor = fixtureVoiceSupervisor("dev");
  const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": token,
    "x-voice-listener-id": randomUUID(), [VOICE_INSTANCE_HEADER]: supervisor.instance };
  const request = (path: string, body?: unknown) => server.request(path, { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body) });
  const player = {
    async start() {
      assert.equal((await server.request("/voice/listener/supervised", { method: "POST", headers: { "content-type": "application/json",
        "x-harness-token": token, [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("started") },
        body: JSON.stringify({ instance: supervisor.instance, state: "started" }) })).status, 200);
      assert.equal((await request("/voice/listener/hello", { version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio", devices: [],
        modelLoaded: true, microphone: "granted", speech: { audio: true, systemVoices: [APPLE_VOICE], ...(audioParts !== undefined && { audioParts }) } })).status, 200);
    },
    async poll() { return (await request("/voice/listener/directive")).json(); },
    audition: () => request("/api/voice/speech/audition", {}),
    audio: (id: string, part?: string, timings = false) =>
      request(`/voice/speech/jobs/${id}/audio${part === undefined ? "" : `?part=${part}${timings ? "&timings=1" : ""}`}`),
    event: (id: string, body: unknown) => request(`/voice/speech/jobs/${id}/events`, body),
  };
  return { store, synthesized, speeds, player, server };
}

function answer(outcomes: AnnouncementOutcome[]): AnnouncementJob {
  return { eventKey: `final:session:sdk:parts:${randomUUID()}`, priority: "interactive", voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! },
    speaker: "session:sdk:parts", kind: "reply", valid: () => true, render: () => ANSWER, budget: () => "detailed",
    settled: outcome => { outcomes.push(outcome); } };
}

function enable(t: TestContext) {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: false }));
  setVoiceConfig({ muted: false, speech: { voice: null, playback: true, speedIncrease: 25 } });
}

test("a long answer keeps one speed and one paused capture across its parts", async t => {
  enable(t);
  const { store, synthesized, speeds, player } = rig(t, true);
  await player.start();
  assert.equal(store.speechParts(), true);
  const outcomes: AnnouncementOutcome[] = [];
  const job = store.speech.open("announcement", "", null, answer(outcomes));
  assert.ok(job);
  await flush();
  for (const [part, last] of [[1, false], [2, false], [3, true]] as const) {
    const directive = await player.poll();
    assert.equal(directive.capture, false, `capture stays paused for part ${part}`);
    assert.deepEqual(directive.speak, { id: job.id, kind: "audio", durationMs: 40, part, last });
    assert.equal((await player.audio(job.id, String(part + 1))).status, 404, "a part not yet handed off is not served");
    const audio = await player.audio(job.id, String(part));
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get("content-type"), "audio/wav");
    assert.equal((await player.event(job.id, { type: "started", part })).status, 200);
    if (part === 1) setVoiceConfig({ speech: { speedIncrease: 100 } });
    if (last) assert.equal((await player.event(job.id, { type: "ended", outcome: "finished", part })).status, 200);
    else {
      assert.equal((await player.event(job.id, { type: "part-ended", part: part + 1 })).status, 409, "only the current part can end");
      assert.equal((await player.event(job.id, { type: "part-ended", part })).status, 200);
    }
    await flush();
  }
  assert.deepEqual(outcomes, ["finished"]);
  assert.deepEqual(synthesized, ["Finch fixed the flaky test.", "The cause was a race in the scan.", "CI is green."]);
  assert.deepEqual(speeds, [1.25, 1.25, 1.25]);
  assert.equal(store.speech.live, null);
  assert.equal((await player.poll()).speak, null);

  assert.ok(store.speech.open("audition", "Next line.", null));
  await flush();
  assert.equal(speeds.at(-1), 2, "the next job uses the new speed");
});

test("consecutive replies at faster speed finish every part and advance cleanly to the queued reply", async t => {
  enable(t);
  setVoiceConfig({ speech: { speedIncrease: 100 } });
  const { store, synthesized, speeds, player } = rig(t, true);
  await player.start();
  const firstOutcomes: AnnouncementOutcome[] = [];
  const secondOutcomes: AnnouncementOutcome[] = [];
  const first = store.speech.open("announcement", "", null, answer(firstOutcomes));
  const second = store.speech.open("announcement", "", null, {
    ...answer(secondOutcomes),
    render: () => "Wren: The pull request is ready.",
    budget: () => null,
  });
  assert.ok(first && second);
  await flush();
  for (const [part, last] of [[1, false], [2, false], [3, true]] as const) {
    const directive = await player.poll();
    assert.deepEqual(directive.speak, { id: first.id, kind: "audio", durationMs: 40, part, last });
    assert.equal((await player.audio(first.id, String(part))).status, 200);
    assert.equal((await player.event(first.id, { type: "started", part })).status, 200);
    assert.equal((await player.event(first.id, last ? { type: "ended", outcome: "finished", part } : { type: "part-ended", part })).status, 200);
    await flush();
  }
  assert.deepEqual(firstOutcomes, ["finished"]);
  const nextDirective = await player.poll();
  assert.deepEqual(nextDirective.speak, { id: second.id, kind: "audio", durationMs: 40 });
  assert.equal((await player.audio(second.id)).status, 200);
  assert.equal((await player.event(second.id, { type: "started" })).status, 200);
  assert.equal((await player.event(second.id, { type: "ended", outcome: "finished" })).status, 200);
  assert.deepEqual(secondOutcomes, ["finished"]);
  assert.deepEqual(synthesized, [
    "Finch fixed the flaky test.",
    "The cause was a race in the scan.",
    "CI is green.",
    "Wren: The pull request is ready.",
  ]);
  assert.deepEqual(speeds, [2, 2, 2, 2]);
  assert.equal(store.speech.live, null);
  assert.equal((await player.poll()).speak, null);
});

test("a stale legacy completion keeps the final part playing under the same speaker hold", async t => {
  enable(t);
  const { store, player } = rig(t, true);
  await player.start();
  const outcomes: AnnouncementOutcome[] = [];
  const job = store.speech.open("announcement", "", null, {
    ...answer(outcomes), render: () => "Finch fixed the flaky test. CI is green.",
  });
  assert.ok(job);
  await flush();
  assert.equal((await player.audio(job.id, "1")).status, 200);
  assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
  assert.equal((await player.event(job.id, { type: "part-ended", part: 1 })).status, 200);
  await flush();
  assert.equal((await player.audio(job.id, "2")).status, 200);
  assert.equal((await player.event(job.id, { type: "started", part: 2 })).status, 200);

  const finish = (part: number) => player.event(job.id, { type: "ended", outcome: "finished", part });
  assert.equal((await finish(1)).status, 409);
  assert.equal(store.speech.held, true);
  assert.equal(store.speech.live?.state, "speaking");
  assert.deepEqual((await player.poll()).speak, { id: job.id, kind: "audio", durationMs: 40, part: 2, last: true });
  assert.deepEqual(outcomes, []);
  assert.equal((await finish(2)).status, 200);
  assert.equal(store.speech.held, false);
  assert.deepEqual(outcomes, ["finished"]);
});

test("a neural audition with saved 0% explicitly passes 1x to synthesis", async t => {
  enable(t);
  setVoiceConfig({ speech: { speedIncrease: 0 } });
  const { speeds, player } = rig(t, true);
  await player.start();
  const response = await player.audition();
  assert.equal(response.status, 200);
  const { id } = await response.json();
  await flush();
  assert.deepEqual(speeds, [1]);
  assert.deepEqual((await player.poll()).speak, { id, kind: "audio", durationMs: 40 });
  assert.equal((await player.audio(id)).status, 200);
  await player.event(id, { type: "ended", outcome: "finished" });
});

test("an Apple audition at saved 99% sends its usual system directive without neural synthesis", async t => {
  enable(t);
  setVoiceConfig({ speech: { voice: { engine: "system", id: APPLE_VOICE.id }, speedIncrease: 99 } });
  const { synthesized, player } = rig(t, true);
  await player.start();
  const response = await player.audition();
  assert.equal(response.status, 200);
  const { id } = await response.json();
  assert.deepEqual((await player.poll()).speak, { id, kind: "system", voiceId: APPLE_VOICE.id, text: "Steve or Stephen?" });
  assert.deepEqual(synthesized, []);
  assert.equal((await player.audio(id)).status, 404);
  await player.event(id, { type: "ended", outcome: "finished" });
});

test("a malformed part is refused, and part-ended without a part is a bad request", async t => {
  enable(t);
  const { store, player } = rig(t, true);
  await player.start();
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  assert.equal((await player.audio(job.id, "0")).status, 404);
  assert.equal((await player.audio(job.id, "one")).status, 404);
  assert.equal((await player.event(job.id, { type: "part-ended" })).status, 400);
});

test("a listener without audioParts, old or explicit, receives single parts with no part fields", async t => {
  for (const audioParts of [undefined, false]) {
    enable(t);
    const { store, synthesized, player } = rig(t, audioParts);
    await player.start();
    assert.equal(store.speechParts(), false);
    // A producer renders the brief takeaway for such a listener; the manager never splits it.
    const job = store.speech.open("announcement", "", null, { ...answer([]), render: () => "CI passed. The branch is green." })!;
    await flush();
    const directive = await player.poll();
    assert.deepEqual(directive.speak, { id: job.id, kind: "audio", durationMs: 40 }, String(audioParts));
    assert.equal((await player.audio(job.id)).status, 200);
    assert.deepEqual(synthesized, ["CI passed. The branch is green."]);
    await player.event(job.id, { type: "ended", outcome: "finished" });
  }
});

test("speaker overlay publishes a clear while synthesis is pending, waits for each listener start and clears on interruption", async t => {
  enable(t);
  const second = deferred();
  let time = 1000;
  const { store, player, synthesized } = rig(t, true, second.promise, () => time);
  const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled });
  t.after(() => {
    flag(false);
    setVoiceConfig({ spokenReplies: { liveCaptions: false, speakerOverlay: true } });
  });
  store.useRoster(() => [{ key: "task:parts", taskId: "parts", sessionId: "sdk:parts", kind: "session",
    name: "Nova", role: "Private title", state: "running", colorId: null, agent: "claude" }]);
  await player.start();
  const overlay = () => store.state().speech.overlay;
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  flag(true);
  assert.deepEqual(overlay(), { playbackRevision: 0, captions: false, current: null }, "ready is silent");
  const settingsRevision = () => store.state().speech.overlaySettingsRevision!;
  const callSignOnly = settingsRevision();
  await player.audio(job.id, "1");
  assert.equal(overlay()?.current, null, "fetch is not playback");
  time += 100;
  const firstStart = time;
  assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
  time += 20;
  assert.deepEqual(overlay(), { playbackRevision: 1, captions: false, current: { name: "Nova", jobId: job.id, part: 1 } });
  assert.equal(settingsRevision(), callSignOnly, "playback does not advance display preferences");
  assert.doesNotMatch(JSON.stringify(store.state().speech), /flaky test/);
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  assert.equal(settingsRevision(), callSignOnly + 1, "caption changes advance independently of playback");
  const first = overlay()?.current?.caption;
  assert.equal(first?.text, "Finch fixed the flaky test.");
  assert.equal(first.durationMs, 40);
  assert.equal(first.startedAt, firstStart);
  assert.equal(first.elapsedMs, 20, "a dashboard joining mid-part receives elapsed playback");
  const before = canonicalVoiceState(store.state());
  time += 20;
  assert.deepEqual(overlay()?.current?.caption, { ...first, elapsedMs: 40 });
  assert.equal(canonicalVoiceState(store.state()), before, "elapsed time alone cannot wake every dashboard");
  assert.equal(synthesized[1], "The cause was a race in the scan.", "the second synthesis has started");
  const updates: Array<SpeakerOverlayState | undefined> = [];
  t.after(store.onChange(state => updates.push(state.speech.overlay)));
  assert.equal((await player.event(job.id, { type: "part-ended", part: 1 })).status, 200);
  assert.deepEqual(updates.at(-1), { playbackRevision: 2, captions: true, current: null, stoppedAt: time,
    stoppedPart: { jobId: job.id, part: 1, completed: true } },
    "publish completion without words before the next synthesis resolves");
  assert.equal(job.part, 1);
  second.resolve();
  await flush();
  assert.equal(job.part, 2);
  assert.equal((await player.audio(job.id, "2")).status, 200);
  assert.ok(updates.every(update => update?.current === null), "no speaker or words during preparation or fetch");
  assert.equal(overlay()?.current, null);
  time += 250;
  assert.equal((await player.event(job.id, { type: "started", part: 2 })).status, 200);
  assert.deepEqual(updates.at(-1)?.current?.caption, {
    jobId: job.id, part: 2, text: "The cause was a race in the scan.", startedAt: time, elapsedMs: 0, durationMs: 40,
  }, "the second caption starts at its own listener event, after the synthesis gap");
  assert.equal(updates.at(-1)?.stoppedPart, undefined);
  assert.equal(updates.at(-1)?.stoppedAt, undefined);
  flag(false);
  assert.equal(overlay(), undefined);
  flag(true);
  const enabledRevision = settingsRevision();
  setVoiceConfig({ spokenReplies: { speakerOverlay: false } });
  assert.equal(overlay(), undefined);
  assert.equal(settingsRevision(), enabledRevision + 1, "the opt-out is ordered even without an overlay payload");
  setVoiceConfig({ spokenReplies: { speakerOverlay: true } });
  assert.equal(overlay()?.current?.name, "Nova");
  assert.equal(settingsRevision(), enabledRevision + 2, "a later opt-in supersedes the progress read");
  time += 15;
  const stoppedAt = time;
  store.speech.interruptForPress();
  const interrupted = { playbackRevision: 4, captions: true, current: null, stoppedAt,
    stoppedPart: { jobId: job.id, part: 2, completed: false } };
  assert.deepEqual(overlay(), interrupted, "interruption identifies the part without completing its caption");
  time += 700;
  await player.event(job.id, { type: "ended", outcome: "stopped" });
  assert.deepEqual(overlay(), interrupted, "late acknowledgement keeps the part and press time");
});

test("speaker overlay accepts only the holder's current audio timings and keeps the original spoken text", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  t.after(() => {
    setVoiceConfig({ spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player } = rig(t, true, undefined, () => 1000);
  await player.start();
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  const caption = () => store.state().speech.overlay?.current?.caption;
  const audio = await player.audio(job.id, "1", true);
  assert.equal(audio.headers.get("X-Mission-Caption-Timing"), "1");
  await player.event(job.id, { type: "started", part: 1 });
  assert.deepEqual(caption()?.wordStartsMs, [], "awaiting alignment with the playing WAV");
  const words = [{ text: "finch,", startMs: 0 }, { text: "FIXED", startMs: 18 }, { text: "invented", startMs: 22 }];
  const report = { type: "timings", part: 1, words, includeReference: true };
  assert.equal(store.speech.playbackTimings(job.id, "other", 1, words), false);
  assert.equal((await player.event(job.id, { ...report, part: 2 })).status, 409);
  assert.deepEqual(await (await player.event(job.id, { ...report, words: [], includeReference: false })).json(),
    { ok: true, matchedWords: 0, complete: false });
  // Lose the first response after the daemon commits the prefix. The
  // listener needs the original acknowledgement to begin recovery.
  await player.event(job.id, report);
  assert.deepEqual(caption()?.wordStartsMs, [0, 18], "stop at the first recognition mismatch");
  assert.deepEqual(await (await player.event(job.id, report)).json(), {
    ok: true, matchedWords: 2, complete: false, reference: ["finch", "fixed", "the", "flaky", "test"],
  });
  setVoiceConfig({ spokenReplies: { liveCaptions: false } });
  assert.deepEqual(await (await player.event(job.id, report)).json(), { ok: true, matchedWords: 2, complete: false });
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  assert.equal((await player.event(job.id, { ...report, words: words.slice(0, 2) })).status, 409);
  const extended = { ...report, words: [...words.slice(0, 2), { text: "the", startMs: 27 }] };
  const changed = { ...report, words: [{ text: "Finch", startMs: 1 }, ...extended.words.slice(1)] };
  assert.equal((await player.event(job.id, changed)).status, 409);
  assert.deepEqual(caption()?.wordStartsMs, [0, 18]);
  assert.equal((await player.event(job.id, extended)).status, 200);
  assert.equal((await player.event(job.id, report)).status, 409);
  assert.deepEqual(caption()?.wordStartsMs, [0, 18, 27]);
  assert.equal(caption()?.text, "Finch fixed the flaky test.");
  await player.event(job.id, { type: "part-ended", part: 1 });
  await flush();
  await player.audio(job.id, "2", true);
  assert.equal((await player.event(job.id, report)).status, 409);
  await player.event(job.id, { type: "started", part: 2 });
  assert.deepEqual(caption()?.wordStartsMs, [], "part two has its own audio");
});

test("speaker overlay matches four spoken words across a standalone dash and preserves the synthesis input", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  t.after(() => {
    setVoiceConfig({ spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player } = rig(t, true, undefined, () => 1000);
  await player.start();
  const text = "Build passed \u2014 deploy next.";
  const job = store.speech.open("announcement", "", null, { ...answer([]), render: () => text })!;
  await flush();
  await player.audio(job.id, "1", true);
  await player.event(job.id, { type: "started", part: 1 });
  const words = ["Build", "passed", "deploy", "next"].map((text, i) => ({ text, startMs: i * 10 }));
  const response = await player.event(job.id, { type: "timings", part: 1, words });
  assert.deepEqual(await response.json(), { ok: true, matchedWords: 4, complete: true });
  const caption = store.state().speech.overlay!.current!.caption!;
  assert.equal(caption.text, text);
  assert.deepEqual(caption.wordStartsMs, [0, 10, 20, 30]);
});

for (const { timing, stopMs, spokenWords } of [
  { timing: "partial while playing", stopMs: null, spokenWords: null },
  { timing: "no recognition before a pause stop", stopMs: 900, spokenWords: 1 },
  { timing: "partial before fallback stop", stopMs: 1110, spokenWords: 2 },
  { timing: "partial after fallback stop", stopMs: 1110, spokenWords: 2 },
] as const) {
  test(`the caption route retains the PCM cues with ${timing}`, async t => {
    enable(t);
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
    setVoiceConfig({ spokenReplies: { liveCaptions: true } });
    t.after(() => {
      setVoiceConfig({ spokenReplies: { liveCaptions: false } });
      applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
    });
    let now = 1000;
    const recording = readFileSync(new URL("./fixtures/voice/steve-check-the-build.wav", import.meta.url));
    const { store, player, synthesized } = rig(t, true, undefined, () => now, recording);
    await player.start();
    const outcomes: AnnouncementOutcome[] = [];
    const words = "Steve, check the build.";
    const job = store.speech.open("announcement", "", null, { ...answer(outcomes), render: () => words })!;
    await flush();
    const overlay = () => store.state().speech.overlay!;
    const audio = await player.audio(job.id, "1", true);
    assert.equal(audio.status, 200);
    assert.deepEqual(Buffer.from(await audio.arrayBuffer()), recording);
    assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
    const before = overlay().current!.caption!;
    assert.deepEqual(before.wordStartsMs ?? [], []);
    assert.deepEqual(before.pcmStartsMs?.slice(0, 2), [200, 1043.5625]);
    const report = { type: "timings", part: 1, words: [{ text: "Steve", startMs: 200 }] };
    const partial = async () => {
      const response = await player.event(job.id, report);
      assert.equal(response.status, 200, await response.clone().text());
      assert.partialDeepStrictEqual(await response.json(), { matchedWords: 1, complete: false });
    };
    if (timing === "partial while playing" || timing === "partial before fallback stop") {
      await partial();
      assert.deepEqual(overlay().current?.caption?.wordStartsMs, [200]);
      assert.deepEqual(overlay().current?.caption?.pcmStartsMs, before.pcmStartsMs);
    }
    if (stopMs === null) {
      now += Math.ceil(before.durationMs);
      assert.equal((await player.event(job.id, { type: "ended", outcome: "finished" })).status, 200);
      assert.deepEqual(outcomes, ["finished"]);
    } else {
      now += stopMs;
      assert.equal((await player.event(job.id, { type: "ended", outcome: "stopped" })).status, 200);
      const frozen = overlay();
      const startedAt = before.startedAt;
      assert.equal(frozen.stoppedAt! - startedAt, stopMs);
      assert.equal(frozen.stoppedPart?.spokenWords, spokenWords);
      assert.equal(frozen.stoppedPart?.matchedWords, timing === "partial before fallback stop" ? 1 : 0);
      if (timing === "partial after fallback stop") {
        now += 350;
        await partial();
      }
      now = frozen.stoppedAt! + 999;
      const held = overlay();
      assert.equal(held.stoppedAt, frozen.stoppedAt);
      assert.equal(held.playbackRevision, frozen.playbackRevision);
      assert.equal(held.stoppedPart?.spokenWords, spokenWords);
      assert.equal(held.stoppedPart?.matchedWords, timing === "no recognition before a pause stop" ? 0 : 1);
      assert.deepEqual(outcomes, ["stopped"]);
    }
    assert.deepEqual(synthesized, [words]);
    assert.equal((await player.poll()).speak, null);
  });
}

test("speaker overlay accepts a late alignment only for the interrupted holder within the original fade", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  t.after(() => {
    setVoiceConfig({ spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  let now = 1000;
  const { store, player } = rig(t, true, undefined, () => now);
  await player.start();
  const overlay = () => store.state().speech.overlay!;
  const words = [{ text: "Finch", startMs: 2 }, { text: "fixed", startMs: 25 }];
  const report = { type: "timings", part: 1, words };
  for (const delay of [300, 1000]) {
    const job = store.speech.open("announcement", "", null, answer([]))!;
    await flush();
    await player.audio(job.id, "1", true);
    await player.event(job.id, { type: "started", part: 1 });
    now += 18;
    store.speech.stop(job.id);
    const stop = overlay();
    await player.event(job.id, { type: "ended", outcome: "stopped" });
    now += delay;
    assert.equal(store.speech.playbackTimings(job.id, "wrong", 1, words), false);
    assert.equal((await player.event(job.id, { ...report, part: 2 })).status, 409);
    // Recognition can finish for the first time after barge-in. Even a
    // wrong first word needs the reference for the listener's recovery pass.
    const missed = { ...report, includeReference: true, words: [{ text: "Pinch", startMs: 2 }] };
    assert.equal(store.speech.playbackTimings(job.id, "wrong", 1, missed.words), false);
    const initial = await player.event(job.id, missed);
    if (delay === 1000) {
      assert.equal(initial.status, 409);
    } else {
      assert.equal(initial.status, 200);
      const ack = { ok: true, matchedWords: 0, complete: false, reference: ["finch", "fixed", "the", "flaky", "test"] };
      assert.deepEqual(await initial.json(), ack);
      assert.deepEqual(await (await player.event(job.id, missed)).json(), ack, "identical retry");
      assert.equal((await player.event(job.id, { ...missed, words: [{ text: "Other", startMs: 2 }] })).status, 409);
      assert.deepEqual(overlay(), stop, "an unmatched report cannot alter the interruption or publish a cutoff");
      now = stop.stoppedAt! + 999;
    }
    const response = await player.event(job.id, report);
    if (delay === 1000) {
      assert.equal(response.status, 409);
      assert.deepEqual(overlay(), stop);
    } else {
      assert.equal(response.status, 200);
      assert.deepEqual(overlay(), { ...stop, stoppedPart: { ...stop.stoppedPart, spokenWords: 1, matchedWords: 2 } });
      assert.doesNotMatch(JSON.stringify(overlay()), /Finch|fixed/);
      assert.deepEqual(await (await player.event(job.id, report)).json(), { ok: true, matchedWords: 2, complete: false });
      const tail = { text: "the", startMs: 31 };
      assert.equal((await player.event(job.id, { ...report, words: [words[0], { text: "fixed", startMs: 12 }, tail] })).status, 409);
      assert.equal((await player.event(job.id, { ...report, words: [...words, tail] })).status, 200);
      assert.deepEqual(overlay(), { ...stop, stoppedPart: { ...stop.stoppedPart, spokenWords: 1, matchedWords: 3 } });
      const full = { ...report, words: [...words, tail, { text: "flaky", startMs: 33 }, { text: "test", startMs: 36 }] };
      await player.event(job.id, full);
      assert.deepEqual(await (await player.event(job.id, full)).json(), { ok: true, matchedWords: 5, complete: true });
      assert.deepEqual(overlay(), { ...stop, stoppedPart: { ...stop.stoppedPart, spokenWords: 1, matchedWords: 5 } });
      now = stop.stoppedAt! + 1000;
      assert.equal((await player.event(job.id, full)).status, 409);
      setVoiceConfig({ spokenReplies: { liveCaptions: false } });
      assert.equal(overlay().stoppedPart?.spokenWords, undefined);
      assert.equal(overlay().stoppedPart?.matchedWords, undefined);
      setVoiceConfig({ spokenReplies: { liveCaptions: true } });
    }
  }
});

test("speaker overlay waits for an always-on call sign to stop without exposing caption text", async t => {
  enable(t);
  const listeningMode = getVoiceConfig().listeningMode;
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ listeningMode: "always-on", spokenReplies: { liveCaptions: false } });
  t.after(() => {
    setVoiceConfig({ listeningMode });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player, server } = rig(t, true, undefined, () => 1000);
  await player.start();
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  assert.equal((await player.audio(job.id, "1", true)).headers.get("X-Mission-Caption-Timing"), null);
  await player.event(job.id, { type: "started", part: 1 });
  const read = async (query = "") => {
    const response = await server.request("/api/voice/mute" + query);
    const { state } = await response.json() as { state: VoiceState };
    assert.doesNotMatch(JSON.stringify(state.speech), /flaky test/);
    return state.speech.overlay!;
  };
  const active = await read();
  assert.equal(active.current?.jobId, job.id);
  assert.equal(active.current?.caption, undefined);
  let settled = false;
  const pending = read("?whileSpeaking=" + active.playbackRevision).finally(() => { settled = true; });
  await flush();
  assert.equal(settled, false);
  store.speech.stop();
  const stop = await pending;
  assert.equal(stop.current, null);
  assert.deepEqual(stop.stoppedPart, { jobId: job.id, part: 1, completed: false });
  await player.event(job.id, { type: "ended", outcome: "stopped" });
});

test("speaker overlay distinguishes a settings wake from a timeout at identical revisions", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ spokenReplies: { liveCaptions: false } });
  t.after(() => {
    setVoiceConfig({ spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player, server } = rig(t, true, undefined, () => 1000);
  await player.start();
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  await player.audio(job.id, "1");
  await player.event(job.id, { type: "started", part: 1 });
  const revision = store.state().speech.overlay!.playbackRevision;
  const wait = async () => (await server.request("/api/voice/mute?whileSpeaking=" + revision)).json() as Promise<VoicePlaybackWaitResponse>;
  const pending = wait();
  await flush();
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  store.publish();
  const settings = await pending;
  assert.equal(settings.waitReason, "settings");
  assert.equal(settings.state.speech.overlay?.current?.caption?.jobId, job.id);
  t.mock.method(store.speech, "playbackRemainingMs", () => 1);
  const timeout = await wait();
  assert.equal(timeout.waitReason, "timeout");
  assert.equal(timeout.state.speech.overlaySettingsRevision, settings.state.speech.overlaySettingsRevision);
  assert.deepEqual(timeout.state.speech.overlay, settings.state.speech.overlay);
  setVoiceConfig({ spokenReplies: { speakerOverlay: false } });
  try {
    const disabled = await wait();
    assert.equal(disabled.waitReason, "settings", "a wait arriving during opt-out cannot infer a playback stop");
    assert.equal(disabled.state.speech.overlay, undefined);
    assert.equal(disabled.state.speech.job?.id, job.id);
  } finally {
    setVoiceConfig({ spokenReplies: { speakerOverlay: true } });
  }
});

test("speaker overlay keeps an accepted wait across listening modes and releases on abort or interruption", async t => {
  enable(t);
  const listeningMode = getVoiceConfig().listeningMode;
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ listeningMode: "push-to-talk", spokenReplies: { liveCaptions: true } });
  t.after(() => {
    setVoiceConfig({ listeningMode, spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player, server } = rig(t, true, undefined, () => 1000);
  await player.start();
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  assert.equal((await player.audio(job.id, "1")).status, 200);
  assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
  assert.ok(store.state().speech.overlay?.current?.caption);
  const revision = store.state().speech.overlay!.playbackRevision;
  const read = (value: number, signal?: AbortSignal) =>
    server.request("/api/voice/mute?whileSpeaking=" + value, { signal });
  assert.equal((await read(-1)).status, 400);
  const mismatch = await read(revision + 1);
  assert.equal(mismatch.status, 200);
  assert.equal((await mismatch.json() as VoicePlaybackWaitResponse).waitReason, "playback");
  const controller = new AbortController();
  const cancelled = read(revision, controller.signal);
  let settled = false;
  const pending = Promise.resolve(read(revision)).then(async response => {
    settled = true;
    assert.equal(response.status, 200);
    return (await response.json() as { state: VoiceState }).state.speech.overlay!;
  });
  await flush();
  store.publish();
  controller.abort();
  assert.equal((await (await cancelled).json() as VoicePlaybackWaitResponse).waitReason, "cancelled");
  await flush();
  assert.equal(settled, false, "unrelated publications and another window closing leave the wait open");
  assert.ok(store.state().pushToTalkSession);
  setVoiceConfig({ listeningMode: "always-on" });
  store.publish();
  await flush();
  assert.equal(store.state().pushToTalkSession, undefined);
  assert.equal(store.state().speech.overlay?.playbackRevision, revision);
  assert.equal(settled, false, "the accepted request still waits for this part after leaving push-to-talk");
  store.speech.interruptForPress();
  const stop = await pending;
  assert.deepEqual(stop.stoppedPart, { jobId: job.id, part: 1, completed: false });
  assert.equal(stop.stoppedAt, 1000);
  assert.equal(stop.current, null);
  await player.event(job.id, { type: "ended", outcome: "stopped" });
});

test("speaker overlay distinguishes parts and jobs with identical start times", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  setVoiceConfig({ spokenReplies: { liveCaptions: true } });
  t.after(() => {
    setVoiceConfig({ spokenReplies: { liveCaptions: false } });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
  });
  const { store, player } = rig(t, true, undefined, () => 1000);
  await player.start();
  const overlay = () => store.state().speech.overlay!;
  const job = store.speech.open("announcement", "", null, answer([]))!;
  await flush();
  for (const part of [1, 2, 3]) {
    await player.audio(job.id, String(part));
    await player.event(job.id, { type: "started", part });
    const active = overlay().current!.caption!;
    assert.equal(active.startedAt, 1000);
    assert.equal(overlay().playbackRevision, part * 2 - 1, "a new part follows the previous stop even at the same timestamp");
    assert.equal(active.part, part);
    await player.event(job.id, part === 3 ? { type: "ended", outcome: "finished" } : { type: "part-ended", part });
    const completed = overlay().stoppedPart!;
    assert.equal(overlay().playbackRevision, part * 2);
    assert.equal(overlay().stoppedAt, 1000);
    assert.deepEqual(completed, { jobId: job.id, part, completed: true });
    assert.ok(sameSpeechPart(active, completed));
    assert.ok(!sameSpeechPart({ ...active, jobId: "another-job" }, completed));
    if (part > 1) assert.ok(!sameSpeechPart({ ...active, part: part - 1 }, completed));
    await flush();
  }
});

test("speaker overlay distinguishes replay of a stored reply from a voice sample", async t => {
  enable(t);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false }));
  const { store, player } = rig(t, false);
  await player.start();
  let stoppedAt: number | undefined;
  for (const job of [
    () => store.speech.open("reply", "", "reply-id", { ...answer([]), speakerName: "Atlas", render: () => "Build passed." }),
    () => store.speech.open("audition", "Sample", null),
  ]) {
    const active = job()!;
    await flush();
    await player.audio(active.id);
    assert.equal((await player.event(active.id, { type: "started" })).status, 200);
    assert.deepEqual(store.state().speech.overlay?.current, active.purpose === "reply" ? { name: "Atlas", jobId: active.id, part: 1 } : null);
    assert.equal(store.state().speech.overlay?.stoppedAt, stoppedAt);
    await player.event(active.id, { type: "ended", outcome: "finished" });
    assert.equal(store.state().speech.overlay?.current, null);
    if (active.purpose === "reply") {
      stoppedAt = store.state().speech.overlay?.stoppedAt;
      assert.ok(stoppedAt !== undefined, "a call sign without captions still has a fade deadline");
    } else {
      assert.equal(store.state().speech.overlay?.stoppedAt, stoppedAt, "a sample cannot restart the previous fade");
    }
  }
});

/** The [voice] speech lines written while `run` goes. */
async function speechLines(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try { await run(); } finally { console.warn = original; }
  return lines.filter(line => line.startsWith("[voice] speech "));
}

test("a later part stopped before it starts is told apart from one stopped after it starts", async t => {
  enable(t);
  let clock = 1_000;
  const { store, player } = rig(t, true, undefined, () => clock);
  await player.start();
  const outcomes: AnnouncementOutcome[] = [];
  const kinds = (lines: string[]) => lines.map(line => line.split(" ")[2] + ":" + (line.match(/ part=(\d+)\/\d+/u)?.[1] ?? "?"));
  // Every record of one answer, whatever its part, carries the opened job's id, so they can be correlated.
  let openedId = "";
  const sameJob = (lines: string[]) => lines.every(line => line.endsWith(" job=" + openedId));

  // Part 1 starts and ends; part 2 is handed over and the answer is stopped before the listener starts it.
  const before = await speechLines(async () => {
    const job = store.speech.open("announcement", "", null, answer(outcomes));
    assert.ok(job);
    openedId = job.id;
    await flush();
    assert.equal((await player.audio(job.id, "1")).status, 200);
    assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
    clock += 40;
    assert.equal((await player.event(job.id, { type: "part-ended", part: 1 })).status, 200);
    await flush();
    assert.equal((await player.audio(job.id, "2")).status, 200);
    clock += 25;
    store.speech.stop(job.id, "stopped", "talk-key");
    await flush();
    assert.equal((await player.event(job.id, { type: "ended", outcome: "stopped", part: 2 })).status, 200);
    await flush();
  });
  assert.deepEqual(kinds(before), ["handed:1", "started:1", "handed:2", "playback:2"], before.join("\n"));
  assert.ok(sameJob(before), "every record, for both parts, carries the opened job's id (" + openedId + "):\n" + before.join("\n"));
  assert.match(before.at(-1)!, / heard=no sinceStartMs=0 .* part=2\/3 /u, "part 2 never started, whatever part 1 did:\n" + before.at(-1));

  // The same answer, stopped after part 2 started: the line says so, with that part's own elapsed time.
  const after = await speechLines(async () => {
    const job = store.speech.open("announcement", "", null, answer(outcomes));
    assert.ok(job);
    openedId = job.id;
    await flush();
    assert.equal((await player.audio(job.id, "1")).status, 200);
    assert.equal((await player.event(job.id, { type: "started", part: 1 })).status, 200);
    clock += 40;
    assert.equal((await player.event(job.id, { type: "part-ended", part: 1 })).status, 200);
    await flush();
    assert.equal((await player.audio(job.id, "2")).status, 200);
    assert.equal((await player.event(job.id, { type: "started", part: 2 })).status, 200);
    clock += 15;
    store.speech.stop(job.id, "stopped", "talk-key");
    await flush();
    assert.equal((await player.event(job.id, { type: "ended", outcome: "stopped", part: 2 })).status, 200);
    await flush();
  });
  assert.deepEqual(kinds(after), ["handed:1", "started:1", "handed:2", "started:2", "playback:2"], after.join("\n"));
  assert.ok(sameJob(after), "every record, for both parts, carries the opened job's id (" + openedId + "):\n" + after.join("\n"));
  assert.match(after.at(-1)!, / heard=yes sinceStartMs=15 .* part=2\/3 /u, "the elapsed time is part 2's, not part 1's:\n" + after.at(-1));
});

test("a three-part reply that plays to the end logs each part's handoff and start and a finished outcome for the last part", async t => {
  enable(t);
  let clock = 1_000;
  const { store, player } = rig(t, true, undefined, () => clock);
  await player.start();
  const outcomes: AnnouncementOutcome[] = [];
  let openedId = "";
  const lines = await speechLines(async () => {
    const job = store.speech.open("announcement", "", null, answer(outcomes));
    assert.ok(job);
    await flush();
    openedId = job.id;
    for (const part of [1, 2, 3]) {
      assert.equal((await player.audio(job.id, String(part))).status, 200);
      assert.equal((await player.event(job.id, { type: "started", part })).status, 200);
      clock += 10 * part;
      const last = part === 3;
      assert.equal((await player.event(job.id, last ? { type: "ended", outcome: "finished", part } : { type: "part-ended", part })).status, 200);
      await flush();
    }
  });
  const kinds = lines.map(line => line.split(" ")[2] + ":" + (line.match(/ part=(\d+)\/\d+/u)?.[1] ?? "?"));
  assert.deepEqual(kinds, ["handed:1", "started:1", "handed:2", "started:2", "handed:3", "started:3", "playback:3"], lines.join("\n"));
  assert.ok(lines.every(line => line.endsWith(" job=" + openedId)), "every record of the three parts carries the opened job's id (" + openedId + "):\n" + lines.join("\n"));
  const playback = lines.at(-1)!;
  assert.match(playback, /outcome=finished cause=- handedOff=yes heard=yes sinceStartMs=30 /u, "the last part's own elapsed time, not the whole answer's:\n" + playback);
  assert.match(playback, / part=3\/3 /u);
  assert.deepEqual(outcomes, ["finished"]);
});
