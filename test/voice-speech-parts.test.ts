import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { before } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS } from "../src/shared/voice-speech.ts";
import { VoiceSpeechManager, type AnnouncementJob, type AnnouncementOutcome } from "../src/server/voice/speech.ts";
import { tempDir } from "./temp-root.mjs";

// Multi-part playback (`voice-answer-length`, Phase 3, acceptance L2): one job keeps one event key,
// one claim, one hold and one capture pause across its parts. Part 1 is synthesized within the
// preparation deadline; each later part while the previous one plays, under its own deadline.

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const VOICE = "supertonic-3/F2";
const ANSWER = "Finch fixed the flaky test. The cause was a race in the scan. It now waits for the write. CI is green on the branch.";

function harness(t: test.TestContext, options: { parts?: boolean; home?: string } = {}) {
  const home = options.home ?? tempDir("speech-parts-");
  if (!options.home) t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const synthesized: string[] = [];
  const pending: Array<{ text: string; resolve: () => void; reject: () => void }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let timerId = 0;
  const claims = { admitted: [] as string[], handed: [] as string[],
    admit(key: string) { if (this.admitted.includes(key)) return false; this.admitted.push(key); return true; },
    handOff(key: string) { if (this.handed.includes(key)) return false; this.handed.push(key); return true; } };
  const parts = { value: options.parts ?? true };
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"), now: Date.now, changed() {}, claims,
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimer: id => { timers.delete(id as number); },
    target: (purpose, voice) => purpose === "announcement" || purpose === "reply"
      ? voice ? { instance, voice, parts: parts.value } : null
      : { instance, voice: { engine: "neural", id: VOICE } },
    synthesizer: { warm() {}, stop() {}, synthesize: text => new Promise((resolve, reject) => {
      synthesized.push(text);
      pending.push({ text, resolve: () => resolve({ wav: new Uint8Array([synthesized.length]), durationMs: 900 }), reject: () => reject(new Error("synthesis failed")) });
    }) },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  const resolveNext = async () => { pending.shift()?.resolve(); await flush(); };
  const rejectNext = async () => { pending.shift()?.reject(); await flush(); };
  /**
   * Fire the timers armed for exactly `ms`, as a deadline passing would. Over a copy: a fired
   * deadline can arm another of the same length (the stop confirmation), which must wait its turn.
   */
  const fire = (ms: number) => { for (const [id, timer] of Array.from(timers)) if (timer.ms === ms) { timers.delete(id); timer.fn(); } };
  return { manager, instance, synthesized, pending, resolveNext, rejectNext, fire, claims, parts, home };
}

function answer(eventKey: string, overrides: Partial<AnnouncementJob> = {}) {
  const outcomes: AnnouncementOutcome[] = [];
  const job: AnnouncementJob = {
    eventKey, priority: "interactive", voice: { engine: "neural", id: VOICE }, speaker: "session:s-1", kind: "reply",
    valid: () => true, render: () => ANSWER, budget: () => "detailed",
    settled: outcome => { outcomes.push(outcome); },
    ...overrides,
  };
  return { job, outcomes };
}

/** Play the part the directive names now to its end, as the listener would. */
function playPart(manager: VoiceSpeechManager, instance: string, id: string, part: number) {
  assert.ok(manager.audio(id, instance, part), `part ${part} is served`);
  assert.equal(manager.event(id, instance, "started", undefined, false, part), "accepted");
}

test("a long answer plays as ordered parts under one claim, one hold and one handoff, and settles finished only after the last", async t => {
  const { manager, instance, synthesized, resolveNext, claims } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-1");
  const opened = manager.open("announcement", "", null, job);
  assert.ok(opened);
  await resolveNext();
  // Part 1 alone was synthesized within the preparation deadline; part 2 is under way.
  assert.deepEqual(synthesized, ["Finch fixed the flaky test.", "The cause was a race in the scan."]);
  assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 1, last: false });
  assert.equal(manager.audio(opened.id, instance, 2), undefined, "only the part handed off is served");
  playPart(manager, instance, opened.id, 1);
  const keyDuringPart1 = manager.directiveKey;
  await resolveNext();
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.notEqual(manager.directiveKey, keyDuringPart1, "the long poll wakes for the next part");
  assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 2, last: false });
  assert.ok(manager.held, "the hold, and so the capture pause, stays across parts");
  assert.equal(manager.captureConflict(Date.now()), "while-speaking", "capture is refused between parts too");
  for (const part of [2, 3]) {
    playPart(manager, instance, opened.id, part);
    await resolveNext();
    assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, part), "accepted");
  }
  assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 4, last: true });
  playPart(manager, instance, opened.id, 4);
  assert.deepEqual(outcomes, [], "nothing settles before the last part ends");
  assert.equal(manager.event(opened.id, instance, "ended", "finished", false, 4), "accepted");
  assert.deepEqual(outcomes, ["finished"]);
  assert.deepEqual(claims.admitted, ["final:session:s-1:r-1"]);
  assert.deepEqual(claims.handed, ["final:session:s-1:r-1"], "one handoff claim for the whole answer");
  assert.equal(synthesized.length, 4);
  assert.equal(manager.held, false);
});

