import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { applyFeatureFlagIntent, home, token } from "./helpers/voice-http.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { registerVoiceRoutes, registerVoiceUtteranceRoutes } from "../src/server/voice/routes.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { VOICE_CONFIG_DEFAULTS, VOICE_LOCAL_HOLDS_FLAG, VOICE_MODEL_STATE_NONE,
  VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../src/shared/voice-speech.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { VoiceCard } from "../src/shared/voice-routing.ts";

// A spoken line handed to the listener while a direct Push-to-talk hold is still open, as happens once
// the daemon's bounded dictation wait expires or with a listener that never reports its dictation. The
// line takes the speaker, so the microphone must close. The macOS listener ends the hold there and
// posts the words it heard (test/voice-listener-lifecycle.test.ts). Through the real routes, those
// words reach Recently heard once, with the spoken-reply reason, and nobody receives them.

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

test("words from a hold a spoken reply interrupted reach Recently heard once, with the reason, and are delivered to nobody", async t => {
  for (const id of [VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG]) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  setVoiceConfig({ listeningMode: "push-to-talk", muted: false, speech: { voice: null, playback: true, speedIncrease: 0 } });
  t.after(() => setVoiceConfig(VOICE_CONFIG_DEFAULTS));
  const store = new VoiceStateStore({
    now: () => performance.now(), enabled: featureEnabled, config: getVoiceConfig, announcementClaims,
    speechDirectory: join(home, "reply-mid-hold-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) },
    },
  });
  const steve: SpokenName = { key: "task:Steve", name: "Steve", kind: "session", taskId: "Steve", sessionId: "sdk:Steve",
    role: "", colorId: null, agent: "claude", state: "running" };
  store.useRoster(() => [steve]);
  const server = new Hono();
  registerVoiceRoutes(server, store);
  const delivered: string[] = [];
  const cards: VoiceCard[] = [];
  const router = registerVoiceUtteranceRoutes(server, { deliver: async (_target, text) => { delivered.push(text); return "queued"; } },
    card => cards.push(card), undefined, undefined, undefined, store);
  t.after(() => { router.reset(); store.reset(); });
  const logged: string[] = [];
  t.mock.method(console, "warn", (line: string) => { logged.push(line); });

  // The supervised listener says hello and is armed for a direct hold.
  const supervisor = fixtureVoiceSupervisor("dev");
  const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": token,
    "x-voice-listener-id": randomUUID(), [VOICE_INSTANCE_HEADER]: supervisor.instance };
  const request = (path: string, body?: unknown, extra: Record<string, string> = {}) => server.request(path,
    { method: body === undefined ? "GET" : "POST", headers: { ...headers, ...extra }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  assert.equal((await server.request("/voice/listener/supervised", { method: "POST", headers: { "content-type": "application/json",
    "x-harness-token": token, [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("started") },
    body: JSON.stringify({ instance: supervisor.instance, state: "started" }) })).status, 200);
  assert.equal((await request("/voice/listener/hello", { version: "4.3", backend: "fluidaudio", devices: [],
    modelLoaded: true, microphone: "granted", speech: { audio: true, systemVoices: [] } })).status, 200);
  const shell = (fields: Record<string, unknown>) => store.acceptShellReport(VoiceShellReportSchema.parse({
    capabilities: { hotkey: { available: true } }, registeredHotkey: getVoiceConfig().hotkey,
    pushToTalkSession: store.state().pushToTalkSession, reportedAtHostUs: store.hostNowUs(), ...fields }));
  shell({});
  const armed = await (await request("/voice/listener/directive")).json();
  const grant: string = armed.localHold.grant;

  const press = store.hostNowUs();
  shell({ pushToTalk: true, pushToTalkPressedAtHostUs: press });
  assert.equal((await (await request("/voice/listener/directive")).json()).capture, true);

  // A reply is handed over while the key is still down: the listener never reported its dictation.
  const line = store.speech.open("audition", "Build finished.", null);
  assert.ok(line);
  await flush();
  const speaking = await (await request("/voice/listener/directive")).json();
  assert.equal(speaking.speak?.id, line.id, "the line takes the speaker");
  assert.equal(speaking.localHold, undefined, "and the hold's grant goes");

  // The listener ends the hold at the handoff and posts its words under the hold's revision.
  await new Promise(resolve => setTimeout(resolve, 5));
  const endUs = store.hostNowUs();
  const id = randomUUID();
  const words = "Steve, check the build";
  const post = () => request("/voice/utterances?revision=" + encodeURIComponent(`${grant}:${press}`),
    { id, text: words, backend: "fluidaudio", capturedAt: Date.now() - 5, words: [] }, {
      "x-voice-capture-start-host-us": String(press), "x-voice-speech-start-host-us": String(press + 1),
      "x-voice-local-release-us": String(endUs), "x-voice-capture-end-host-ms": String(Math.floor(endUs / 1000)),
    });
  assert.deepEqual(await (await post()).json(), { accepted: false }, "a partial hold is never delivered");
  // The listener's delivery retry is the same utterance: still one row.
  assert.deepEqual(await (await post()).json(), { accepted: false });
  shell({ pushToTalk: false, pushToTalkReleasedAtHostUs: store.hostNowUs() });
  await flush();

  const rows = router.heard.list().filter(entry => entry.rule === "not-sent");
  assert.deepEqual(rows.map(row => [row.text, row.outcome, row.detail]),
    [[words, "failed", "Not sent: a spoken reply started during this hold. Say “send that to” and a name to resend it."]]);
  assert.deepEqual(delivered, [], "Steve receives nothing");
  assert.deepEqual(cards.filter(card => card.reason === "not-sent").map(card => card.parts.map(part => part.text)), [[words]]);
  assert.ok(logged.some(entry => entry.startsWith("[voice] push-to-talk grant withdrawn changed=") && entry.includes("speaker") &&
    entry.includes(`heldPressUs=${press} grant=${grant} `)), logged.join("\n"));
  assert.ok(!logged.join("\n").includes("check the build"), "the log has no words");
});
