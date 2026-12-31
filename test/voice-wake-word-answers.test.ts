import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type { VoiceDecisionResult } from "../src/shared/voice-decide.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { deferred } from "./helpers/deferred.ts";
import { app, applyFeatureFlagIntent, listenerId, model, readHeard, registry, token, utterancePath } from "./helpers/voice-http.ts";
import { answers, put, question, show } from "./helpers/voice-question.ts";

// An answer to the focused inbox card needs no wake word. It is routed first and recorded after, so
// these check that Recently heard and the log on disk each hold it once, with its final outcome
// (docs/voice.md, "Wake word").
const { openDb } = await import("../src/server/db.ts");
const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");
const { joinPhrases } = await import("../src/server/voice/wake-phrases.ts");

const flag = (id: string, enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok);
const config = async (body: unknown) => assert.equal((await put("/api/voice/config", body)).status, 200);
const logged = () => openDb().prepare("SELECT id, rule, outcome FROM voice_heard_log").all().map(row => ({ ...row }));
const listed = async () => (await readHeard()).map(({ id, rule, outcome }) => ({ id, rule, outcome }));
const decide = model.decide;

beforeEach(async () => {
  flag(VOICE_WAKE_WORD_FLAG, true);
  flag("voice-card-fill", true);
  await config({ wakeWordRequired: true, wakeWord: "Houston", cancelWindow: { enabled: true, seconds: 30 } });
  openDb().exec("DELETE FROM voice_heard_log");
  registry.voiceRouter!.heard.clear();
});
afterEach(async () => {
  model.decide = decide;
  await config({ wakeWordRequired: false });
  flag("voice-card-fill", false);
  flag(VOICE_WAKE_WORD_FLAG, false);
});

function say(text: string, id = randomUUID() as string) {
  const onset = voiceHostTimeUs();
  return app.request(utterancePath(), { method: "POST", headers: {
    host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
    "x-voice-capture-start-host-us": String(onset), "x-voice-speech-start-host-us": String(onset),
    "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
  }, body: JSON.stringify({ id, text, words: [], backend: "fluidaudio", capturedAt: Date.now() }) });
}

test("an answer without the wake word is recorded once, with its outcome, and a retry adds nothing", async () => {
  const q = question();
  await show([q.id], q.id);
  const id = randomUUID();
  for (let post = 0; post < 2; post++) assert.deepEqual(await (await say("option B", id)).json(), { accepted: true });
  assert.deepEqual(answers().map(answer => [answer.reviewId, answer.text]), [[q.id, "Postgres"]]);
  const rows = await listed();
  assert.deepEqual(rows.map(row => [row.id, row.outcome]), [[id, "pending"]]);
  assert.deepEqual(logged(), rows);
});

test("an answer the model is still matching is already recorded, and that one row takes the outcome", async () => {
  const q = question();
  await show([q.id], q.id);
  const asked = deferred();
  const reply = deferred();
  const matched: VoiceDecisionResult = { rung: "job", answers: [{ choice: "postgres", confidence: 1 }], detail: "scripted" };
  model.decide = (() => { asked.resolve(); return reply.promise.then(() => matched); }) as unknown as typeof model.decide;
  const id = randomUUID();
  const response = say("the one with the elephant logo", id);
  await asked.promise;
  assert.deepEqual((await listed()).map(row => row.id), [id], "recorded before the answer settles");
  reply.resolve();
  assert.deepEqual(await (await response).json(), { accepted: true });
  assert.deepEqual(answers().map(answer => answer.reviewId), [q.id]);
  const rows = await listed();
  assert.deepEqual(rows.map(row => [row.id, row.outcome]), [[id, "pending"]]);
  assert.deepEqual(logged(), rows);
});

test("two breaths join into one utterance on the first breath's clock, and neither input changes", () => {
  const first = { startUs: 1_000_000, onsetUs: 1_100_000, lead: "Steve,", utterance: { id: "first", text: "Houston, Steve,", capturedAt: 5_000,
    backend: "fluidaudio" as const, words: [{ text: "Houston,", startMs: 100, endMs: 500 }, { text: "Steve,", startMs: 500, endMs: 900 }] } };
  const next = { id: "second", text: "check the build", capturedAt: 6_700, backend: "fluidaudio" as const,
    words: [{ text: "check", startMs: 100, endMs: 300 }, { text: "the", startMs: 300, endMs: 400 }, { text: "build", startMs: 400, endMs: 800 }] };
  const before = structuredClone([first, next]);
  const joined = joinPhrases(first, next, 2_700_000);
  assert.deepEqual([joined.id, joined.text, joined.capturedAt], ["second", "Houston, Steve, check the build", 5_000]);
  assert.deepEqual(joined.words.map(word => [word.text, word.startMs, word.endMs]),
    [["Houston,", 100, 500], ["Steve,", 500, 900], ["check", 1800, 2000], ["the", 2000, 2100], ["build", 2100, 2500]]);
  assert.deepEqual([first, next], before);
});
