import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { before } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import {
  synthesisTimeoutMs, VOICE_SPEECH_END_MARGIN_MS, VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS,
  VOICE_SPEECH_PART_WAIT_MS, VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SPEECH_STALL_THRESHOLD_MS,
} from "../src/shared/voice-speech.ts";
import { SPEECH_PART_MAX_CHARS } from "../src/shared/voice-announcements.ts";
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

function harness(t: test.TestContext, options: { parts?: boolean; home?: string; now?: () => number; speed?: number; eventLoopStallMs?: () => number } = {}) {
  const home = options.home ?? tempDir("speech-parts-");
  if (!options.home) t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const synthesized: string[] = [];
  const pending: Array<{ text: string; signal?: AbortSignal; part?: { index: number; count: number }; resolve: () => void; reject: (error?: Error) => void }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let timerId = 0;
  const claims = { admitted: [] as string[], handed: [] as string[],
    admit(key: string) { if (this.admitted.includes(key)) return false; this.admitted.push(key); return true; },
    handOff(key: string) { if (this.handed.includes(key)) return false; this.handed.push(key); return true; } };
  const parts = { value: options.parts ?? true };
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"), now: options.now ?? Date.now, eventLoopStallMs: options.eventLoopStallMs, changed() {}, claims,
    speechSpeed: options.speed !== undefined ? () => options.speed! : undefined,
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimer: id => { timers.delete(id as number); },
    target: (purpose, voice) => purpose === "announcement" || purpose === "reply"
      ? voice ? { instance, voice, parts: parts.value } : null
      : { instance, voice: { engine: "neural", id: VOICE } },
    synthesizer: { warm() {}, stop() {}, synthesize: (text, _voice, opts) => new Promise((resolve, reject) => {
      synthesized.push(text);
      pending.push({
        text, signal: opts?.signal, part: opts?.part,
        resolve: () => resolve({ wav: new Uint8Array([synthesized.length]), durationMs: 900 }),
        reject: (error = new Error("synthesis failed")) => reject(error),
      });
    }) },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  const resolveNext = async () => { pending.shift()?.resolve(); await flush(); };
  const rejectNext = async (error?: Error) => { pending.shift()?.reject(error); await flush(); };
  /**
   * Fire the timers armed for exactly `ms`, as a deadline passing would. Over a copy: a fired
   * deadline can arm another of the same length (the stop confirmation or retry), which must wait its turn.
   */
  const fire = (ms: number) => { for (const [id, timer] of Array.from(timers)) if (timer.ms === ms) { timers.delete(id); timer.fn(); } };
  return { manager, instance, synthesized, pending, resolveNext, rejectNext, fire, claims, parts, home };
}

function captureWarnings(t: test.TestContext): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  return lines;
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

test("a part that fails to synthesize retries once, logs diagnostics without text, and ends as stopped when retries are exhausted", async t => {
  assert.equal(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS, VOICE_SPEECH_PREPARE_LIMIT_MS);
  let clock = 5_000;
  const warnings = captureWarnings(t);
  const { manager, instance, synthesized, resolveNext, rejectNext } = harness(t, { now: () => clock, speed: 1.5 });
  const { job, outcomes } = answer("final:session:s-1:r-2");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  clock += 320;
  await rejectNext(new Error("Speech helper exited"));
  assert.equal(synthesized.filter(text => text === "The cause was a race in the scan.").length, 2, "part 2 retried once");
  clock += 410;
  await rejectNext(new Error("Speech helper exited"));
  assert.equal(synthesized.filter(text => text === "The cause was a race in the scan.").length, 2, "no third attempt");
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true }, "the listener is told to stop, not given part 2");
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
  const synthLogs = warnings.filter(line => line.startsWith("[voice] speech synthesis "));
  assert.equal(synthLogs.length, 2, synthLogs.join("\n"));
  assert.match(synthLogs[0]!, /part=2\/4 attempt=1 reason=error retrying=yes elapsedMs=320 limitMs=15000 textChars=33 words=8 speed=1\.5 .* job=/u);
  assert.match(synthLogs[1]!, /part=2\/4 attempt=2 reason=error retrying=no elapsedMs=410 limitMs=15000 textChars=33 words=8 speed=1\.5 .* job=/u);
  assert.doesNotMatch(warnings.join("\n"), /Finch|flaky|race|scan/u, "never leak spoken prose in logs");
});

