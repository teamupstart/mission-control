import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { ServerEvent } from "../src/shared/types.ts";
import type { VoiceState } from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { act, app, applyFeatureFlagIntent, cards, home, interrupts, listenerId, model, name, post, queued, readHeard, registry, roster,
  token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";
import { put, question, show } from "./helpers/voice-question.ts";

// These resolve the state home, which the helper above sets.
const { openDb } = await import("../src/server/db.ts");
const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");

// Always-on listening with a wake word (docs/voice.md, "Wake word"), through the listener's real routes.
// The proof: with nothing waiting for the operator, speech without the word leaves no trace anywhere.

const LONG_TALK = "So we were saying that the whole plan for the weekend is to drive up the coast and then";
const PHRASES = {
  "a named message": "Steve, check the build",
  "a stop command": "Steve, stop",
  "unnamed speech": "We should paint the kitchen this weekend",
  "a resend": "send that to Luna",
  "a conversation start": "talk to Steve",
  "a focus command for nobody running": "focus Orion",
  "a name two agents share": "Juno, check the build",
  "two messages with the separator word": "Steve, check the build bagel Will, run the tests",
  "a word that starts like the wake word": "History, Steve, check the build",
  "another word that starts like it": "Host Steve, check the build",
  "the wake word after a long sentence": `${LONG_TALK} Houston, Steve, check the build`,
  "the wake word as the fourth word": "Please go tell Houston, Steve, check the build",
} as const;

for (const target of [name("Luna"), { ...name("Juno"), key: "task:Juno-1", sessionId: "sdk:Juno-1" }, { ...name("Juno"), key: "task:Juno-2", sessionId: "sdk:Juno-2" }]) {
  roster.push(target);
  registry.registerSdkSession({ id: target.sessionId!, agent: "claude", name: target.name, cwd: home, agentSessionId: target.key });
}

const flag = (id: string, enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok);
const config = async (body: unknown) => assert.equal((await put("/api/voice/config", body)).status, 200);
const logged = () => (openDb().prepare("SELECT count(*) AS n FROM voice_heard_log").get() as { n: number }).n;
const messages = () => [...new Set(roster.map(target => target.sessionId!))].flatMap(id =>
  registry.getSession(id)!.pendingTurns.map(turn => [id, turn.text]));
const decide = model.decide;

beforeEach(async () => {
  flag(VOICE_WAKE_WORD_FLAG, true);
  await config({ wakeWordRequired: true, wakeWord: "Houston", separatorWord: "bagel", showTranscript: true });
  openDb().exec("DELETE FROM voice_heard_log");
  registry.voiceRouter!.heard.clear();
  interrupts.length = 0;
});
afterEach(async () => {
  model.decide = decide;
  flag(VOICE_WAKE_WORD_FLAG, true);
  await config({ wakeWordRequired: false, wakeWord: "Houston" });
  flag(VOICE_WAKE_WORD_FLAG, false);
});

const transcriptWords = (text: string) => text.split(/\s+/u).map((word, i) => ({ text: word, startMs: 300 * i, endMs: 300 * i + 250 }));

/** One Always-on phrase, reported the way the native listener reports it: onset, live words, then the final. */
async function speak(text: string, { live = text, id = randomUUID() as string, limit = false, final = true, onset = voiceHostTimeUs() } = {}) {
  const speech = (body: object) => post(`/voice/listener/speech?revision=${encodeURIComponent(voiceStateStore.directive().revision)}`, { ...body, speechStartUs: onset }, token);
  const transcript = (body: object) =>
    post(`/voice/listener/transcript?revision=${encodeURIComponent(voiceStateStore.directive().revision)}`, { ...body, onset }, token);
  await speech({ phase: "start" });
  await transcript({ phase: "audio" });
  const heard = live.split(" ");
  const accepted: boolean[] = [];
  for (let count = 1; count <= heard.length; count++) {
    // The listener reports only the end of a long phrase, and focus checks carry no words.
    accepted.push((await (await transcript({ phase: "words", text: heard.slice(0, count).slice(-100).join(" ") })).json()).accepted);
    if (count === 1) await speech({ phase: "focus" });
    await speech({ phase: "preview", text: heard.slice(0, count).join(" ") });
  }
  if (limit) await speech({ phase: "capture-limit" });
  if (!final || limit) return { accepted, id, onset, result: undefined };
  const response = await app.request(utterancePath(), { method: "POST", headers: {
    host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
    "x-voice-capture-start-host-us": String(onset), "x-voice-speech-start-host-us": String(onset),
    "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
  }, body: JSON.stringify({ id, text, words: transcriptWords(text), backend: "fluidaudio", capturedAt: Date.now() }) });
  const result = await response.json() as { accepted: boolean };
  await speech({ phase: "finish" });
  return { accepted, id, onset, result };
}

/** Every event and voice state published from here on, and every other way speech could leave a trace. */
function watch(t: TestContext) {
  const events: ServerEvent[] = [];
  const states: VoiceState[] = [];
  const questions: unknown[] = [];
  const consoleLines: string[] = [];
  t.after(registry.subscribe(event => {
    // The daemon asks the dashboard which field is focused. The answer changes nothing on screen.
    // The fleet's counts are rolled up on their own timer.
    if (event.type === "voice_dictation_probe" || event.type === "voice_confirm_focus" || event.type === "line_summary") return;
    if (event.type === "voice_state") states.push(event.state);
    events.push(event);
  }));
  model.decide = asked => { questions.push(asked); return decide(asked); };
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { consoleLines.push(args.join(" ")); });
  }
  const before = { rows: logged(), messages: messages(), interrupts: interrupts.length };
  return {
    events, states, questions,
    typed: () => events.flatMap(event => event.type === "voice_dictation" ? [event.text] : []),
    shown: () => states.flatMap(state => state.transcript ? [state.transcript] : []),
    async nothing(context: string) {
      assert.deepEqual(events, [], context + ": published an event or a state");
      assert.deepEqual(questions, [], context + ": asked the model");
      assert.deepEqual(await readHeard(), [], context + ": listed in Recently heard");
      assert.equal(logged(), before.rows, context + ": logged");
      assert.deepEqual(messages(), before.messages, context + ": queued a message");
      assert.equal(interrupts.length, before.interrupts, context + ": interrupted an agent");
      assert.deepEqual(registry.voiceRouter!.activeCards(), [], context + ": left a card open");
      assert.deepEqual(consoleLines, [], context + ": wrote to the console");
    },
  };
}

