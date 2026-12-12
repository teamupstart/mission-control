import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { app, cards, listenerId, post, readHeard, token, voiceStateStore } from "./helpers/voice-http.ts";
import { VOICE_LISTENER_PROTOCOL_VERSION } from "../src/shared/voice.ts";

// A push-to-talk message is never silently lost (docs/voice.md#push-to-talk-and-spoken-replies):
// what the listener discards, and what the daemon declines, reaches the daemon log and Recently heard.

function warnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { lines.push(String(line)); });
  return lines;
}

async function pushToTalk() {
  const response = await app.request("/api/voice/config", { method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ listeningMode: "push-to-talk" }) });
  assert.equal(response.status, 200);
}

test("a hold the listener dropped produces both the daemon log line and the Recently heard card, without words", async t => {
  const logged = warnings(t);
  const response = await post("/voice/listener/dropped?revision=grant-1:4242",
    { reason: "speech-to-play", released: true, holdMs: 3667, phrases: 2 }, token);
  assert.deepEqual(await response.json(), { accepted: true });
  assert.deepEqual(logged.filter(line => line.includes("listener dropped")),
    ["[voice] listener dropped dictation reason=speech-to-play released=true holdMs=3667 phrases=2 revision=grant-1:4242"]);

  const detail = "Not sent: a spoken reply started during this hold. Say it again.";
  const card = cards.find(entry => entry.reason === "not-sent");
  assert.ok(card, "a notice card was published");
  assert.equal(card.state, "cancelled");
  assert.equal(card.detail, detail);
  assert.deepEqual(card.parts, []);
  const heard = await readHeard();
  assert.equal(heard.length, 1);
  assert.equal(heard[0]!.rule, "not-sent");
  assert.equal(heard[0]!.detail, detail);
  assert.equal(heard[0]!.text, "");
});

test("each discard reason has its own sentence, and a hold past the limit names the capture limit", async t => {
  warnings(t);
  for (const [reason, sentence] of [
    ["playback-busy", "a spoken reply was playing when you pressed the talk key"],
    ["no-recognizer", "the speech model was still loading"],
    ["hold-limit", "Voice capture exceeded"],
    ["post-failed", "Delivery unconfirmed: the listener could not confirm Mission Control received this hold"],
    ["no-speech", "Not sent: no speech was heard during this hold"],
  ] as const) {
    cards.length = 0;
    const response = await post("/voice/listener/dropped", { reason, released: false, holdMs: 10, phrases: 0 }, token);
    assert.deepEqual(await response.json(), { accepted: true });
    assert.match(cards.at(-1)?.detail ?? "", new RegExp(sentence, "u"), reason);
  }
});

test("a drop report is refused without the token, from another listener, or with an unknown reason", async t => {
  const logged = warnings(t);
  const body = { reason: "speech-to-play", released: false, holdMs: 1, phrases: 0 };
  assert.equal((await post("/voice/listener/dropped", body)).status, 401);
  assert.equal((await post("/voice/listener/dropped", { ...body, reason: "made-up" }, token)).status, 400);
  assert.equal((await post("/voice/listener/dropped", { ...body, text: "Steve, check the build" }, token)).status, 400);
  const other = await app.request("/voice/listener/dropped", { method: "POST", headers: { host: "localhost", "content-type": "application/json",
    "x-harness-token": token, "x-voice-listener-id": randomUUID() }, body: JSON.stringify(body) });
  assert.deepEqual(await other.json(), { accepted: false });
  assert.deepEqual(cards, []);
  assert.deepEqual(logged.filter(line => line.includes("listener dropped")), []);
});

test("a push-to-talk utterance the daemon declines is kept in Recently heard with its words, and the log has none", async t => {
  const logged = warnings(t);
  await pushToTalk();
  const id = randomUUID();
  const response = await post("/voice/utterances?revision=" + encodeURIComponent(randomUUID()),
    { id, text: "Steve, check the build", backend: "fluidaudio", capturedAt: Date.now() }, token);
  assert.deepEqual(await response.json(), { accepted: false });
  const card = cards.find(entry => entry.reason === "not-sent");
  assert.ok(card);
  assert.deepEqual(card.parts.map(part => part.text), ["Steve, check the build"]);
  const heard = await readHeard();
  assert.deepEqual(heard.map(entry => [entry.id, entry.text, entry.rule]), [[id, "Steve, check the build", "not-sent"]]);
  const line = logged.find(entry => entry.includes("declined a push-to-talk utterance"));
  assert.match(line ?? "", /^\[voice\] declined a push-to-talk utterance stage=classify local=false revision=[\w-]+$/u);
  assert.ok(!logged.join("\n").includes("check the build"), "no transcript text in the log");

  // The same utterance retried is not a second lost message.
  cards.length = 0;
  await post("/voice/utterances?revision=" + encodeURIComponent(randomUUID()),
    { id, text: "Steve, check the build", backend: "fluidaudio", capturedAt: Date.now() }, token);
  assert.deepEqual(cards, []);
});