test("a transient timeout or error on Part 2 recovers on retry and finishes every part without cutoff", async t => {
  for (const mode of ["timeout-error", "deadline-timer", "helper-error"] as const) {
    let clock = 1_000;
    const warnings = captureWarnings(t);
    const { manager, instance, synthesized, pending, resolveNext, rejectNext, fire } = harness(t, { now: () => clock, speed: 2 });
    const { job, outcomes } = answer(`final:session:s-1:recover-${mode}`);
    const opened = manager.open("announcement", "", null, job)!;
    await resolveNext();
    playPart(manager, instance, opened.id, 1);
    const firstPart2 = pending[0]!;
    let expectedElapsedMs: number;
    if (mode === "deadline-timer") {
      // Part 1 finishes at 900 ms and the listener awaits Part 2 when the 15 s lookahead timer fires.
      clock += 900;
      assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
      clock += 14_100;
      expectedElapsedMs = 15_000;
      fire(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS);
      assert.equal(firstPart2.signal?.aborted, true, "timed-out attempt is aborted so the helper is reaped");
      pending.shift();
      await flush();
    } else if (mode === "timeout-error") {
      clock += 600;
      expectedElapsedMs = 600;
      await rejectNext(new DOMException("Synthesis timed out", "TimeoutError"));
      assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
    } else {
      clock += 450;
      expectedElapsedMs = 450;
      await rejectNext(new Error("Speech helper exited"));
      assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
    }
    assert.equal(synthesized.filter(text => text === "The cause was a race in the scan.").length, 2, `${mode}: retried part 2`);
    // Attempt 2 resolves while the listener awaits part 2 -> advances immediately.
    await resolveNext();
    assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 2, last: false }, mode);
    playPart(manager, instance, opened.id, 2);
    await resolveNext();
    assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 2), "accepted");
    playPart(manager, instance, opened.id, 3);
    await resolveNext();
    assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 3), "accepted");
    playPart(manager, instance, opened.id, 4);
    assert.equal(manager.event(opened.id, instance, "ended", "finished", false, 4), "accepted");
    assert.deepEqual(outcomes, ["finished"], mode);
    const synthLogs = warnings.filter(line => line.startsWith("[voice] speech synthesis "));
    assert.equal(synthLogs.length, 1, `${mode}: logs only the failed attempt`);
    const expectedReason = mode === "helper-error" ? "error" : "timeout";
    assert.match(synthLogs[0]!, new RegExp(`part=2/4 attempt=1 reason=${expectedReason} retrying=yes elapsedMs=${expectedElapsedMs} limitMs=15000 textChars=33 words=8 speed=2 .* job=${opened.id}$`, "u"));
    assert.doesNotMatch(warnings.join("\n"), /Finch|flaky|race|scan/u, "never leak spoken prose in logs");
  }
});

test("a part still synthesizing past both deadline attempts ends the answer while the listener waits between parts", async t => {
  const { manager, instance, resolveNext, fire, pending } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:r-3");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.equal(manager.speak(instance)?.id, opened.id);
  assert.equal("stop" in manager.speak(instance)!, false, "waiting for a part that may still arrive in time");
  fire(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS);
  assert.equal(pending[0]?.signal?.aborted, true, "attempt 1 aborted on timeout");
  assert.equal("stop" in manager.speak(instance)!, false, "retry attempt 2 is now in flight");
  fire(VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS);
  assert.equal(pending[1]?.signal?.aborted, true, "attempt 2 aborted on timeout");
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  // Late results from either attempt cannot restart the answer.
  pending.shift()?.resolve();
  pending.shift()?.resolve();
  await flush();
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
});

