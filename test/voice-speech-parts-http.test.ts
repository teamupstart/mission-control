import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { applyFeatureFlagIntent, home, token } from "./helpers/voice-http.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "../src/server/voice/speech.ts";
import { VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE } from "../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../src/shared/voice-speech.ts";
import { SPEAKER_VOICE_IDS, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";

// The listener protocol for multi-part jobs (`voice-answer-length`, Phase 3), over the real routes:
// `audioParts` in the hello, `part` and `last` on the audio directive, `?part=` on the audio fetch
// and `part-ended` between parts. A listener that never advertises parts gets single parts only.

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const ANSWER = "Finch fixed the flaky test. The cause was a race in the scan. CI is green.";
const APPLE_VOICE = { id: "fixture-voice", name: "Fixture", language: "en-US", quality: "enhanced" } as const;

function rig(t: TestContext, audioParts: boolean | undefined) {
  const synthesized: string[] = [];
  const speeds: Array<number | undefined> = [];
  const store = new VoiceStateStore({
    now: () => performance.now(), enabled: featureEnabled, config: getVoiceConfig, announcementClaims,
    speechDirectory: join(home, "speech-parts-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async (text, _voice, options) => {
        synthesized.push(text);
        speeds.push(options?.speed);
        return { durationMs: 40, wav: new Uint8Array([82, 73, 70, 70, synthesized.length]) };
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
    audio: (id: string, part?: string) => request(`/voice/speech/jobs/${id}/audio${part === undefined ? "" : `?part=${part}`}`),
    event: (id: string, body: unknown) => request(`/voice/speech/jobs/${id}/events`, body),
  };
  return { store, synthesized, speeds, player };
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