test("a Brief line, and any line to a listener without audioParts, is one part with no part fields", async t => {
  const brief = harness(t);
  const short = answer("final:session:s-1:brief", { render: () => "CI passed. The branch is green.", budget: () => null });
  const one = brief.manager.open("announcement", "", null, short.job);
  await brief.resolveNext();
  assert.deepEqual(brief.manager.speak(brief.instance), { id: one!.id, kind: "audio", durationMs: 900 });
  assert.deepEqual(brief.synthesized, ["CI passed. The branch is green."]);

  // An old listener never gets parts: the long line is held to the shared budget and dropped,
  // never cropped, which is why the producer renders the brief takeaway for it.
  const old = harness(t, { parts: false });
  const long = answer("final:session:s-1:old");
  const dropped = old.manager.open("announcement", "", null, long.job);
  await flush();
  assert.equal(dropped?.state, "stopped");
  assert.deepEqual(long.outcomes, ["stopped"]);
  assert.deepEqual(old.synthesized, []);
});

test("a part that fails to synthesize ends the answer after the last good part, as stopped", async t => {
  const { manager, instance, resolveNext, rejectNext } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-2");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  await rejectNext();
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true }, "the listener is told to stop, not given part 2");
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
});

test("a part still synthesizing at its deadline ends the answer, while the listener waits between parts", async t => {
  const { manager, instance, resolveNext, fire, pending } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-3");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.equal(manager.speak(instance)?.id, opened.id);
  assert.equal("stop" in manager.speak(instance)!, false, "waiting for a part that may still arrive in time");
  fire(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS);
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  // A late result cannot restart the answer.
  pending.shift()?.resolve();
  await flush();
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
});

test("ended finished before the last part is not fully spoken", async t => {
  const { manager, instance, resolveNext } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-4");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  manager.event(opened.id, instance, "ended", "finished");
  assert.deepEqual(outcomes, ["stopped"]);
});

test("a talk-key press, Stop, and a policy change each end the remaining parts as stopped", async t => {
  for (const interrupt of ["press", "stop", "revalidate"] as const) {
    const { manager, instance, resolveNext } = harness(t);
    let valid = true;
    const { job, outcomes } = answer(`final:session:s-1:${interrupt}`, { valid: () => valid });
    const opened = manager.open("announcement", "", null, job)!;
    await resolveNext();
    playPart(manager, instance, opened.id, 1);
    await resolveNext();
    manager.event(opened.id, instance, "part-ended", undefined, false, 1);
    playPart(manager, instance, opened.id, 2);
    if (interrupt === "press") assert.equal(manager.interruptForPress(), true);
    else if (interrupt === "stop") manager.stop(opened.id);
    else {
      // Voice mute, a call, a source mute or a setting turned off: the producer's policy says no.
      valid = false;
      manager.revalidate();
    }
    assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true }, interrupt);
    assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 2), "stopping", "no further part after a stop");
    manager.event(opened.id, instance, "ended", "stopped");
    assert.deepEqual(outcomes, ["stopped"], interrupt);
  }
});

test("a routing question admitted mid-answer waits for the current part, then the answer ends and the question plays", async t => {
  const { manager, instance, resolveNext, synthesized } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-5");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  const ask = manager.open("ask", "Finch or Wren?", "card-1");
  assert.ok(ask, "the question is queued, not refused");
  assert.equal(ask.state, "preparing");
  await resolveNext();
  manager.event(opened.id, instance, "part-ended", undefined, false, 1);
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
  await resolveNext();
  assert.equal(ask.state, "ready");
  assert.equal(synthesized.at(-1), "Finch or Wren?");
});

test("a reply Play at length uses the same multi-part path, and a restart mid-answer stops the listener without replaying", async t => {
  const home = tempDir("speech-parts-restart-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = harness(t, { home });
  const { job } = answer("reply:r-6");
  const opened = first.manager.open("reply", "", "r-6", job)!;
  await first.resolveNext();
  assert.deepEqual(first.manager.speak(first.instance), { id: opened.id, kind: "audio", durationMs: 900, part: 1, last: false });
  assert.deepEqual(first.claims.handed, [], "Play claims nothing");
  playPart(first.manager, first.instance, opened.id, 1);
  // The daemon stops here. The next one recovers the recorded hold and only asks the listener to stop.
  const second = harness(t, { home });
  const directive = second.manager.speak(first.instance);
  assert.deepEqual(directive, { id: opened.id, stop: true });
  assert.deepEqual(second.synthesized, [], "nothing is synthesized again");
});