test("cancellation during Part 2 lookahead aborts promptly without retrying or logging a synthesis failure", async t => {
  for (const cancel of ["stop", "press", "revalidate", "dispose"] as const) {
    const warnings = captureWarnings(t);
    const { manager, instance, synthesized, pending, resolveNext } = harness(t);
    let valid = true;
    const { job } = answer(`final:session:s-1:cancel-${cancel}`, { valid: () => valid });
    const opened = manager.open("announcement", "", null, job)!;
    await resolveNext();
    playPart(manager, instance, opened.id, 1);
    const lookahead = pending.shift()!;
    assert.equal(lookahead.text, "The cause was a race in the scan.");
    assert.equal(lookahead.signal?.aborted, false);
    if (cancel === "stop") manager.stop(opened.id);
    else if (cancel === "press") manager.interruptForPress();
    else if (cancel === "revalidate") { valid = false; manager.revalidate(); }
    else manager.dispose();
    assert.equal(lookahead.signal?.aborted, true, `${cancel}: lookahead aborted immediately`);
    lookahead.reject(new DOMException("Aborted", "AbortError"));
    await flush();
    assert.equal(synthesized.filter(text => text === "The cause was a race in the scan.").length, 1, `${cancel}: no retry after cancel`);
    assert.deepEqual(warnings.filter(line => line.startsWith("[voice] speech synthesis ")), [], `${cancel}: no spurious failure log`);
  }
});

test("an overly long single-sentence Detailed answer splits into balanced synthesis parts and preserves job text", async t => {
  const { manager, instance, synthesized, resolveNext } = harness(t);
  const longSingleSentence =
    "The deployment finished cleanly across every regional cluster after the queue drained; " +
    "the worker metrics stayed stable throughout the rollout, while the secondary health probes confirmed zero dropped requests, " +
    "and all verification checks passed without manual intervention.";
  const { job, outcomes } = answer("final:session:s-1:long-single", { render: () => longSingleSentence });
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  assert.equal(opened.text, longSingleSentence, "job.text keeps the original line for revalidation");
  assert.ok((opened.parts ?? 1) > 1, "long single sentence splits into multiple parts");
  const totalParts = opened.parts!;
  for (let part = 1; part <= totalParts; part++) {
    const directive = manager.speak(instance);
    assert.deepEqual(directive, { id: opened.id, kind: "audio", durationMs: 900, part, last: part === totalParts });
    playPart(manager, instance, opened.id, part);
    if (part < totalParts) {
      await resolveNext();
      assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, part), "accepted");
    } else {
      assert.equal(manager.event(opened.id, instance, "ended", "finished", false, part), "accepted");
    }
  }
  assert.deepEqual(outcomes, ["finished"]);
  assert.equal(synthesized.length, totalParts);
  assert.equal(synthesized.join(" "), longSingleSentence, "every word and punctuation mark is preserved across split parts");
});

test("yielding to an incoming routing question skips retrying a failed Part 2 lookahead", async t => {
  const warnings = captureWarnings(t);
  const { manager, instance, synthesized, resolveNext, rejectNext } = harness(t);
  const { job, outcomes } = answer("final:session:s-1:yield-no-retry");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  assert.ok(manager.open("ask", "Finch or Wren?", "card-yield"));
  await rejectNext(new Error("Speech helper exited"));
  assert.equal(synthesized.filter(text => text === "The cause was a race in the scan.").length, 1, "no retry once endAfterPart is set");
  const synthLogs = warnings.filter(line => line.startsWith("[voice] speech synthesis "));
  assert.equal(synthLogs.length, 1, synthLogs.join("\n"));
  assert.match(synthLogs[0]!, /part=2\/4 attempt=1 reason=error retrying=no /u);
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.deepEqual(manager.speak(instance), { id: opened.id, stop: true });
  manager.event(opened.id, instance, "ended", "stopped");
  assert.deepEqual(outcomes, ["stopped"]);
});

