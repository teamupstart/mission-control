import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
// Always-on listening and spoken replies: a reply waits for the operator's speech and Cancel window,
// for a bounded time, and a phrase finished before a reply took the speaker is still delivered.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import type { FormCaptureUpdate } from "../src/server/voice/form-capture.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import { VOICE_ALWAYS_ON_SPEECH_WAIT_MS, VOICE_CONFIG_DEFAULTS, VOICE_MODEL_STATE_NONE, type VoiceConfig } from "../src/shared/voice.ts";
import { tempDir } from "./temp-root.mjs";

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

const owner = randomUUID();
const agent = (name: string, key = name): SpokenName => ({ key: "task:" + key, name, kind: "session", taskId: key, sessionId: "sdk:" + key,
  role: "", colorId: null, agent: "claude", state: "running" });

function fixture(t: TestContext, initial: Partial<VoiceConfig> = {}, formActivity = false) {
  const home = tempDir("voice-always-on-replies-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);
  let now = 1_000_000;
  const wallBase = Date.now() - now;
  let config: VoiceConfig = { ...VOICE_CONFIG_DEFAULTS, ...initial };
  let roster = [agent("Steve"), agent("Luna")];
  const timers: { fn: () => void; at: number }[] = [];
  const store = new VoiceStateStore({ speechDirectory, now: () => now, wallNow: () => wallBase + now, hostNowUs: () => now * 1000,
    enabled: id => id === "voice" || id === "voice-spoken-replies", config: () => config,
    setTimer: (fn, ms) => { const timer = { fn, at: now + ms }; timers.push(timer); return timer; },
    clearTimer: handle => { const at = timers.indexOf(handle as (typeof timers)[number]); if (at >= 0) timers.splice(at, 1); },
    speechBackend: { model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }), neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: { warm() {}, stop() {}, synthesize: async () => ({ durationMs: 400, wav: new Uint8Array([82, 73, 70, 70]) }) } } });
  store.useRoster(() => roster);
  t.after(() => store.reset());
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const warnings: string[] = [];
  const { instance, proof } = fixtureVoiceSupervisor();
  store.speech.supervised(instance, "started", proof("started"));
  const hello = () => assert.ok(store.acceptHello(owner, { backend: "fluidaudio", version: "4.3", configurableCapture: true, devices: [], modelLoaded: true,
    microphone: "granted", speech: { audio: true, systemVoices: [] } }, instance, undefined, formActivity).ok);
  hello();
  if (config.listeningMode === "push-to-talk") {
    store.acceptShellReport({ capabilities: { hotkey: { available: true, reason: null } }, microphone: null, callActive: false,
      pushToTalk: false, hotkeyError: null, registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey, reportedAtHostUs: now * 1000,
      pushToTalkSession: store.state().pushToTalkSession });
  }
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const serve = () => {
    const directive = store.directiveFor(instance);
    store.directiveServed(owner, directive);
    return directive;
  };
  let seq = 0;
  return {
    store, instance, serve, settle, warnings,
    now: () => now, wall: () => wallBase + now,
    setConfig: (patch: Partial<VoiceConfig>) => { config = { ...config, ...patch }; store.publish(); },
    setRoster: (next: SpokenName[]) => { roster = next; store.publish(); },
    /** The listener's report of Always-on phrases it has begun and not posted. */
    speech: (open: number, order = ++seq) => store.noteDictation(owner, "0", String(order), String(open)),
    async advance(ms: number) {
      // The listener renews its hello every 10 seconds, so a long wait never loses it.
      for (let left = ms; left > 0;) {
        const step = Math.min(left, 5000);
        left -= step;
        now += step;
        for (let due = timers.find(timer => timer.at <= now); due; due = timers.find(timer => timer.at <= now)) {
          timers.splice(timers.indexOf(due), 1);
          due.fn();
        }
        hello();
        await settle();
      }
    },
    async reply() {
      const job = store.speech.open("audition", "Build finished.", null);
      assert.ok(job);
      await settle();
      return job;
    },
    classify(revision: string | undefined, phrase: { startMs: number; endMs: number }, cutOff = false) {
      return store.classifyUtterance(revision, undefined, wallBase + phrase.startMs,
        { owner, startUs: phrase.startMs * 1000, onsetUs: phrase.startMs * 1000 + 100, endMs: phrase.endMs, cutOff }).kind;
    },
  };
}

