import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { app, applyFeatureFlagIntent, cards, listenerId, post, readHeard, token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";

const config = (body: unknown) => app.request("/api/voice/config", { method: "PUT",
  headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
const readConfig = async () => (await (await app.request("/api/voice/config", { headers: { host: "localhost" } })).json()).config;
const words = (text: string) => text.split(/\s+/u).map((word, i) => ({ text: word, startMs: 300 * i, endMs: 300 * i + 250 }));

const MYSQL = [{ word: "kubectl", heardAs: ["cube control"], boost: "normal" }, { word: "Steve", heardAs: ["Stee vee"], boost: "strong" }];

afterEach(async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  await config({ customWords: [] });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
});

/** A live preview, then the final capture, posted the way the native listener posts them. */
async function speak(text: string) {
  const startUs = voiceHostTimeUs() - 5_000_000;
  const revision = voiceStateStore.directive().revision;
  await post(`/voice/listener/transcript?revision=${encodeURIComponent(revision)}`, { phase: "words", onset: startUs, text }, token);
  const preview = voiceStateStore.state().transcript?.text;
  const id = randomUUID();
  const response = await app.request(utterancePath(revision), { method: "POST", headers: {
    host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
    "x-voice-capture-start-host-us": String(startUs), "x-voice-speech-start-host-us": String(startUs),
    "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
  }, body: JSON.stringify({ id, text, words: words(text), backend: "fluidaudio", capturedAt: Date.now() - 5000 }) });
  const heard = (await readHeard()).find(entry => entry.id === id);
  return { accepted: (await response.json()).accepted as boolean, preview, heard };
}

test("custom words are saved in the voice config as one list, validated like the dashboard's write", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.deepEqual((await readConfig()).customWords, []);
  assert.equal((await config({ customWords: MYSQL })).status, 200);
  assert.deepEqual((await readConfig()).customWords, MYSQL);
  assert.equal((await config({ customWords: [{ word: "Kansas", heardAs: ["cancel"] }] })).status, 400);
  assert.equal((await config({ customWords: [{ word: "a:b" }] })).status, 400);
  assert.deepEqual((await readConfig()).customWords, MYSQL);
});

test("the daemon corrects the live preview and the final transcript before routing and Recently heard", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.equal((await config({ customWords: MYSQL })).status, 200);
  const result = await speak("Stee vee, run the cube control tool.");
  assert.equal(result.accepted, true);
  assert.equal(result.preview, "Steve, run the kubectl tool.");
  // The corrected opening word is the address, so the message reaches Steve with the word fixed.
  assert.equal(result.heard?.text, "Steve, run the kubectl tool.");
  assert.equal(result.heard?.matchedName, "Steve");
  assert.deepEqual(cards.filter(card => card.state === "pending").map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]),
    [["Steve", "run the kubectl tool."]]);
});

test("with the preview off, a saved list changes nothing", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.equal((await config({ customWords: MYSQL })).status, 200);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
  const result = await speak("Steve, run the cube control tool.");
  assert.equal(result.preview, "Steve, run the cube control tool.");
  assert.equal(result.heard?.text, "Steve, run the cube control tool.");
});

test("the dictation route carries counts, never words, so there is nothing in it to correct", async () => {
  const refused = await post("/voice/listener/dictation", { open: 1, text: "my sequel" }, token);
  assert.equal(refused.status, 400);
});
