import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { VOICE_PREFIX_RECOVERY_FLAG } from "../src/shared/voice.ts";
import { DEFAULT_VOICE_CUSTOM_WORDS, defaultVoiceCustomWords, VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { app, applyFeatureFlagIntent, cards, listenerId, name, post, readHeard, registry, roster, token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";

const config = (body: unknown) => app.request("/api/voice/config", { method: "PUT",
  headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
const readConfig = async () => (await (await app.request("/api/voice/config", { headers: { host: "localhost" } })).json()).config;
const words = (text: string) => text.split(/\s+/u).map((word, i) => ({ text: word, startMs: 300 * i, endMs: 300 * i + 250 }));

const MYSQL = [{ word: "kubectl", heardAs: ["cube control"], boost: "normal" }, { word: "Steve", heardAs: ["Stee vee"], boost: "strong" }];

afterEach(async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  await config({ customWords: defaultVoiceCustomWords() });
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
});

/** A live preview, then the final capture, posted the way the native listener posts them. */
async function speak(text: string, original?: string) {
  const startUs = voiceHostTimeUs() - 5_000_000;
  const revision = voiceStateStore.directive().revision;
  await post(`/voice/listener/transcript?revision=${encodeURIComponent(revision)}`, { phase: "words", onset: startUs, text }, token);
  const preview = voiceStateStore.state().transcript?.text;
  const id = randomUUID();
  const response = await app.request(utterancePath(revision), { method: "POST", headers: {
    host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
    "x-voice-capture-start-host-us": String(startUs), "x-voice-speech-start-host-us": String(startUs),
    "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
  }, body: JSON.stringify({ id, text, words: words(text), backend: "fluidaudio", capturedAt: Date.now() - 5000,
    ...(original && { beforeInboxRewrite: { text: original, words: words(original) } }),
  }) });
  const heard = (await readHeard()).find(entry => entry.id === id);
  return { accepted: (await response.json()).accepted as boolean, preview, heard };
}

test("custom words start with Sidekick by default and are validated like the dashboard's write", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.deepEqual((await readConfig()).customWords, DEFAULT_VOICE_CUSTOM_WORDS);
  assert.equal((await config({ customWords: MYSQL })).status, 200);
  assert.deepEqual((await readConfig()).customWords, MYSQL);
  assert.equal((await config({ customWords: [{ word: "Kansas", heardAs: ["cancel"] }] })).status, 400);
  assert.equal((await config({ customWords: [{ word: "a:b" }] })).status, 400);
  assert.deepEqual((await readConfig()).customWords, MYSQL);
});

test("the default Sidekick custom word rewrites live preview and final transcript while the preview is on", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  const sidekick = name("Sidekick");
  voiceStateStore.useRoster(() => [...roster, sidekick]);
  try {
    const on = await speak("Side kick, check the build.");
    assert.equal(on.accepted, true);
    assert.equal(on.preview, "Sidekick, check the build.");
    assert.equal(on.heard?.text, "Sidekick, check the build.");
    assert.equal(on.heard?.matchedName, "Sidekick");
    assert.deepEqual(cards.filter(card => card.state === "pending").map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]),
      [["Sidekick", "check the build."]]);

    applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
    const off = await speak("Side kick, check the build.");
    assert.match(off.preview ?? "", /Side kick, check the build\.$/u);
    assert.equal(off.heard?.text, "Side kick, check the build.");
  } finally {
    voiceStateStore.useRoster(() => roster);
  }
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

test("a saved Inbox heard-as form still routes an ordinary addressed message", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.equal((await config({ customWords: [{ word: "Steve", heardAs: ["Inbox"] }] })).status, 200);
  const result = await speak("Inbox, check the build.");
  assert.equal(result.accepted, true);
  assert.equal(result.preview, "Steve, check the build.");
  assert.equal(result.heard?.text, "Steve, check the build.");
  assert.equal(result.heard?.matchedName, "Steve");
  assert.deepEqual(cards.filter(card => card.state === "pending").map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]),
    [["Steve", "check the build."]]);
});

test("prefix-only custom-word correction addresses Bzz only when it is on the roster", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.equal((await config({ customWords: [{ word: "Bzz", heardAs: ["Buzz"] }] })).status, 200);
  const result = await speak("Buzz inbox");
  assert.equal(result.accepted, true);
  assert.equal(result.preview, "Buzz inbox");
  assert.equal(result.heard?.text, "Buzz inbox");
  assert.equal(result.heard?.rule, "no-name");
  assert.equal(cards.length, 0);

  voiceStateStore.useRoster(() => [...roster, name("Bzz")]);
  try {
    const addressed = await speak("Buzz inbox");
    assert.equal(addressed.accepted, true);
    assert.equal(addressed.preview, "Bzz inbox");
    assert.equal(addressed.heard?.text, "Bzz inbox");
    assert.equal(addressed.heard?.matchedName, "Bzz");
    assert.deepEqual(cards.filter(card => card.state === "pending").map(card => [card.parts[0]?.target?.name, card.parts[0]?.text]),
      [["Bzz", "inbox"]]);
  } finally {
    voiceStateStore.useRoster(() => roster);
  }
});