test("a reply waits while Always-on speech is open and starts when it settles", async t => {
  const h = fixture(t);
  assert.equal(h.serve().capture, true);
  h.speech(1);
  const job = await h.reply();
  assert.equal(job.state, "preparing");
  assert.equal(h.store.directiveFor(h.instance).capture, true, "the microphone stays open for the rest of the sentence");
  await h.advance(5000);
  assert.equal(job.state, "preparing");
  h.speech(0, 0);
  await h.settle();
  assert.equal(job.state, "preparing", "an older observation that arrives late never releases it");
  h.speech(0);
  await h.settle();
  assert.equal(job.state, "ready");
  assert.equal(h.store.directiveFor(h.instance).capture, false);
  assert.match(h.warnings.find(line => line.startsWith("[voice] speech handoff waited")) ?? "",
    /purpose=audition waitedMs=5000 dictationOpen=0 draining=0$/u);
});

test("speech that never settles holds one reply for 30 seconds in total, across pauses", async t => {
  assert.equal(VOICE_ALWAYS_ON_SPEECH_WAIT_MS, 30_000);
  const h = fixture(t);
  h.serve();
  await h.advance(60_000);
  h.speech(1);
  await h.advance(40_000);
  const job = await h.reply();
  assert.equal(job.state, "preparing", "speech already 40 seconds long still holds a reply that has just arrived");
  await h.advance(10_000);
  // A pause that opens a Cancel window, then more speech: the reply's budget does not start again.
  h.store.setCancelWindowOpen(true, 4000);
  h.speech(0);
  await h.settle();
  assert.equal(job.state, "preparing");
  h.speech(1);
  h.store.setCancelWindowOpen(false);
  await h.advance(19_999);
  assert.equal(job.state, "preparing");
  await h.advance(1);
  assert.equal(job.state, "ready", "the bound starts the reply with no report from the listener");
  assert.match(h.warnings.find(line => line.startsWith("[voice] speech handoff waited")) ?? "",
    /waitedMs=30000 dictationOpen=0 draining=0 speechOpen=1 waitExpired=true$/u);
});

test("a Cancel countdown takes nothing from the 30 seconds a reply waits for speech", async t => {
  const h = fixture(t);
  h.serve();
  h.speech(1);
  const job = await h.reply();
  await h.advance(20_000);
  h.store.setCancelWindowOpen(true, 10_000);
  await h.advance(10_000);
  assert.equal(job.state, "preparing", "20 seconds of speech and a 10 second countdown leave 10 seconds");
  // The first message is still on screen past its countdown when a second one starts its own.
  await h.advance(4000);
  h.store.setCancelWindowOpen(true, 5000);
  await h.advance(5000);
  await h.advance(5999);
  assert.equal(job.state, "preparing");
  await h.advance(1);
  assert.equal(job.state, "ready");
});

test("speech that starts inside a Cancel countdown gets its 30 seconds once the countdown ends", async t => {
  const h = fixture(t);
  h.serve();
  h.store.setCancelWindowOpen(true, 4000);
  h.speech(1);
  const job = await h.reply();
  await h.advance(4000);
  await h.advance(29_999);
  assert.equal(job.state, "preparing");
  await h.advance(1);
  assert.equal(job.state, "ready");
});

