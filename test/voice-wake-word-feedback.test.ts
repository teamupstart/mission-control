import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { VoiceState } from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { act, app, applyFeatureFlagIntent, home, listenerId, name, post, queued, readHeard, registry, roster, say, token, utterancePath,
  voiceStateStore } from "./helpers/voice-http.ts";
import { answers, put, question, show } from "./helpers/voice-question.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } from "../src/shared/voice-practice.ts";

const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");

// What the operator is told while the wake word is required (docs/voice.md, "Wake word"): the state the
// indicators draw, typed voice practice, and what a notice says to say next.

const flag = (enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
const config = async (body: unknown) => assert.equal((await put("/api/voice/config", body)).status, 200);
beforeEach(async () => {
  flag(true);
  await config({ wakeWordRequired: true, wakeWord: "Houston", separatorWord: "bagel", showTranscript: true });
  registry.voiceRouter!.heard.clear();
});
afterEach(async () => {
  flag(true);
  await config({ wakeWordRequired: false, wakeWord: "Houston", listeningMode: "always-on", showTranscript: true });
  flag(false);
});

const revision = () => encodeURIComponent(voiceStateStore.directive().revision);
function phrase(onset = voiceHostTimeUs()) {
  const speech = (body: object) => post(`/voice/listener/speech?revision=${revision()}`, { ...body, speechStartUs: onset }, token);
  return {
    start: () => speech({ phase: "start" }),
    words: (text: string) => post(`/voice/listener/transcript?revision=${revision()}`, { phase: "words", text, onset }, token),
    finish: () => speech({ phase: "finish" }),
    final: async (text: string) => await (await app.request(utterancePath(), { method: "POST", headers: {
      host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
      "x-voice-capture-start-host-us": String(onset), "x-voice-speech-start-host-us": String(onset),
      "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
    }, body: JSON.stringify({ id: randomUUID(), text, words: [], backend: "fluidaudio", capturedAt: Date.now() }) })).json() as { accepted: boolean },
  };
}

/** Every `wakeWord` the dashboard was sent, repeats left out. */
function shown(t: TestContext) {
  const states: VoiceState["wakeWord"][] = [];
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_state") return;
    if (JSON.stringify(states.at(-1)) !== JSON.stringify(event.state.wakeWord)) states.push(event.state.wakeWord);
  }));
  return states;
}
const waiting = { word: "Houston", heard: false };
const heard = { word: "Houston", heard: true };

for (const showTranscript of [true, false]) {
  test(`the state waits, hears the word, and waits again with the live transcript ${showTranscript ? "on" : "off"}`, async t => {
    await config({ showTranscript });
    assert.deepEqual(voiceStateStore.state().wakeWord, waiting);
    const states = shown(t);
    const said = phrase();
    await said.start();
    await said.words("Hous");
    assert.deepEqual(voiceStateStore.state().wakeWord, waiting);
    await said.words("Houston, Steve, check the secret build");
    assert.deepEqual(voiceStateStore.state().wakeWord, heard);
    // A later decode that loses the word does not put the light out.
    await said.words("Used in Steve, check the secret build");
    assert.deepEqual(voiceStateStore.state().wakeWord, heard);
    await said.final("Houston, Steve, check the secret build");
    await said.finish();
    assert.deepEqual(states.at(-1), waiting);
    assert.deepEqual(states.filter(state => state?.heard), [heard]);
    assert.ok(states.every(state => !JSON.stringify(state).includes("secret")), "the field never carries what was said");
    registry.voiceRouter!.reset();
  });
}

test("speech without the word never lights the state", async t => {
  const states = shown(t);
  for (const text of ["Steve, check the build", "Please go tell Houston, Steve, check the build", "Huston's fine", "cancel"]) {
    const said = phrase();
    await said.start();
    await said.words(text);
    await said.final(text);
    await said.finish();
  }
  assert.ok(states.every(state => !state?.heard), JSON.stringify(states));
  assert.deepEqual(voiceStateStore.state().wakeWord, waiting);
});

test("a second phrase keeps the state lit until every phrase that had the word has finished", async () => {
  const first = phrase();
  await first.words("Houston, Steve");
  const second = phrase();
  await second.words("Houston, Will");
  await first.finish();
  assert.deepEqual(voiceStateStore.state().wakeWord, heard);
  await second.finish();
  assert.deepEqual(voiceStateStore.state().wakeWord, waiting);
});

test("the field follows the word, the switch, the flag, mute and the listening mode", async () => {
  await config({ wakeWord: "Jupiter" });
  assert.deepEqual(voiceStateStore.state().wakeWord, { word: "Jupiter", heard: false });
  await config({ wakeWordRequired: false });
  assert.equal("wakeWord" in voiceStateStore.state(), false);
  await config({ wakeWordRequired: true });
  flag(false);
  assert.equal("wakeWord" in voiceStateStore.state(), false);
  flag(true);
  await config({ muted: true });
  assert.equal("wakeWord" in voiceStateStore.state(), false, "a muted microphone waits for nothing");
  assert.equal(voiceStateStore.alwaysOnWakeWord(), "Jupiter", "what a typed line needs does not depend on the microphone");
  await config({ muted: false, listeningMode: "push-to-talk" });
  assert.equal("wakeWord" in voiceStateStore.state(), false);
  assert.equal(voiceStateStore.alwaysOnWakeWord(), undefined);
});

// ---- typed voice practice ----

