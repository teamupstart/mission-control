import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { ServerEvent } from "../src/shared/types.ts";
import { VOICE_FORM_CAPTURE_HEADER, VOICE_FORM_CAPTURE_VERSION } from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { act, app, applyFeatureFlagIntent, cards, listenerId, post, queued, readHeard, registry, token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";
import { put } from "./helpers/voice-question.ts";

// While a message counts down, the listener ends a phrase after half a second. A short breath after the
// wake word then splits one message into two phrases (docs/voice.md, "Wake word"). These run on the real
// clock, because the gap is measured on the listener's.
const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");
const { WAKE_PHRASE_HEARD_MS, WakePhrases } = await import("../src/server/voice/wake-phrases.ts");

const BREATH_MS = 700;
const config = async (body: unknown) => assert.equal((await put("/api/voice/config", body)).status, 200);
const flag = (enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(async () => {
  flag(true);
  await config({ wakeWordRequired: true, wakeWord: "Houston", separatorWord: "bagel", showTranscript: true, endOfSpeechMs: 2000,
    cancelWindow: { enabled: true, seconds: 30 } });
  registry.voiceRouter!.heard.clear();
});
afterEach(async () => {
  flag(true);
  await config({ wakeWordRequired: false, endOfSpeechMs: 2000 });
  flag(false);
});

const revision = () => encodeURIComponent(voiceStateStore.directive().revision);

/** One phrase, reported as the Mac listener reports it: its start, its live words, then its transcript. */
function phrase({ id = randomUUID() as string, onset = voiceHostTimeUs() } = {}) {
  const speech = (body: object) => post(`/voice/listener/speech?revision=${revision()}`, { ...body, speechStartUs: onset }, token);
  const transcript = (body: object) => post(`/voice/listener/transcript?revision=${revision()}`, { ...body, onset }, token);
  return {
    id, onset,
    start: async () => { await speech({ phase: "start" }); await transcript({ phase: "audio" }); },
    live: async (text: string) => { await transcript({ phase: "words", text }); await speech({ phase: "focus" }); await speech({ phase: "preview", text }); },
    /** It ended with no words in it. */
    finish: () => speech({ phase: "finish" }),
    async final(text: string) {
      const end = voiceHostTimeUs();
      // The last word ends as the phrase is posted, so the next phrase's gap is measured from here.
      const spoken = text.split(/\s+/u);
      const step = (end - onset) / 1000 / spoken.length;
      const words = spoken.map((word, i) => ({ text: word, startMs: 100 + step * i, endMs: 100 + step * (i + 1) }));
      const response = await app.request(utterancePath(), { method: "POST", headers: {
        host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
        "x-voice-capture-start-host-us": String(onset - 100_000), "x-voice-speech-start-host-us": String(onset),
        "x-voice-capture-end-host-ms": String(Math.ceil(end / 1000)),
      }, body: JSON.stringify({ id, text, words, backend: "fluidaudio", capturedAt: Date.now() }) });
      return await response.json() as { accepted: boolean };
    },
  };
}

async function say(text: string, options: { id?: string } = {}) {
  const spoken = phrase(options);
  await spoken.start();
  await spoken.live(text);
  assert.deepEqual(await spoken.final(text), { accepted: true });
  return spoken;
}

/** A message to Will that counts down through the whole test, so the listener ends phrases early. */
async function countdown() {
  await say("Houston, Will, run the tests");
  assert.equal(voiceStateStore.directive().endOfSpeechMs, 500);
  registry.voiceRouter!.heard.clear();
  cards.length = 0;
}

const pending = () => registry.voiceRouter!.activeCards().map(card => [card.state, card.parts[0]?.target?.name, card.parts[0]?.text]);
const WILL = ["pending", "Will", "run the tests"];
const rows = async () => (await readHeard()).map(row => [row.text, row.rule, row.detail]);
const NO_MESSAGE = "Not sent. Say a message after the name.";

function dashboard(t: TestContext, target?: string) {
  const windowId = randomUUID();
  const open = registry.voiceRouter!.openCards;
  const body: { windowId: string; focused: boolean; cards: []; dictationTarget?: string } =
    { windowId, focused: true, cards: [], ...(target && { dictationTarget: target }) };
  t.after(open.connect(windowId, true));
  assert.ok(open.report(body));
  t.after(registry.subscribe(event => {
    if (event.type === "voice_confirm_focus" && event.windowId === windowId) open.report(body, { confirmed: event.sequence });
  }));
  /** The caret moves to another field, or to none. */
  return (next?: string) => {
    if (next) body.dictationTarget = next;
    else delete body.dictationTarget;
    assert.ok(open.report(body));
  };
}

function watch(t: TestContext) {
  const events: ServerEvent[] = [];
  t.after(registry.subscribe(event => { events.push(event); }));
  return {
    captures: () => events.flatMap(event => event.type === "voice_dictation" ? [event.capture] : []),
    typed: () => events.flatMap(event => event.type === "voice_dictation" ? [event.text] : []),
    shown: () => events.flatMap(event => event.type === "voice_state" && event.state.transcript ? [event.state.transcript.text] : []),
    cards: () => events.flatMap(event => event.type === "voice_card" ? [event.card] : []),
  };
}

for (const [first, second, text] of [
  ["Houston.", "Steve, check the build", "Steve, check the build"],
  ["Um, Houston, Steve.", "Check the build", "Steve. Check the build"],
] as const) {
  test(`during a countdown, "${first}", a short breath, then "${second}" is one message`, async t => {
    dashboard(t);
    await countdown();
    const seen = watch(t);
    await say(first);
    assert.deepEqual(pending(), [WILL]);
    assert.deepEqual(await rows(), []);
    await wait(BREATH_MS);
    const next = phrase();
    await next.start();
    await next.live(second.split(" ")[0]!);
    assert.match(seen.shown().at(-1) ?? "", new RegExp(second.split(" ")[0]!, "u"), "its live words show at once");
    assert.deepEqual(await next.final(second), { accepted: true });
    assert.deepEqual(pending().map(([state, name, said]) => [state, name, said?.toLowerCase()]), [WILL, ["pending", "Steve", "check the build"]]);
    assert.deepEqual((await readHeard()).map(row => [row.id, row.text]), [[next.id, text]]);
    // The name was shown with its own phrase, so it is not shown twice.
    assert.ok(seen.shown().every(shown => (shown.match(/steve/giu)?.length ?? 0) <= 1), JSON.stringify(seen.shown()));
    assert.ok(seen.shown().every(shown => !/houston/iu.test(shown)));
  });
}

test("the next phrase can start before the first one is transcribed", async t => {
  dashboard(t);
  await countdown();
  const first = phrase();
  await first.start();
  await wait(50);
  const lastWord = voiceHostTimeUs();
  await wait(BREATH_MS);
  const next = phrase();
  await next.start();
  // Its words so far say nothing on their own: the wake word is still being transcribed.
  await next.live("Steve,");
  const body = { id: first.id, text: "Houston.", words: [{ text: "Houston.", startMs: 100, endMs: 100 + (lastWord - first.onset) / 1000 }],
    backend: "fluidaudio", capturedAt: Date.now() };
  await app.request(utterancePath(), { method: "POST", headers: { host: "localhost", "content-type": "application/json", "x-harness-token": token,
    "x-voice-listener-id": listenerId, "x-voice-capture-start-host-us": String(first.onset - 100_000), "x-voice-speech-start-host-us": String(first.onset),
    "x-voice-capture-end-host-ms": String(Math.ceil(lastWord / 1000) + 500) }, body: JSON.stringify(body) });
  const seen = watch(t);
  await next.live("Steve, check the");
  assert.match(seen.shown().at(-1)!, /Steve, check the$/u);
  await next.final("Steve, check the build");
  assert.deepEqual(pending(), [WILL, ["pending", "Steve", "check the build"]]);
});

test("a message can take more than one breath, and a sound without words does not use one up", async t => {
  dashboard(t);
  await countdown();
  await say("Houston");
  const cough = phrase();
  await cough.start();
  await cough.finish();
  await wait(300);
  await say("Steve");
  assert.deepEqual(await rows(), []);
  await wait(BREATH_MS);
  await say("check the build bagel Will, stop the server");
  assert.deepEqual(pending(), [WILL, ["pending", "Steve", "check the build"], ["pending", "Will", "stop the server"]]);
  const [will, steve] = (await readHeard()).map(row => row.time);
  assert.ok(will! - steve! > BREATH_MS, "the second message is timed from where it was said, not from the wake word");
});

test("with a text field focused, both breaths are typed together", async t => {
  dashboard(t);
  await countdown();
  dashboard(t, randomUUID());
  const seen = watch(t);
  await say("Houston, Steve,");
  assert.equal(seen.typed().at(-1), "Steve,", "the name stays in the field until the rest arrives");
  await wait(BREATH_MS);
  const next = phrase();
  await next.start();
  await next.live("check the");
  assert.equal(seen.typed().at(-1), "Steve, check the");
  await next.final("check the build");
  assert.equal(seen.typed().at(-1), "Steve, check the build");
  assert.equal(new Set(seen.captures()).size, 1, "the rest replaces the name where it stands");
  assert.deepEqual(pending(), [WILL]);
});

for (const [follows, last] of [[false, "Steve,"], [true, "Steve, check the build"]] as const) {
  test(`a name said into a text field that then loses focus is never sent${follows ? ", nor is the rest" : ""}`, async t => {
    await config({ endOfSpeechMs: 1000 });
    dashboard(t);
    await countdown();
    const focus = dashboard(t, randomUUID());
    const seen = watch(t);
    await say("Houston, Steve,");
    focus();
    await wait(300);
    if (follows) {
      const next = phrase();
      await next.start();
      assert.deepEqual(await next.final("check the build"), { accepted: true });
    } else await wait(1200);
    assert.equal(seen.typed().at(-1), last, "it is typed for the field that heard it");
    assert.ok(!seen.typed().includes(""), "and never taken out");
    assert.deepEqual(seen.cards(), []);
    assert.deepEqual([pending(), await rows()], [[WILL], []]);
  });
}

test("when the caret moves to another field during the breath, the whole message is typed there", async t => {
  dashboard(t);
  await countdown();
  const [first, second] = [randomUUID(), randomUUID()];
  const focus = dashboard(t, first);
  const fields = new Map<string, string>();
  t.after(registry.subscribe(event => { if (event.type === "voice_dictation") fields.set(event.target, event.text); }));
  await say("Houston, Steve,");
  assert.deepEqual([...fields], [[first, "Steve,"]]);
  focus(second);
  await wait(300);
  const next = phrase();
  await next.start();
  await next.live("check the");
  assert.deepEqual([...fields], [[first, ""], [second, "Steve, check the"]]);
  await next.final("check the build");
  assert.deepEqual([...fields], [[first, ""], [second, "Steve, check the build"]]);
  assert.deepEqual([pending(), await rows()], [[WILL], []]);
});

test("a name kept in a text field leaves it when the capture ends", async t => {
  t.after(() => config({ muted: false }));
  dashboard(t);
  await countdown();
  dashboard(t, randomUUID());
  const seen = watch(t);
  await say("Houston, Steve,");
  assert.equal(seen.typed().at(-1), "Steve,");
  await config({ muted: true });
  assert.equal(seen.typed().at(-1), "");
});

for (const [what, stop] of [
  ["the microphone changes", () => config({ inputDevice: "system-default" })],
  ["the switch is turned off", () => config({ wakeWordRequired: false })],
] as const) {
  test(`a kept phrase is dropped when ${what} while the text field is looked up`, async t => {
    t.after(() => config({ inputDevice: "built-in" }));
    await config({ endOfSpeechMs: 800, inputDevice: "built-in" });
    dashboard(t);
    await countdown();
    const seen = watch(t);
    await say("Houston, Steve");
    const lookup = t.mock.method(registry.voiceRouter!, "resolveDictation", async () => {
      await stop();
      return { windowId: randomUUID(), target: randomUUID() };
    }, { times: 1 });
    await wait(1400);
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual([seen.typed(), await rows()], [[], []]);
    assert.deepEqual(seen.cards().filter(card => card.reason === "not-sent"), []);
  });
}

test("a kept phrase does not join speech from a later capture", () => {
  let grant = "first";
  const ended: string[] = [];
  const phrases = new WakePhrases({ nowUs: () => 0, setTimer: () => 0, clearTimer: () => {}, capturing: asked => asked === grant });
  const utterance = { id: "kept", text: "Houston, Steve", words: [], capturedAt: 0, backend: "fluidaudio" as const };
  assert.ok(phrases.keepFinished({ utterance, startUs: 0, onsetUs: 0, lead: "Steve", grant, afterUs: 0, deadlineUs: 2_000_000,
    finish: async () => { ended.push("finish"); }, discard: () => { ended.push("discard"); } }, 0));
  phrases.start("cough", 500_000, 0);
  assert.equal(phrases.continues("cough")?.lead, "Steve");
  // A spoken reply ends the capture during the cough, and listening resumes under another grant.
  grant = "second";
  phrases.captureChanged();
  assert.deepEqual(ended, [], "its own words could still arrive");
  phrases.finish("cough", 0);
  assert.deepEqual(ended, ["discard"]);
  phrases.start("later", 1_000_000, 0);
  assert.equal(phrases.continues("later"), undefined);
  assert.equal(phrases.take("later", 1_000_000, "later", 0), undefined);
});

test("the indicator stays lit while a phrase waits for the rest, and goes out when it stops waiting", async t => {
  t.after(() => config({ inputDevice: "built-in" }));
  await config({ endOfSpeechMs: 800, inputDevice: "built-in" });
  dashboard(t);
  await countdown();
  const lit = () => voiceStateStore.state().wakeWord?.heard;
  const published: (boolean | undefined)[] = [];
  t.after(voiceStateStore.onChange(state => { if (state.wakeWord?.heard !== published.at(-1)) published.push(state.wakeWord?.heard); }));
  assert.equal(lit(), false);
  await say("Houston");
  assert.equal(lit(), true, "the rest needs no word");
  await wait(300);
  const next = phrase();
  await next.start();
  assert.equal(lit(), true);
  await next.final("Steve, check the build");
  assert.deepEqual([lit(), published], [false, [true, false]], "one message lights it once");

  published.length = 0;
  await say("Houston");
  await wait(1300);
  assert.deepEqual(published, [true, false], "nothing followed");

  published.length = 0;
  await say("Houston");
  // Another microphone ends the capture while voice goes on listening.
  await config({ inputDevice: "system-default" });
  assert.deepEqual([voiceStateStore.state().mode, lit(), published.at(-1)], ["listening", false, false]);
});

test("the phrase that follows a kept one lights the indicator for its own time, not until it ends", () => {
  let nowMs = 0;
  const phrases = new WakePhrases({ nowUs: () => nowMs * 1000, setTimer: () => 0, clearTimer: () => {}, capturing: () => true });
  const utterance = { id: "kept", text: "Houston", words: [], capturedAt: 0, backend: "fluidaudio" as const };
  assert.ok(phrases.keepFinished({ utterance, startUs: 0, onsetUs: 0, lead: "", grant: "grant", afterUs: 0, deadlineUs: 2_000_000,
    finish: async () => {}, discard: () => {} }, 0));
  nowMs = 1000;
  phrases.start("rest", 1_000_000, nowMs);
  // It is spoken well past the time the kept phrase would have waited.
  nowMs = 5000;
  assert.equal(phrases.heardUntil(nowMs), 1000 + WAKE_PHRASE_HEARD_MS);
  nowMs = 1000 + WAKE_PHRASE_HEARD_MS;
  assert.equal(phrases.heardUntil(nowMs), null, "its end never arrived");
});

test("when time runs out the kept phrase ends as it does without a countdown", async t => {
  await config({ endOfSpeechMs: 800 });
  dashboard(t);
  await countdown();
  const seen = watch(t);
  await say("Houston");
  await wait(1300);
  assert.deepEqual([seen.cards(), await rows()], [[], []], "the word alone does nothing");
  await say("Steve, check the build");
  assert.deepEqual([seen.cards(), await rows()], [[], []], "and the next phrase needs it again");

  await say("Houston, Steve");
  assert.deepEqual(seen.cards(), []);
  await wait(1300);
  assert.deepEqual(seen.cards().map(card => card.detail), [NO_MESSAGE]);
  assert.deepEqual((await readHeard()).map(row => [row.text, row.detail]), [["Steve", NO_MESSAGE]]);
  await say("check the build");
  assert.equal(seen.cards().length, 1);
  assert.deepEqual(pending(), [WILL]);
});

test("a phrase that starts after the End-of-speech delay ends the wait and is judged alone", async t => {
  await config({ endOfSpeechMs: 800 });
  dashboard(t);
  await countdown();
  await say("Houston, Steve");
  await wait(850);
  // Inside the allowance for a report in transit, but spoken too late.
  await say("check the build");
  await wait(50);
  assert.deepEqual((await readHeard()).map(row => row.detail), [NO_MESSAGE]);
  assert.deepEqual(pending(), [WILL]);
});

test("a second phrase with its own wake word is a message of its own", async t => {
  dashboard(t);
  await countdown();
  await say("Houston, Steve");
  await wait(300);
  await say("Houston, Will, stop the server");
  assert.deepEqual(pending(), [WILL, ["pending", "Will", "stop the server"]]);
  assert.deepEqual((await readHeard()).toReversed().map(row => row.text), ["Steve", "Will, stop the server"]);
  assert.equal((await readHeard())[1]?.detail, NO_MESSAGE);
});

for (const field of [false, true]) {
  test(`"Houston", a breath, then "cancel" stops the countdown${field ? " with a text field focused" : ""}`, async t => {
    dashboard(t);
    await config({ cancelWindow: { enabled: true, seconds: 1 } });
    await say("Houston, Will, run the tests");
    if (field) dashboard(t, randomUUID());
    await say("Houston");
    await wait(300);
    const next = phrase();
    await next.start();
    await next.live("can");
    // The countdown passes while the word is being said: the second phrase holds it open.
    await wait(1200);
    assert.deepEqual(pending(), [WILL]);
    await next.final("Cancel.");
    assert.deepEqual(pending(), []);
    assert.equal(cards.at(-1)?.state, "cancelled");
    assert.deepEqual(queued("Will"), []);
  });
}

for (const [what, stop] of [
  ["voice is muted", () => config({ muted: true })],
  ["the switch is turned off", () => config({ wakeWordRequired: false })],
  ["the flag is turned off", async () => flag(false)],
  ["Push-to-talk is chosen", () => config({ listeningMode: "push-to-talk" })],
  ["another input reopens the microphone", () => config({ inputDevice: "system-default" })],
  ["the listener changes", async () => {
    voiceStateStore.reset();
    await app.request("/voice/listener/hello", { method: "POST", headers: { host: "localhost", "content-type": "application/json", "x-harness-token": token,
      "x-voice-listener-id": randomUUID() }, body: JSON.stringify({ backend: "fluidaudio", version: "4.1", devices: [], microphone: "granted", modelLoaded: true }) });
  }],
] as const) {
  test(`a kept phrase is dropped with no trace when ${what}`, async t => {
    t.after(() => config({ muted: false, listeningMode: "always-on", inputDevice: "built-in" }));
    await config({ endOfSpeechMs: 800, inputDevice: "built-in" });
    dashboard(t);
    await countdown();
    const seen = watch(t);
    await say("Houston, Steve");
    await stop();
    await wait(1300);
    assert.deepEqual(seen.cards().filter(card => card.reason === "not-sent"), []);
    assert.deepEqual((await readHeard()).filter(row => row.text.includes("Steve")), []);
  });
}

test("a retry of either phrase does nothing more", async t => {
  dashboard(t);
  await countdown();
  const first = await say("Houston");
  assert.deepEqual(await phrase(first).final("Houston"), { accepted: true });
  await wait(300);
  const next = await say("Steve, check the build");
  const settled = pending();
  assert.equal(settled.length, 2);
  for (const [spoken, text] of [[first, "Houston"], [next, "Steve, check the build"]] as const) {
    assert.deepEqual(await phrase(spoken).final(text), { accepted: true });
  }
  assert.deepEqual(pending(), settled);
  assert.equal((await readHeard()).length, 1);
  assert.equal((await act(next.id, "send-now")).status, 200);
  assert.equal(queued("Steve").length, 1);
});

test("a second phrase the daemon refused is retried whole", async t => {
  dashboard(t);
  await countdown();
  await say("Houston");
  await wait(300);
  const next = phrase();
  await next.start();
  const accept = t.mock.method(registry.voiceRouter!, "accept", async () => false, { times: 1 });
  assert.deepEqual(await next.final("Steve, check the build"), { accepted: false });
  accept.mock.restore();
  assert.deepEqual(await next.final("Steve, check the build"), { accepted: true });
  assert.deepEqual(pending(), [WILL, ["pending", "Steve", "check the build"]]);
});

test("without a countdown the listener waits out the whole delay itself, so nothing is kept", async t => {
  dashboard(t);
  const seen = watch(t);
  await say("Houston, Steve");
  assert.deepEqual(seen.cards().map(card => card.detail), [NO_MESSAGE], "said at once");
  await say("Houston");
  await say("Steve, check the build");
  assert.deepEqual(pending(), []);
  assert.equal((await readHeard()).length, 1);
});

test("a name that answers an open \"Who is this for?\" card answers it, and is not kept", async t => {
  dashboard(t);
  await countdown();
  await say("Houston, we should paint the kitchen");
  await say("Houston, Steve");
  assert.deepEqual(pending(), [WILL, ["pending", "Steve", "we should paint the kitchen"]]);
});

test("a voice form sees the words after a breath as having had the wake word", async t => {
  const hello = (extra: Record<string, string>) => app.request("/voice/listener/hello", { method: "POST", headers: { host: "localhost",
    "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId, ...extra },
    body: JSON.stringify({ backend: "fluidaudio", version: "4.3", devices: [], microphone: "granted", modelLoaded: true }) });
  assert.equal((await hello({ [VOICE_FORM_CAPTURE_HEADER]: VOICE_FORM_CAPTURE_VERSION })).status, 200);
  t.after(() => hello({}));
  const heard: [string | undefined, string | undefined][] = [];
  t.after(voiceStateStore.subscribeFormCapture(update => { if (update.phase === "words") heard.push([update.wake, update.text]); }));
  dashboard(t);
  await countdown();
  const served = await app.request("/voice/listener/directive", { headers: { host: "localhost", "x-harness-token": token, "x-voice-listener-id": listenerId } });
  const { stream } = (await served.json()).formCapture;
  const report = async (onsetUs: number, text: string) => {
    for (const body of [{ phase: "start", sequence: 1, atUs: onsetUs }, { phase: "words", sequence: 2, atUs: voiceHostTimeUs(), text }]) {
      const response = await post(`/voice/listener/form-activity?revision=${revision()}`, { stream, onsetUs, ...body }, token);
      assert.deepEqual(await response.json(), { accepted: true });
    }
  };
  await say("Houston, Steve,");
  await wait(BREATH_MS);
  const next = phrase();
  await next.start();
  // The form's own detector places the start slightly apart.
  await wait(50);
  await report(next.onset + 30_000, "check the");
  assert.deepEqual(heard, [["heard", "Steve, check the"]]);
  await next.final("check the build");
  await wait(600);
  const later = phrase();
  await later.start();
  await report(later.onset, "Steve, check the");
  assert.deepEqual(heard.at(-1), ["none", "Steve, check the"], "the phrase after the message needs the word again");
});