for (const listeningMode of ["always-on", "push-to-talk"] as const) {
  test(`an open Cancel window holds a reply back in ${listeningMode}`, async t => {
    const h = fixture(t, { listeningMode });
    h.serve();
    h.store.setCancelWindowOpen(true, 4250);
    const job = await h.reply();
    assert.equal(job.state, "preparing");
    if (listeningMode === "always-on") assert.equal(h.store.directiveFor(h.instance).capture, true, "so Cancel can still be heard");
    await h.advance(4000);
    assert.equal(job.state, "preparing");
    h.store.setCancelWindowOpen(false);
    await h.settle();
    assert.equal(job.state, "ready");
  });
}

test("in Always-on a message that outlasts its countdown holds a reply only while speech is open", async t => {
  const h = fixture(t);
  h.serve();
  h.store.setCancelWindowOpen(true, 4250);
  const job = await h.reply();
  await h.advance(4250);
  assert.equal(job.state, "ready", "the countdown is over, although nothing closed the window");

  // The longest of several countdowns counts, and one settling early does not shorten another's.
  const other = fixture(t);
  other.serve();
  other.store.setCancelWindowOpen(true, 1000);
  other.store.setCancelWindowOpen(true, 3000);
  other.store.setCancelWindowOpen(true);
  other.store.setCancelWindowOpen(false);
  other.store.setCancelWindowOpen(true, 3000);
  other.store.setCancelWindowOpen(true, 1000);
  const second = await other.reply();
  await other.advance(2999);
  assert.equal(second.state, "preparing");
  await other.advance(1);
  assert.equal(second.state, "ready");
});

test("a quiet Always-on microphone, or a listener that does not report speech, is paused promptly", async t => {
  for (const report of ["none", "zero", "older-listener", "other-owner"] as const) {
    const h = fixture(t);
    assert.equal(h.serve().capture, true);
    if (report === "zero") h.speech(0);
    if (report === "older-listener") h.store.noteDictation(owner, "0", "1");
    if (report === "other-owner") h.store.noteDictation(randomUUID(), "0", "1", "3");
    const job = await h.reply();
    assert.equal(job.state, "ready", report);
    assert.equal(h.store.directiveFor(h.instance).capture, false);
    assert.ok(!h.warnings.some(line => line.startsWith("[voice] speech handoff waited")), "nothing waited");
  }
});

test("Always-on speech left over from another mode holds nothing back", async t => {
  const muted = fixture(t);
  muted.serve();
  muted.speech(1);
  muted.setConfig({ muted: true });
  assert.equal((await muted.reply()).state, "ready", "muted: nothing is listening");
  const held = fixture(t, { listeningMode: "push-to-talk" });
  held.speech(1);
  assert.equal((await held.reply()).state, "ready", "Push-to-talk reports its own holds");
});

test("a phrase finished before a reply took the speaker is delivered, and one it cut off is only kept", async t => {
  const h = fixture(t);
  const grant = h.serve().captureRevision;
  assert.ok(grant);
  await h.advance(5000);
  const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
  const running = { startMs: h.now() - 400, endMs: h.now() + 40 };
  assert.equal(h.classify(grant, finished), "current");
  await h.reply();
  assert.notEqual(h.store.directiveFor(h.instance).captureRevision, grant);
  assert.deepEqual(h.store.listenerDrainingRevisions(), [grant], "the listener is told to keep what it holds");
  assert.deepEqual(h.store.drainingRevisions(), [], "it is not a released hold");
  await h.advance(100);
  assert.equal(h.classify(grant, finished), "current");
  assert.equal(h.classify(grant + ":0", finished), "current", "an older listener submits the poll revision");
  assert.equal(h.classify(grant + ":1", finished), "rejected", "no such timing edit was served");
  assert.equal(h.store.acceptsAutomaticSpeech(owner, grant, finished.endMs), true, "and still after the focus wait");
  assert.equal(h.classify(grant, running), "cut-off");
  assert.equal(h.store.acceptsAutomaticSpeech(owner, grant, running.endMs), false);
  assert.equal(h.classify(grant, finished, true), "cut-off", "the listener's own mark outranks the clock");
  assert.equal(h.store.classifyUtterance(grant, undefined, h.wall() - 3000, { owner: randomUUID(), startUs: finished.startMs * 1000,
    onsetUs: finished.startMs * 1000, endMs: finished.endMs }).kind, "rejected", "only from the listener that captured it");
  // The while-speaking guard is asked first and still refuses speech begun after the handoff.
  assert.equal(h.classify(grant, { startMs: h.now() - 50, endMs: h.now() }), "while-speaking");
  await h.advance(60_000);
  assert.equal(h.classify(grant, finished), "rejected", "a finished phrase has a minute to arrive");
  assert.deepEqual(h.store.listenerDrainingRevisions(), []);
});