test("an Always-on utterance the daemon declines leaves no notice", async t => {
  warnings(t);
  await post("/voice/utterances?revision=" + encodeURIComponent(randomUUID()),
    { id: randomUUID(), text: "Steve, check the build", backend: "fluidaudio", capturedAt: Date.now() }, token);
  assert.deepEqual(cards, []);
  assert.deepEqual(await readHeard(), []);
});

test("the capture owner's open dictation is tracked from its reports and directive polls", async () => {
  assert.equal(voiceStateStore.dictationOpen(), false);
  assert.deepEqual(await (await post("/voice/listener/dictation", { open: 1 }, token)).json(), { accepted: true });
  assert.equal(voiceStateStore.dictationOpen(), true);
  assert.equal((await post("/voice/listener/dictation", { open: -1 }, token)).status, 400);
  assert.equal(voiceStateStore.dictationOpen(), true);
  await post("/voice/listener/dictation", { open: 0 }, token);
  assert.equal(voiceStateStore.dictationOpen(), false);
  // Another listener cannot hold speech back.
  await app.request("/voice/listener/dictation", { method: "POST", headers: { host: "localhost", "content-type": "application/json",
    "x-harness-token": token, "x-voice-listener-id": randomUUID() }, body: JSON.stringify({ open: 3 }) });
  assert.equal(voiceStateStore.dictationOpen(), false);
});

test("open dictation holds speech back only until the hold limit plus the grace, even if the listener never reports again", async t => {
  let now = performance.now();
  t.mock.method(performance, "now", () => now);
  await post("/voice/listener/dictation", { open: 1 }, token);
  const limit = voiceStateStore.dictationWaitMs();
  assert.ok(limit > 30_000, "the hold limit plus the 30-second grace");
  // The listener keeps its lease with heartbeats through a long hold.
  const heartbeat = async () => assert.equal((await post("/voice/listener/hello", { backend: "fluidaudio",
    version: VOICE_LISTENER_PROTOCOL_VERSION, devices: [], microphone: "granted", modelLoaded: true }, token)).status, 200);
  now += limit - 1;
  await heartbeat();
  assert.equal(voiceStateStore.dictationOpen(), true, "one millisecond before the bound it still waits");
  // A later report of the same open dictation does not restart the wait.
  await post("/voice/listener/dictation", { open: 2 }, token);
  now += 1;
  await heartbeat();
  assert.equal(voiceStateStore.dictationOpen(), false, "at the bound speech is released");
  await post("/voice/listener/dictation", { open: 0 }, token);
  await post("/voice/listener/dictation", { open: 1 }, token);
  assert.equal(voiceStateStore.dictationOpen(), true, "dictation that opens again starts a fresh wait");
  await post("/voice/listener/dictation", { open: 0 }, token);
});

test("the dictation wait ends on time even while the listener keeps reporting it open, and waiting speech is started then", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = performance.now();
  t.mock.method(performance, "now", () => now);
  const publishes = t.mock.method(voiceStateStore, "publish");
  voiceStateStore.noteDictation(listenerId, "1");
  const limit = voiceStateStore.dictationWaitMs();
  // A live listener repeats the count on every directive poll, well inside the wait.
  let elapsed = 0;
  while (elapsed + 10_000 < limit) {
    elapsed += 10_000;
    now += 10_000;
    t.mock.timers.tick(10_000);
    voiceStateStore.noteDictation(listenerId, "1");
  }
  const before = publishes.mock.callCount();
  now += limit - elapsed - 1;
  t.mock.timers.tick(limit - elapsed - 1);
  assert.equal(publishes.mock.callCount(), before, "nothing fires before the bound");
  now += 51;
  t.mock.timers.tick(51);
  assert.equal(publishes.mock.callCount(), before + 1, "the timer armed when dictation opened fires at the bound");
  voiceStateStore.noteDictation(listenerId, "0");
});

test("an older dictation observation never replaces a newer one, whether it comes as a report or a poll header", async () => {
  await post("/voice/listener/dictation", { open: 1, seq: 2 }, token);
  assert.equal(voiceStateStore.dictationOpen(), true);
  // A poll retried after a 503 still carries the observation it took before the press.
  voiceStateStore.noteDictation(listenerId, "0", "1");
  assert.equal(voiceStateStore.dictationOpen(), true, "a stale poll header does not settle the open hold");
  await post("/voice/listener/dictation", { open: 0, seq: 1 }, token);
  assert.equal(voiceStateStore.dictationOpen(), true, "a stale report does not settle it either");
  await post("/voice/listener/dictation", { open: 0, seq: 3 }, token);
  assert.equal(voiceStateStore.dictationOpen(), false, "the newer observation settles it");
});