test("custom-word correction of an Inbox address after a filler follows address recovery", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
  assert.equal((await config({ customWords: [{ word: "Bzz", heardAs: ["Buzz"] }] })).status, 200);
  voiceStateStore.useRoster(() => [...roster, name("Bzz")]);
  try {
    const withoutRecovery = await speak("Um, Buzz inbox");
    assert.equal(withoutRecovery.preview, "Um, Buzz inbox");
    assert.equal(withoutRecovery.heard?.text, "Um, Buzz inbox");

    applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: true });
    const withRecovery = await speak("Um, Buzz inbox");
    assert.match(withRecovery.preview ?? "", /Um, Bzz inbox$/u);
    assert.equal(withRecovery.heard?.rule, "recovered-prefix");
    assert.equal(withRecovery.heard?.matchedName, "Bzz");
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: false });
    voiceStateStore.useRoster(() => roster);
  }
});

test("the native Inbox rewrite check uses the router's wrapped addresses and recovery setting", async () => {
  const before = await readHeard();
  const path = "/voice/listener/inbox-rewrite";
  const check = async (original: string, corrected: string) => {
    const response = await post(path, { original, corrected }, token);
    assert.equal(response.status, 200);
    return (await response.json()).accepted;
  };
  assert.equal((await post(path, { original: "Buzz inbox", corrected: "Bzz inbox" })).status, 401);
  assert.equal(await check("Buzz inbox", "Bzz inbox"), false);
  assert.equal(await check("Um, inbox", "Um, index"), false);
  voiceStateStore.useRoster(() => [...roster, name("Bzz")]);
  try {
    // No space follows the quoted name. Only the router knows where the wrapped address ends.
    assert.equal(await check('"Buzz"inbox', '"Bzz"inbox'), true);
    assert.equal(await check("Um, Buzz inbox", "Um, Bzz inbox"), false);
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: true });
    assert.equal(await check("Um, Buzz inbox", "Um, Bzz inbox"), true);
    assert.deepEqual(await readHeard(), before);
    assert.equal(cards.length, 0);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: false });
    voiceStateStore.useRoster(() => roster);
  }
});

test("an approved native Inbox rewrite cannot open the Inbox after its recipient leaves the roster", async t => {
  const openCards = registry.voiceRouter!.openCards;
  t.after(openCards.connect("dashboard", true));
  openCards.report({ windowId: "dashboard", focused: true, cards: [] });
  const inboxWindows: string[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "voice_open_inbox") inboxWindows.push(event.windowId);
  }));

  const original = "Buzz inbox";
  const corrected = "Bzz inbox";
  voiceStateStore.useRoster(() => [...roster, name("Bzz")]);
  t.after(() => voiceStateStore.useRoster(() => roster));
  const approval = await post("/voice/listener/inbox-rewrite", { original, corrected }, token);
  assert.deepEqual(await approval.json(), { accepted: true });

  const stillAddressed = await speak(corrected, original);
  assert.equal(stillAddressed.accepted, true);
  assert.equal(stillAddressed.heard?.matchedName, "Bzz");
  assert.equal(stillAddressed.heard?.text, corrected);
  const beforeRemoval = cards.length;
  assert.ok(beforeRemoval > 0);
  voiceStateStore.useRoster(() => roster);

  const result = await speak(corrected, original);
  assert.equal(result.accepted, true);
  assert.equal(result.heard?.text, original);
  assert.equal(result.heard?.rule, "no-name");
  assert.match(voiceStateStore.state().transcript?.text ?? "", /Buzz inbox$/u);
  assert.deepEqual(inboxWindows, []);
  assert.equal(cards.length, beforeRemoval);
});

test("the native Inbox rewrite is checked again after waiting for editor focus", async t => {
  voiceStateStore.useRoster(() => [...roster, name("Bzz")]);
  t.after(() => voiceStateStore.useRoster(() => roster));
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: false }));
  const original = "Um, Buzz inbox";
  const corrected = "Um, Bzz inbox";
  const approval = await post("/voice/listener/inbox-rewrite", { original, corrected }, token);
  assert.deepEqual(await approval.json(), { accepted: true });

  t.mock.method(registry.voiceRouter!, "resolveDictation", async () => {
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_PREFIX_RECOVERY_FLAG, enabled: false });
    return undefined;
  });
  const result = await speak(corrected, original);
  assert.equal(result.accepted, true);
  assert.equal(result.heard?.text, original);
  assert.equal(result.heard?.rule, "no-name");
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