for (const [change, apply] of [
  ["mute", h => h.setConfig({ muted: true })],
  ["Voice input change", h => h.setConfig({ inputDevice: "system-default" })],
  ["capture length change", h => h.setConfig({ captureSeconds: 60 })],
  ["name that now reaches another agent", h => h.setRoster([agent("Steve", "someone-else"), agent("Luna")])],
] as [string, (h: ReturnType<typeof fixture>) => void][]) {
  test(`a ${change} ends the delivery of phrases a reply left unposted`, async t => {
    const h = fixture(t);
    const grant = h.serve().captureRevision;
    await h.advance(5000);
    const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
    await h.reply();
    assert.equal(h.classify(grant, finished), "current");
    apply(h);
    assert.equal(h.classify(grant, finished), "rejected");
    assert.deepEqual(h.store.listenerDrainingRevisions(), []);
  });
}

test("a shared name that narrows to one agent and then moves to the other delivers nothing afterwards", async t => {
  const h = fixture(t);
  const [first, second] = [agent("Steve", "first"), agent("Steve", "second")];
  h.setRoster([first, second]);
  const grant = h.serve().captureRevision;
  await h.advance(5000);
  const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
  await h.reply();
  h.setRoster([first]);
  assert.equal(h.classify(grant, finished), "current", "the one agent left was always reachable");
  h.setRoster([second]);
  assert.equal(h.classify(grant, finished), "rejected");
});

test("a finished phrase never reaches a new run that replaced the one it was meant for", async t => {
  const resident = (taskId: string | null, sessionId: string | null): SpokenName =>
    ({ ...agent("Luna"), key: "resident:luna", kind: "resident", taskId, sessionId, state: taskId ? "running" : "not-running" });
  const cases: [string, SpokenName, SpokenName, "current" | "rejected"][] = [
    ["new run", resident("run-1", "sdk:1"), resident("run-2", "sdk:2"), "rejected"],
    ["new session", resident("run-1", "sdk:1"), resident("run-1", "sdk:2"), "rejected"],
    ["idle agent starting", resident(null, null), resident("run-1", "sdk:1"), "current"],
    ["run ending", resident("run-1", "sdk:1"), resident(null, null), "current"],
  ];
  for (const [change, before, after, expected] of cases) {
    const h = fixture(t);
    h.setRoster([agent("Steve"), before]);
    const grant = h.serve().captureRevision;
    await h.advance(5000);
    const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
    await h.reply();
    assert.equal(h.classify(grant, finished), "current", change);
    h.setRoster([agent("Steve"), after]);
    assert.equal(h.classify(grant, finished), expected, change);
  }
});

test("a new agent joining the roster does not end the delivery of a finished phrase", async t => {
  const h = fixture(t);
  const grant = h.serve().captureRevision;
  await h.advance(5000);
  const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
  await h.reply();
  h.setRoster([agent("Steve"), agent("Luna"), agent("Oscar")]);
  assert.equal(h.classify(grant, finished), "current");
});

test("a grant ended by anything but a reply delivers nothing afterwards", async t => {
  const h = fixture(t);
  const grant = h.serve().captureRevision;
  await h.advance(5000);
  const finished = { startMs: h.now() - 3000, endMs: h.now() - 500 };
  h.setRoster([agent("Steve"), agent("Luna"), agent("Oscar")]);
  assert.notEqual(h.serve().captureRevision, grant);
  assert.equal(h.classify(grant, finished), "rejected");
  // The reply that follows retires the new grant alone.
  await h.reply();
  assert.equal(h.classify(grant, finished), "rejected");
});