const echo = { ...name("Echo") };
registry.upsertTask(mkTask({
  id: "Echo", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
  labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", status: "running", sessionId: echo.sessionId, kind: "chat",
}));
registry.registerSdkSession({ id: echo.sessionId!, agent: "claude", name: "Echo", cwd: home, agentSessionId: echo.key });
const practising = (t: TestContext) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
};
const typeLine = async (text: string) => {
  const response = await app.request("/api/voice/practice/utterance", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ text }),
  });
  return { status: response.status, body: await response.json() as { accepted: boolean; error?: string } };
};
const accepted = { status: 200, body: { accepted: true } };
const needsWord = { status: 409, body: { accepted: false, error: "Start the line with “Houston”." } };

test("a typed practice line needs the word, even while voice cannot listen", async t => {
  practising(t);
  for (const muted of [false, true]) {
    await config({ muted });
    registry.voiceRouter!.heard.clear();
    assert.deepEqual(await typeLine("Echo, hello"), needsWord);
    assert.deepEqual(await typeLine("send that to Echo"), needsWord);
    assert.deepEqual(await typeLine("Echo, one, bagel, Echo, two"), needsWord);
    assert.deepEqual(await readHeard(), [], "a dropped line is reported on the page, not listed");
    assert.deepEqual(await typeLine("Houston"), { status: 409, body: { accepted: false, error: "Type a line after “Houston”." } });
    assert.deepEqual(await typeLine("Houston, Echo, hello"), accepted);
    const [entry] = await readHeard();
    assert.deepEqual([entry?.text, entry?.matchedName, entry?.typed], ["Echo, hello", "Echo", true]);
    await act(entry!.id, "send-now");
    assert.ok(queued("Echo").includes("hello"));
  }
  await config({ muted: false });
});

test("a typed split line needs the word once", async t => {
  practising(t);
  for (const line of ["Houston, Echo, first part, bagel, Echo, second part", "Houston, Echo, first part, bagel, Houston, Echo, second part"]) {
    registry.voiceRouter!.reset();
    registry.voiceRouter!.heard.clear();
    assert.deepEqual(await typeLine(line), accepted);
    assert.deepEqual((await readHeard()).map(entry => [entry.matchedName, entry.typed]), [["Echo", true], ["Echo", true]]);
    assert.deepEqual(registry.voiceRouter!.activeCards().flatMap(card => card.parts.map(part => part.text)).sort(), ["first part", "second part"]);
  }
  registry.voiceRouter!.reset();
});

test("typed lines that work without the word when spoken work without it when typed", async t => {
  practising(t);
  await typeLine("Houston, Echo, hello");
  assert.deepEqual(await typeLine("cancel"), accepted);
  assert.equal((await readHeard()).find(entry => entry.matchedName === "Echo")?.outcome, "cancelled");
  // With nothing counting down the line is still listed, so the page can say why it did nothing.
  assert.deepEqual(await typeLine("cancel"), accepted);
  assert.equal((await readHeard())[0]?.rule, "nothing-pending");
  assert.deepEqual(await typeLine("focus Echo"), accepted);

  const asked = question("Which color?", echo.sessionId!);
  await show([asked.id], asked.id);
  assert.deepEqual(await typeLine("Echo, option B"), needsWord, "a line that names an agent needs it");
  // Typed, a bare answer has never reached a question. It is listed as before, not blamed on the wake word.
  assert.deepEqual(await typeLine("option B"), accepted);
  assert.deepEqual([(await readHeard())[0]?.rule, answers().length], ["no-name", 0]);
  assert.deepEqual(await typeLine("Houston, Echo, option B"), accepted);
  assert.equal(answers().at(-1)?.text, "Postgres");
  assert.deepEqual(await typeLine("no, A"), accepted);
  assert.equal(answers().at(-1)?.text, "SQLite", "a correction needs no word");
  registry.voiceRouter!.reset();
});

test("a typed cancel without the word still never reaches a real agent's message", async t => {
  practising(t);
  await say("Houston, Steve, check the build", "real-pending");
  const refused = await typeLine("cancel");
  assert.match(refused.body.error ?? "", /practice agents' own messages/u);
  assert.equal(registry.voiceRouter!.activeCards().length, 1);
  registry.voiceRouter!.reset();
});

test("Push-to-talk, the switch and the flag each leave typed lines as they are", async t => {
  practising(t);
  const plain = async (context: string) => {
    registry.voiceRouter!.reset();
    registry.voiceRouter!.heard.clear();
    assert.deepEqual(await typeLine("Echo, hello"), accepted, context);
    assert.equal((await readHeard())[0]?.matchedName, "Echo", context);
  };
  await config({ listeningMode: "push-to-talk" });
  await plain("Push-to-talk");
  await config({ listeningMode: "always-on", wakeWordRequired: false });
  await plain("the switch is off");
  await config({ wakeWordRequired: true });
  flag(false);
  await plain("the flag is off");
  registry.voiceRouter!.reset();
});

// ---- notices ----

test("a resend notice puts the word before a phrase that names an agent, for Always-on speech only", async () => {
  await say("Houston, Steve, stop", "stopped");
  await act("stopped", "cancel");
  await say("Houston, send that to Will", "again");
  assert.match((await readHeard()).find(entry => entry.id === "again")?.detail ?? "", /Say “Houston, (.+), stop” to stop \1\./u);
  await config({ wakeWordRequired: false });
  await say("Steve, stop", "stopped-plain");
  await act("stopped-plain", "cancel");
  await say("send that to Will", "again-plain");
  assert.match((await readHeard()).find(entry => entry.id === "again-plain")?.detail ?? "", /Say “(?!Houston)(.+), stop” to stop \1\./u);
  registry.voiceRouter!.reset();
});