test("Part 1 preparation failure logs retry and terminal exhaustion diagnostics without leaking text", async t => {
  let clock = 4_000;
  const warnings = captureWarnings(t);
  const { manager, instance, synthesized, rejectNext } = harness(t, { now: () => clock, speed: 1.5 });
  const { job, outcomes } = answer("final:session:s-1:part1-fail");
  const opened = manager.open("announcement", "", null, job)!;
  assert.equal(synthesized.length, 1);

  clock += 240;
  await rejectNext(new Error("Speech helper exited"));
  assert.equal(opened.state, "preparing", "Part 1 retries once within preparation deadline");
  assert.equal(synthesized.length, 2);

  clock += 310;
  await rejectNext(new DOMException("Synthesis timed out", "TimeoutError"));
  assert.equal(synthesized.length, 2, "no third attempt on Part 1");
  assert.equal(opened.state, "failed");
  assert.equal(manager.speak(instance), null);
  assert.deepEqual(outcomes, ["failed"]);

  const synthLogs = warnings.filter(line => line.startsWith("[voice] speech synthesis "));
  assert.equal(synthLogs.length, 2, synthLogs.join("\n"));
  assert.match(synthLogs[0]!, new RegExp(`part=1/4 attempt=1 reason=error retrying=yes elapsedMs=240 limitMs=${VOICE_SPEECH_PREPARE_LIMIT_MS} textChars=27 words=5 speed=1\\.5 .* job=${opened.id}$`, "u"));
  assert.match(synthLogs[1]!, new RegExp(`part=1/4 attempt=2 reason=timeout retrying=no elapsedMs=310 limitMs=${VOICE_SPEECH_PREPARE_LIMIT_MS} textChars=27 words=5 speed=1\\.5 .* job=${opened.id}$`, "u"));
  assert.doesNotMatch(warnings.join("\n"), /Finch|flaky|race|scan/u, "never leak spoken prose in logs");
});

test("Part 1 preparation deadline expiry aborts synthesis and logs timeout diagnostics without leaking text", async t => {
  let clock = 2_000;
  const warnings = captureWarnings(t);
  const { manager, instance, synthesized, pending, fire } = harness(t, { now: () => clock, speed: 1.25 });
  const { job, outcomes } = answer("final:session:s-1:part1-expire");
  const opened = manager.open("announcement", "", null, job)!;
  const firstAttempt = pending.shift()!;
  assert.equal(firstAttempt.signal?.aborted, false);

  clock += VOICE_SPEECH_PREPARE_LIMIT_MS;
  fire(VOICE_SPEECH_PREPARE_LIMIT_MS);
  assert.equal(firstAttempt.signal?.aborted, true, "preparation deadline aborts in-flight Part 1 synthesis");
  assert.equal(opened.state, "failed");
  assert.equal(manager.speak(instance), null);
  assert.deepEqual(outcomes, ["failed"]);

  // Late rejection after expiry must neither retry nor emit a duplicate synthesis log.
  firstAttempt.reject(new DOMException("Aborted", "AbortError"));
  await flush();
  assert.equal(synthesized.length, 1);

  const synthLogs = warnings.filter(line => line.startsWith("[voice] speech synthesis "));
  assert.equal(synthLogs.length, 1, synthLogs.join("\n"));
  assert.match(synthLogs[0]!, new RegExp(`part=1/4 attempt=1 reason=timeout retrying=no elapsedMs=${VOICE_SPEECH_PREPARE_LIMIT_MS} limitMs=${VOICE_SPEECH_PREPARE_LIMIT_MS} textChars=27 words=5 speed=1\\.25 .* job=${opened.id}$`, "u"));
  assert.doesNotMatch(warnings.join("\n"), /Finch|flaky|race|scan/u, "never leak spoken prose in logs");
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

test("a daemon stall during Part 1 playback extends the deadline so a delayed part-ended advances cleanly", async t => {
  let clock = 10_000;
  let stallMs = 0;
  const { manager, instance, resolveNext } = harness(t, { now: () => clock, eventLoopStallMs: () => stallMs });
  const { job, outcomes } = answer("final:session:s-1:part-stall");
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  await resolveNext();
  // Daemon stalls past Part 1's end deadline; delayed part-ended arrives while the stall watermark is set.
  clock += 900 + VOICE_SPEECH_END_MARGIN_MS + 500;
  stallMs = VOICE_SPEECH_STALL_THRESHOLD_MS + 1_000;
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 2, last: false });
  stallMs = 0;
  for (const part of [2, 3]) {
    playPart(manager, instance, opened.id, part);
    await resolveNext();
    assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, part), "accepted");
  }
  playPart(manager, instance, opened.id, 4);
  assert.equal(manager.event(opened.id, instance, "ended", "finished", false, 4), "accepted");
  assert.deepEqual(outcomes, ["finished"]);
});