test("a form answer finished before a reply fills its form, and one the reply cut off is withdrawn", async t => {
  const h = fixture(t, {}, true);
  const updates: FormCaptureUpdate[] = [];
  const stop = h.store.subscribeFormCapture(update => { updates.push(update); return update.phase === "final"; });
  t.after(stop);
  const grant = h.serve().captureRevision;
  assert.ok(grant);
  const stream = h.store.formCaptureDirective(owner)?.stream;
  assert.ok(stream);
  await h.advance(1000);
  const answered = h.now() * 1000;
  assert.equal(h.store.reportFormActivity(owner, grant, { stream, onsetUs: answered, atUs: answered, sequence: 1, phase: "start" }), true);
  await h.advance(2000);
  const interrupted = h.now() * 1000;
  assert.equal(h.store.reportFormActivity(owner, grant, { stream, onsetUs: interrupted, atUs: interrupted, sequence: 1, phase: "start" }), true);
  await h.advance(1000);
  await h.reply();
  const phases = (onset: number) => updates.filter(update => update.onsetUs === onset).map(update => update.phase);
  assert.deepEqual([phases(answered), phases(interrupted)], [["start"], ["start"]], "the reply itself withdraws neither");
  assert.equal(h.store.reportFormActivity(owner, grant, { stream, onsetUs: interrupted, atUs: interrupted + 900_000, sequence: 2, phase: "invalidated" }), true);
  assert.deepEqual(phases(interrupted), ["start", "invalidated"]);
  assert.equal(h.store.finishFormCapture(owner, grant, answered, randomUUID(), "Friday", undefined), true, "the form claims its answer");
  assert.deepEqual(phases(answered), ["start", "final"]);
  assert.equal(updates.at(-1)?.text, "Friday");
});

test("form reports still on their way when a reply starts do not withdraw a finished answer", async t => {
  const h = fixture(t, {}, true);
  const updates: FormCaptureUpdate[] = [];
  t.after(h.store.subscribeFormCapture(update => { updates.push(update); return update.phase === "final"; }));
  const grant = h.serve().captureRevision;
  assert.ok(grant);
  const stream = h.store.formCaptureDirective(owner)?.stream;
  assert.ok(stream);
  const report = (onsetUs: number, sequence: number, atUs: number, phase: "start" | "pause" | "words", text = "") =>
    h.store.reportFormActivity(owner, grant, phase === "words" ? { stream, onsetUs, atUs, sequence, phase, text } : { stream, onsetUs, atUs, sequence, phase });
  await h.advance(1000);
  const answered = h.now() * 1000;
  assert.equal(report(answered, 1, answered, "start"), true);
  await h.advance(1000);
  const unreported = h.now() * 1000;
  await h.advance(1000);
  const withdrawn = h.now() * 1000;
  await h.reply();
  await h.advance(1000);
  assert.equal(report(answered, 2, withdrawn - 500_000, "words", "Friday"), true);
  assert.equal(report(answered, 3, withdrawn + 250_000, "pause"), true, "the quiet after the answer ran past the reply's start");
  assert.equal(h.store.finishFormCapture(owner, grant, answered, randomUUID(), "Friday", undefined), true);
  assert.equal(updates.at(-1)?.phase, "final");
  // Even a first report can be late, but none may show speech the reply cut off or was heard over.
  assert.equal(report(unreported, 1, unreported, "start"), true);
  assert.equal(report(unreported, 2, withdrawn + 1, "words", "Thursday"), false, "still speaking when the reply started");
  assert.equal(report(withdrawn + 100, 1, withdrawn + 100, "start"), false, "begun after the reply");
  assert.equal(report(1, 1, 1, "start"), false, "begun before the grant");
});