/** Focus a dashboard window, with a text field in it if `target` is given. */
function dashboard(t: TestContext, report: { target?: string; formTargets?: ("dispatch" | "settings")[] } = {}) {
  const windowId = randomUUID();
  const open = registry.voiceRouter!.openCards;
  const body = { windowId, focused: true, cards: [], ...(report.formTargets && { formTargets: report.formTargets }),
    ...(report.target && { dictationTarget: report.target }) };
  t.after(open.connect(windowId, true));
  assert.ok(open.report(body));
  t.after(registry.subscribe(event => {
    if (event.type === "voice_confirm_focus" && event.windowId === windowId) open.report(body, { confirmed: event.sequence });
  }));
  return windowId;
}

const everywhere = [["with no text field", false], ["with a text field focused", true]] as const;
const recovery = [["prefix recovery and card fill off", false], ["prefix recovery and card fill on", true]] as const;

for (const [where, field] of everywhere) {
  for (const [flags, on] of recovery) {
    for (const [title, text] of Object.entries(PHRASES)) {
      test(`without the wake word, ${title} leaves no trace ${where}, ${flags}`, async t => {
        flag("voice-prefix-recovery", on);
        flag("voice-card-fill", on);
        dashboard(t, field ? { target: randomUUID() } : {});
        const seen = watch(t);
        const { accepted, result, id, onset } = await speak(text);
        // Accepted, so the listener neither stops decoding nor posts the phrase again.
        assert.ok(accepted.every(Boolean));
        assert.deepEqual(result, { accepted: true });
        await speak(text, { id, onset });
        await seen.nothing(title);
      });
    }
  }

  test(`without the wake word, talk past the capture limit and speech around a spoken reply leave no trace ${where}`, async t => {
    dashboard(t, field ? { target: randomUUID() } : {});
    const seen = watch(t);
    await speak(`${LONG_TALK} Steve, check the build`, { limit: true });
    await seen.nothing("capture limit");
    const classify = t.mock.method(voiceStateStore, "classifyUtterance", () => ({ kind: "while-speaking" as const }));
    await speak("Steve, check the build");
    await seen.nothing("while speaking");
    classify.mock.mockImplementation(() => ({ kind: "cut-off" as const }) as never);
    const { result } = await speak("Steve, check the build");
    assert.deepEqual(result, { accepted: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await readHeard(), []);
    assert.equal(logged(), 0);
    assert.deepEqual(seen.events, []);
  });
}

// The control: each phrase does something once the word is in front, so the silence above is the gate's.
const pendingParts = () => registry.voiceRouter!.activeCards().flatMap(card => card.parts.map(part => [card.state, part.target?.name, part.text]));
for (const [title, text] of Object.entries(PHRASES)) {
  test(`with the wake word, ${title} acts`, async t => {
    dashboard(t);
    const seen = watch(t);
    assert.deepEqual((await speak(`Houston, ${text}`)).result, { accepted: true });
    const rows = await readHeard();
    assert.ok(rows.length > 0, "listed in Recently heard");
    assert.ok(rows.every(row => !row.text.startsWith("Houston")), "without the word itself");
    assert.ok(seen.shown().some(transcript => transcript.text), "shown live");
    assert.ok(seen.shown().every(transcript => !transcript.text.startsWith("Houston")), "from the word after it");
  });
}

test("with the wake word, messages reach the agents they name and nobody else", async t => {
  dashboard(t);
  await speak("Houston, Steve, check the build");
  assert.deepEqual(pendingParts(), [["pending", "Steve", "check the build"]]);
  assert.equal((await act(cards.at(-1)!.id, "send-now")).status, 200);
  assert.equal(queued("Steve").length, 1);
  assert.match(queued("Steve")[0]!, /check the build/u);
  assert.doesNotMatch(queued("Steve")[0]!, /houston/iu);

  await speak("Okay Hewston, Steve, check the build bagel Houston, Will, run the tests");
  assert.deepEqual(pendingParts(), [["pending", "Steve", "check the build"], ["pending", "Will", "run the tests"]]);
  registry.voiceRouter!.reset();
  await speak("Houston, focus Orion");
  assert.equal((await readHeard())[0]?.text, "focus Orion");
  await speak("Houston, we should paint the kitchen");
  assert.deepEqual(registry.voiceRouter!.activeCards().map(card => card.state), ["unsure"]);
});

test("the wake word alone, or with only a filler after it, does nothing", async t => {
  for (const target of [undefined, randomUUID()]) {
    dashboard(t, { target });
    const seen = watch(t);
    for (const text of ["Houston", "Um, Houston.", "Houston, um", "Houston Houston"]) {
      assert.deepEqual((await speak(text)).result, { accepted: true });
      assert.deepEqual(await readHeard(), [], text);
      assert.equal(logged(), 0, text);
      assert.deepEqual(registry.voiceRouter!.activeCards(), [], text);
      // A filler can show as it is spoken, and is taken back.
      const typed = seen.events.flatMap(event => event.type === "voice_dictation" ? [event] : []);
      assert.ok(typed.every(event => event.interim || !event.text), text);
      assert.equal(typed.at(-1)?.text ?? "", "", text);
    }
  }
});

test("a focused text field takes everything after the wake word, even when it opens with an agent's name", async t => {
  const target = randomUUID();
  dashboard(t, { target });
  const seen = watch(t);
  await speak("Houston, Steve, check the build");
  const typed = seen.events.flatMap(event => event.type === "voice_dictation" ? [[event.interim === true, event.text]] : []);
  assert.deepEqual(typed.at(-1), [false, "Steve, check the build"]);
  assert.ok(typed.length > 1 && typed.slice(0, -1).every(([interim]) => interim), "previews as it is spoken");
  assert.ok(typed.every(([, text]) => !/houston/iu.test(String(text))));
  assert.deepEqual(registry.voiceRouter!.activeCards(), []);
  assert.deepEqual(await readHeard(), []);
});

test("previews are taken back when the finished phrase lost the wake word, and the row says so", async t => {
  dashboard(t, { target: randomUUID() });
  const seen = watch(t);
  await speak("Steve, check the build", { live: "Houston, Steve, check the build" });
  const typed = seen.events.flatMap(event => event.type === "voice_dictation" ? [event] : []);
  assert.ok(typed.length > 0);
  assert.equal(typed.at(-1)?.text, "");
  assert.deepEqual((await readHeard()).map(row => [row.text, row.rule, row.outcome]), [["Steve, check the build", "wake-word-unconfirmed", "ignored"]]);
  assert.deepEqual(messages(), []);
});

test("a near miss of the wake word is listed as heard, does nothing else, and can be sent on without the near miss", async t => {
  dashboard(t);
  const seen = watch(t);
  await speak("Mouston, Steve, check the build");
  assert.deepEqual((await readHeard()).map(row => [row.text, row.rule, row.outcome]), [["Mouston, Steve, check the build", "near-wake-word", "ignored"]]);
  assert.deepEqual(registry.voiceRouter!.activeCards(), []);
  assert.deepEqual(seen.shown(), []);
  await speak("Houston, send that to Luna");
  assert.deepEqual(pendingParts(), [["pending", "Luna", "Steve, check the build"]]);
});

test("a long phrase stays open once the word was heard, and its last hundred words cannot open one", async t => {
  dashboard(t);
  const seen = watch(t);
  const talk = Array.from({ length: 110 }, (_, i) => "word" + i).join(" ");
  // Word 100 and later are reported by the last hundred words, whose first three are the middle of the phrase.
  await speak(`word word word word word word word word Houston ${talk}`, { final: false });
  assert.deepEqual(seen.events, []);
  await speak(`Houston ${talk}`, { final: false });
  assert.equal(seen.shown().at(-1)?.text.split(" ").at(-1), "word109");
});

test("a countdown that retimes the listener mid-phrase does not close the phrase", async t => {
  dashboard(t);
  const seen = watch(t);
  const onset = voiceHostTimeUs();
  await speak("Houston, Will,", { final: false, onset });
  await config({ endOfSpeechMs: 1500 });
  t.after(() => config({ endOfSpeechMs: 2000 }));
  // The next words lost the wake word, as a longer decode can.
  const revision = encodeURIComponent(voiceStateStore.directive().revision);
  assert.deepEqual(await (await post(`/voice/listener/transcript?revision=${revision}`, { phase: "words", text: "Will, run", onset }, token)).json(), { accepted: true });
  assert.equal(seen.shown().at(-1)?.text, "Will, run");
});

test("a phrase that finishes too late to act on still takes its typed words back", async t => {
  dashboard(t, { target: randomUUID() });
  const seen = watch(t);
  const onset = voiceHostTimeUs();
  await speak("Houston, Will, run", { final: false, onset });
  assert.notEqual(seen.typed().at(-1), "", "the live words were typed");
  // The final arrives past the retry window, and without the wake word.
  const late = t.mock.method(registry.voiceRouter as unknown as { hostNowUs(): number }, "hostNowUs", () => voiceHostTimeUs() + 8 * 60_000_000);
  await speak("Will, run", { live: "Will", onset });
  late.mock.restore();
  assert.equal(seen.typed().at(-1), "");
  assert.deepEqual(messages(), []);
});

for (const [what, stop, resume] of [
  ["the switch", () => config({ wakeWordRequired: false }), () => config({ wakeWordRequired: true })],
  ["the flag", () => flag(VOICE_WAKE_WORD_FLAG, false), () => flag(VOICE_WAKE_WORD_FLAG, true)],
  ["listening", () => config({ muted: true }), () => config({ muted: false })],
] as const) {
  test(`turning ${what} off and on mid-phrase closes the phrase, and asking about the gate does not`, async t => {
    dashboard(t);
    const seen = watch(t);
    const onset = voiceHostTimeUs();
    await speak("Houston, Will,", { final: false, onset });
    const { revision } = voiceStateStore.directive();
    const open = () => voiceStateStore.hearWakeWord("Houston", listenerId, revision, onset);
    assert.equal(voiceStateStore.wakeWordGate(), "Houston");
    assert.equal(voiceStateStore.wakeWordGate("finished"), "Houston");
    assert.equal(open(), "Will,");
    // Nothing is said between the two changes, so only the changes themselves can close the phrase.
    await stop();
    await resume();
    assert.equal(open(), undefined);
    const shown = seen.shown().length;
    await post(`/voice/listener/transcript?revision=${encodeURIComponent(revision)}`, { phase: "words", text: "Will, run", onset }, token);
    assert.ok(!seen.shown().slice(shown).some(({ text }) => text.includes("run")));
  });
}

// During a call that mutes Always-on, the talk key still works while the listening mode stays Always-on.
for (const key of ["still down", "released", "withdrawn by the call ending"] as const) {
  test(`words from a held key over a spoken reply are kept without the wake word, key ${key}`, async t => {
    dashboard(t);
    t.mock.timers.enable({ apis: ["Date"], now: Math.floor(voiceHostTimeUs() / 1000) - 1000 });
    let reportedAtHostUs = 0;
    const shell = (body: object) => {
      reportedAtHostUs = Math.max(reportedAtHostUs + 1, Date.now() * 1000);
      return post("/voice/shell-report", { reportedAtHostUs, ...body }, token);
    };
    t.after(() => shell({ callActive: false, pushToTalk: false }));
    await shell({ callActive: true, pushToTalk: true });
    t.mock.timers.tick(2);
    const at = Date.now();
    const { revision, localHold } = voiceStateStore.directive();
    assert.equal(localHold, undefined, "daemon-directed, so its post carries no release");
    voiceStateStore.directiveServed(listenerId, voiceStateStore.directive());
    t.mock.timers.tick(2);
    if (key === "released") await shell({ callActive: true, pushToTalk: false, pushToTalkReleasedAtHostUs: Date.now() * 1000 });
    else if (key !== "still down") await shell({ callActive: false, pushToTalk: true });
    t.mock.method(voiceStateStore.speech, "captureConflict", () => "while-speaking" as const);
    const response = await app.request(utterancePath(revision), { method: "POST", headers: {
      host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
      "x-voice-capture-start-host-us": String((at - 1) * 1000), "x-voice-capture-end-host-ms": String(at),
    }, body: JSON.stringify({ id: randomUUID(), text: "Steve, check the build", words: [], backend: "fluidaudio", capturedAt: at }) });
    assert.deepEqual(await response.json(), { accepted: false });
    assert.deepEqual((await readHeard()).map(row => [row.text, row.rule]), [["Steve, check the build", "while-speaking"]]);
    assert.deepEqual(messages(), []);
  });
}

test("a message from a held key needs no wake word, and one that starts with it is not stripped", async t => {
  dashboard(t);
  t.mock.timers.enable({ apis: ["Date"], now: Math.floor(voiceHostTimeUs() / 1000) - 1000 });
  for (const text of ["Steve, check the build", "Houston, Steve, check the build"]) {
    const results = [];
    for (const wakeWordRequired of [true, false]) {
      await config({ wakeWordRequired });
      registry.voiceRouter!.reset();
      registry.voiceRouter!.heard.clear();
      const key = (pushToTalk: boolean, stamp: object = {}) =>
        post("/voice/shell-report", { reportedAtHostUs: Date.now() * 1000, callActive: true, pushToTalk, ...stamp }, token);
      t.mock.timers.tick(5);
      await key(true);
      t.mock.timers.tick(2);
      const at = Date.now();
      const { revision } = voiceStateStore.directive();
      voiceStateStore.directiveServed(listenerId, voiceStateStore.directive());
      t.mock.timers.tick(5);
      await key(false, { pushToTalkReleasedAtHostUs: Date.now() * 1000 });
      const response = await app.request(utterancePath(revision), { method: "POST", headers: {
        host: "localhost", "content-type": "application/json", "x-harness-token": token, "x-voice-listener-id": listenerId,
        "x-voice-capture-start-host-us": String(at * 1000), "x-voice-capture-end-host-ms": String(at + 1),
      }, body: JSON.stringify({ id: randomUUID(), text, words: [], backend: "fluidaudio", capturedAt: at }) });
      results.push({ body: await response.json(), cards: pendingParts(), rows: (await readHeard()).map(row => [row.text, row.outcome, row.rule]) });
    }
    assert.deepEqual(results[0], results[1], text);
    assert.deepEqual(results[0]!.body, { accepted: true });
    assert.equal(results[0]!.rows[0]?.[0], text);
  }
  await post("/voice/shell-report", { reportedAtHostUs: Date.now() * 1000 + 1, callActive: false, pushToTalk: false }, token);
});

test("with the live transcript off, the phrase still opens and nothing is shown", async t => {
  await config({ showTranscript: false });
  dashboard(t, { target: randomUUID() });
  const seen = watch(t);
  const { accepted } = await speak("Houston, check the build");
  assert.ok(accepted.every(Boolean), "the listener goes on decoding");
  assert.deepEqual(seen.shown(), []);
  assert.equal(seen.typed().at(-1), "check the build");
});

test("around a spoken reply and at the capture limit, only a phrase with the word or a near miss is kept", async t => {
  dashboard(t);
  await speak("Houston, Steve, check the build", { limit: true });
  assert.equal(cards.at(-1)?.reason, "capture-limit");
  assert.equal((await readHeard())[0]?.rule, "capture-limit");
  const classify = t.mock.method(voiceStateStore, "classifyUtterance", () => ({ kind: "while-speaking" as const }));
  await speak("Houston, Steve, check the logs");
  await speak("Mouston, Steve, check the tests");
  classify.mock.mockImplementation(() => ({ kind: "cut-off" as const }) as never);
  await speak("Houston, Steve, check the lint");
  assert.deepEqual((await readHeard()).slice(0, 3).map(row => [row.rule, row.text]), [
    ["cut-off", "Steve, check the lint"], ["while-speaking", "Mouston, Steve, check the tests"], ["while-speaking", "Steve, check the logs"]]);
});

// The second half: each case the plan allows without the word works, and does only its own job.

/** In the current state, two phrases for other agents start no message to Steve or Luna. */
async function startsNothing(context: string) {
  const open = () => registry.voiceRouter!.activeCards().map(card => [card.id, card.state, card.parts.map(part => part.target?.name)]);
  const before = { open: open(), messages: messages(), rows: (await readHeard()).length };
  for (const text of ["Steve, check the build", "send that to Luna"]) {
    await speak(text);
    assert.deepEqual(open(), before.open, `${context}: ${text}`);
    assert.deepEqual(messages(), before.messages, `${context}: ${text}`);
    assert.equal((await readHeard()).length, before.rows, `${context}: ${text}`);
  }
}

for (const [where, field] of everywhere) {
  test(`"cancel" stops a countdown without the wake word ${where}, and nothing else does`, async t => {
    await config({ cancelWindow: { enabled: true, seconds: 10 } });
    dashboard(t);
    await speak("Houston, Will, run the tests");
    if (field) dashboard(t, { target: randomUUID() });
    const seen = watch(t);
    await startsNothing("counting down");
    assert.deepEqual(pendingParts(), [["pending", "Will", "run the tests"]]);
    await speak("Um, cancel.");
    assert.deepEqual(registry.voiceRouter!.activeCards(), []);
    assert.equal(cards.at(-1)?.state, "cancelled");
    assert.deepEqual(queued("Will"), []);
    assert.deepEqual(seen.typed(), []);
    // With nothing left to cancel, the same word is ordinary speech.
    const rows = (await readHeard()).length;
    await speak("Cancel.");
    assert.equal((await readHeard()).length, rows);
  });
}

test("in a text field, the wake word and then cancel stops the countdown it was spoken in", async t => {
  await config({ cancelWindow: { enabled: true, seconds: 1 } });
  dashboard(t);
  await speak("Houston, Will, run the tests");
  dashboard(t, { target: randomUUID() });
  const seen = watch(t);
  const onset = voiceHostTimeUs();
  await speak("Houston, cancel", { live: "Houston, can", final: false, onset });
  // Still being spoken when the window ends: the reservation holds the card open.
  await new Promise(resolve => setTimeout(resolve, 1200));
  await speak("Houston, cancel", { onset });
  assert.equal(cards.at(-1)?.state, "cancelled");
  assert.deepEqual(queued("Will"), []);
  assert.deepEqual(seen.typed().filter(Boolean), []);
});

test("a name answers an open \"Who is this for?\" card without the wake word", async t => {
  dashboard(t);
  await speak("Houston, we should paint the kitchen");
  const card = registry.voiceRouter!.activeCards()[0]!;
  assert.equal(card.state, "unsure");
  await startsNothing("asking who it is for");
  await speak("Will");
  assert.deepEqual(registry.voiceRouter!.activeCards().map(item => [item.id, item.state, item.parts[0]?.target?.name]), [[card.id, "pending", "Will"]]);
});

test("the focused inbox card takes speech that names nobody, and unfocused ones take nothing", async () => {
  flag("voice-card-fill", true);
  const q = question();
  const other = question("Which cloud?", "sdk:Will");
  await show([q.id, other.id]);
  await speak("option B");
  await speak("reply, option B");
  assert.deepEqual(registry.voiceRouter!.activeAnswers(), []);
  assert.deepEqual(await readHeard(), []);
  await show([q.id, other.id], q.id);
  await startsNothing("an inbox card is focused");
  assert.deepEqual(registry.voiceRouter!.activeAnswers(), []);
  await speak("option B");
  assert.deepEqual(registry.voiceRouter!.activeAnswers().map(answer => [answer.reviewId, answer.text]), [[q.id, "Postgres"]]);
  assert.deepEqual(messages(), []);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

for (const [where, field] of everywhere) {
  test(`"Inbox" and a focus command work without the wake word ${where}`, async t => {
    dashboard(t, field ? { target: randomUUID() } : {});
    const seen = watch(t);
    await speak("Inbox");
    assert.deepEqual(seen.events.filter(event => event.type === "voice_open_inbox").length, 1);
    await speak("Um, focus Steve");
    assert.deepEqual(seen.events.flatMap(event => event.type === "voice_focus_session" ? [event.sessionId] : []), ["sdk:Steve"]);
    assert.deepEqual(messages(), []);
    // No window claims these requests. A newer one settles the older, and neither types its phrase.
    await speak("focus Will");
    assert.ok(seen.events.every(event => event.type !== "voice_focus_session" || !event.dictation));
    assert.deepEqual(seen.typed().filter(Boolean), []);
    // Words before the verb make it talk about focusing, and a shared name has no one agent to open.
    const count = seen.events.length;
    await speak("I should focus Steve");
    await speak("focus Juno");
    assert.deepEqual(seen.events.slice(count).filter(event => event.type !== "voice_state").map(event => event.type), []);
  });
}

for (const [text, form] of [["Dispatch", "dispatch"], ["Settings", "settings"]] as const) {
  test(`"${text}" opens its form without the wake word unless a text field is focused, and the open form takes everything`, async t => {
    flag("voice-form-fill", true);
    // The harness resets the router between tests, which ends form capture as a shutdown does.
    t.after(voiceStateStore.subscribeFormCapture(update => registry.voiceRouter!.formOwner!.receive(update)));
    const windowId = dashboard(t, { formTargets: [form] });
    const requests: string[] = [];
    t.after(registry.subscribe(event => { if (event.type === "voice_form_request" && event.windowId === windowId) requests.push(event.reference); }));
    await speak(text);
    for (let i = 0; i < 100 && !requests.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(requests.length, 1);
    await startsNothing("a voice form is open");
    registry.voiceRouter!.formOwner!.dispose();

    dashboard(t, { formTargets: [form], target: randomUUID() });
    const seen = watch(t);
    await speak(text);
    await seen.nothing(text + " in a text field");
  });
}

test("with a voice form open, the wake word still sends a message, and other words are form text", async t => {
  flag("voice-form-fill", true);
  const owner = registry.voiceRouter!.formOwner!;
  t.after(voiceStateStore.subscribeFormCapture(update => owner.receive(update)));
  const windowId = dashboard(t, { formTargets: ["dispatch"] });
  const requested = new Promise<void>(resolve => {
    t.after(registry.subscribe(event => { if (event.type === "voice_form_request" && event.windowId === windowId) resolve(); }));
  });
  await speak("Dispatch");
  await requested;
  let sequence = 0;
  const live = (id: string, text: string, wake: "heard" | "none") => owner.receive({ id, text, wake, phase: "words", speech: "speaking",
    sequence: ++sequence, onsetUs: voiceHostTimeUs(), atUs: voiceHostTimeUs(), held: false, releaseVerified: false, capability: "activity", replacement: false });
  // The first decode of the wake word can be cut short: the form waits for it, then leaves the phrase alone.
  assert.equal(live("message", "Hous", "none"), false);
  assert.equal(live("message", "", "heard"), false);
  assert.equal(live("message", "Will, run the tests", "heard"), false);
  assert.equal(live("words", "Steve, check", "none"), false);
  assert.equal(live("words", "Steve, check the build", "none"), true);
  // A later decode can still find the word in a phrase the form already took.
  assert.equal(live("corrected", "Hous Will run the", "none"), true);
  assert.equal(live("corrected", "Will, run the tests", "heard"), false);
  assert.equal(owner.claimed("corrected"), false);
  assert.equal(live("answer", "Hous make it blue", "none"), true);
  assert.equal(live("answer", "make it blue", "heard"), true, "no agent is named, so it stays form text");
  await speak("Houston, Will, run the tests", { live: "Hous Will run the tests now" });
  assert.deepEqual(pendingParts(), [["pending", "Will", "run the tests"]]);
  owner.dispose();
});

test("with the flag or the switch off, the directive, the voice state and routing are what they were", async t => {
  dashboard(t);
  const plain = ({ revision: _revision, ...rest }: ReturnType<typeof voiceStateStore.directive>) => rest;
  // While the word is required the directive gains the word, and the state gains the indicator's field and the
  // hints' word. Everything else is what it was.
  const { wakeWord: listenerWord, ...directive } = plain(voiceStateStore.directive());
  assert.equal(listenerWord, "Houston");
  const { wakeWord, alwaysOnWakeWord, ...state } = voiceStateStore.state();
  assert.deepEqual({ wakeWord, alwaysOnWakeWord }, { wakeWord: { word: "Houston", heard: false }, alwaysOnWakeWord: "Houston" });
  const on = { directive, state };
  const off = async (context: string) => {
    assert.deepEqual(plain(voiceStateStore.directive()), on.directive, context);
    assert.deepEqual(voiceStateStore.state(), on.state, context);
    await speak("Houston, Steve, check the build");
    assert.deepEqual(registry.voiceRouter!.activeCards(), [], context);
    assert.equal((await readHeard())[0]?.text, "Houston, Steve, check the build", context);
    await speak("Steve, check the build");
    assert.deepEqual(pendingParts(), [["pending", "Steve", "check the build"]], context);
    assert.match(voiceStateStore.state().transcript?.text ?? "", /Steve, check the build$/u, context);
    registry.voiceRouter!.reset();
    voiceStateStore.closeDirectPreview(listenerId, voiceStateStore.directive().revision);
  };
  await config({ wakeWordRequired: false });
  await off("the switch is off");
  await config({ wakeWordRequired: true });
  flag(VOICE_WAKE_WORD_FLAG, false);
  assert.equal(voiceStateStore.wakeWordGate(), undefined);
  await speak("Steve, check the build");
  assert.deepEqual(pendingParts(), [["pending", "Steve", "check the build"]]);
});