test("a delayed attempt-1 synthesis timeout on a max-length chunk still recovers on attempt 2 inside VOICE_SPEECH_PART_WAIT_MS", async t => {
  let clock = 5_000;
  const { manager, instance, synthesized, pending, resolveNext, fire } = harness(t, { now: () => clock });
  // Build a two-part detailed answer whose Part 2 is a max-length 220-char chunk (scaled timeout = 16,000 ms).
  const part1 = "Short opening.";
  // 220 characters and 16 words (<= SPEECH_PART_MAX_WORDS = 35), so spokenSpeechParts keeps Part 2 as one chunk.
  const base = ("synchronization ").repeat(13) + "verification";
  const part2 = base.slice(0, SPEECH_PART_MAX_CHARS - 1) + ".";
  assert.equal(part2.length, SPEECH_PART_MAX_CHARS);
  const scaledLimitMs = synthesisTimeoutMs(part2);
  assert.equal(scaledLimitMs, 16_000);
  const { job, outcomes } = answer("final:session:s-1:max-chunk-stall", { render: () => `${part1} ${part2}` });
  const opened = manager.open("announcement", "", null, job)!;
  await resolveNext();
  playPart(manager, instance, opened.id, 1);
  // Part 1 ends quickly after 200 ms, while Part 2 attempt 1 is still synthesizing.
  clock += 200;
  const part1EndedAt = clock;
  assert.equal(manager.event(opened.id, instance, "part-ended", undefined, false, 1), "accepted");
  const attempt1 = pending[0]!;
  // A 5-second daemon stall delays firing attempt 1's 16 s synthesis timeout until t = 21,000 ms.
  clock += scaledLimitMs - 200 + 5_000;
  fire(scaledLimitMs);
  assert.equal(attempt1.signal?.aborted, true, "delayed attempt 1 is aborted and retried");
  pending.shift();
  await flush();
  assert.equal(synthesized.filter(text => text === part2).length, 2, "attempt 2 starts after delayed timeout");
  // Attempt 2 succeeds near its scaled 16 s deadline (~36.6 s after Part 1 ended).
  clock += scaledLimitMs - 200;
  const elapsedSincePart1End = clock - part1EndedAt;
  assert.ok(elapsedSincePart1End > 36_000, `expected >36s elapsed, got ${elapsedSincePart1End}`);
  assert.ok(elapsedSincePart1End < VOICE_SPEECH_PART_WAIT_MS,
    `elapsed ${elapsedSincePart1End} ms must stay within VOICE_SPEECH_PART_WAIT_MS (${VOICE_SPEECH_PART_WAIT_MS} ms)`);
  await resolveNext();
  assert.deepEqual(manager.speak(instance), { id: opened.id, kind: "audio", durationMs: 900, part: 2, last: true });
  playPart(manager, instance, opened.id, 2);
  assert.equal(manager.event(opened.id, instance, "ended", "finished", false, 2), "accepted");
  assert.deepEqual(outcomes, ["finished"]);
});
