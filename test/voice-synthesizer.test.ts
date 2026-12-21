import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { NeuralSynthesizer, synthesisTimeoutMs } from "../src/server/voice/synthesizer.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import {
  VOICE_SPEECH_DEFAULT_NEURAL, VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SYNTHESIS_TIMEOUT_BASE_CHARS,
  VOICE_SYNTHESIS_TIMEOUT_MAX_MS, VOICE_SYNTHESIS_TIMEOUT_MIN_MS, type VoiceSpeechVoice,
} from "../src/shared/voice-speech.ts";
import { VOICE_CONFIG_DEFAULTS, VOICE_MODEL_STATE_NONE, voiceStateOff } from "../src/shared/voice.ts";

type Message = { type: string; id: number; text?: string; speed?: number };
type Behavior = "ok" | "hang" | "crash" | Record<string, unknown>;
class Helper extends EventEmitter {
  alive = true;
  readonly messages: Message[] = [];
  constructor(private behavior: Behavior) { super(); }
  send(message: Message) {
    this.messages.push(message);
    queueMicrotask(() => {
      if (typeof this.behavior === "object") this.emit("message", { ...this.behavior, id: message.id });
      if (this.behavior === "crash") this.kill();
      if (this.behavior === "ok") this.emit("message", { id: message.id, wav: Uint8Array.of(42), durationMs: 10 });
    });
  }
  kill() { this.alive = false; this.emit("exit"); }
}
const voice = { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } as const;
function fixture(...behaviors: Behavior[]) {
  const children: Helper[] = [];
  const synth = new NeuralSynthesizer(() => "/verified", () => {
    const child = new Helper(behaviors[children.length] ?? "ok");
    children.push(child);
    return child as unknown as ChildProcess;
  });
  return { synth, children };
}

test("rejects synthesis without a verified model before starting a helper", async t => {
  const start = t.mock.fn(() => assert.fail("unexpected speech helper launch"));
  const synth = new NeuralSynthesizer(() => null, start);
  t.after(() => synth.stop());
  await assert.rejects(synth.synthesize("Steve?", voice), {
    name: "Error", message: "No verified neural voice",
  });
  assert.equal(start.mock.callCount(), 0);
});

test("starts lazily and releases the warm helper ten minutes after the last work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { synth, children } = fixture();
  assert.equal(children.length, 0);
  synth.warm();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(599_999);
  assert.ok(children[0]?.alive);
  await synth.synthesize("Steve?", voice);
  t.mock.timers.tick(599_999);
  assert.ok(children[0]?.alive);
  t.mock.timers.tick(1);
  assert.equal(children[0]?.alive, false);
  await synth.synthesize("Will?", voice);
  assert.equal(children.length, 2);
  synth.stop();
  assert.equal(children[1]?.alive, false);
});

test("retries an interrupted synthesis once, including a crash of the replacement", async () => {
  for (const replacement of ["ok", "crash"] as const) {
    const { synth, children } = fixture("crash", replacement);
    const result = synth.synthesize("Steve?", voice);
    if (replacement === "ok") assert.equal((await result).durationMs, 10);
    else await assert.rejects(result);
    assert.equal(children.length, 2);
    synth.stop();
  }
});

test("a question can finish on the loading helper after the warm-up deadline", async t => {
  const warmDeadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => warmDeadline.signal, { times: 1 });
  const { synth, children } = fixture("hang");
  t.after(() => synth.stop());
  synth.warm();
  const question = synth.synthesize("Steve?", voice);
  const helper = children[0]!;
  assert.deepEqual(helper.messages.map(m => m.type), ["warm", "synthesize"]);
  warmDeadline.abort(new DOMException("Warm-up timed out", "TimeoutError"));
  helper.emit("message", { id: helper.messages[1]!.id, wav: Uint8Array.of(7), durationMs: 20 });
  assert.deepEqual(await question, { wav: Uint8Array.of(7), durationMs: 20 });
  assert.ok(helper.alive);
  assert.equal(children.length, 1);
});

test("a timed-out warm-up releases its helper when no question joined", t => {
  const warmDeadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => warmDeadline.signal, { times: 1 });
  const { synth, children } = fixture("hang");
  t.after(() => synth.stop());
  synth.warm();
  warmDeadline.abort(new DOMException("Warm-up timed out", "TimeoutError"));
  assert.equal(children[0]?.alive, false);
});

test("rejects an explicit helper failure with the synthesis error", async t => {
  const { synth } = fixture({ failed: true });
  t.after(() => synth.stop());
  await assert.rejects(synth.synthesize("Steve?", voice), { message: "Speech synthesis failed" });
});

for (const [name, reply] of [
  ["missing WAV", { durationMs: 10 }],
  ["non-byte WAV", { wav: [42], durationMs: 10 }],
  ["non-finite duration", { wav: Uint8Array.of(42), durationMs: Infinity }],
  ["zero duration", { wav: Uint8Array.of(42), durationMs: 0 }],
] as const) {
  test(`rejects a malformed helper reply with ${name}`, async t => {
    const { synth } = fixture(reply);
    t.after(() => synth.stop());
    await assert.rejects(synth.synthesize("Steve?", voice), { message: "Invalid synthesis response" });
  });
}

test("a stalled helper fails within the scaled synthesis deadline, logs diagnostics without text, and is reaped", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = originalWarn; });
  let clock = 1000;
  const children: Helper[] = [];
  const synth = new NeuralSynthesizer(() => "/verified", () => {
    const child = new Helper("hang");
    children.push(child);
    return child as unknown as ChildProcess;
  }, () => clock);
  t.after(() => synth.stop());
  const secretText = "Confidential project phoenix update.";
  const rejected = assert.rejects(synth.synthesize(secretText, voice, { speed: 1.5, part: { index: 2, count: 4 } }), { name: "TimeoutError" });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[VOICE_SYNTHESIS_TIMEOUT_MIN_MS]]);
  clock += 15_000;
  deadline.abort(new DOMException("Synthesis timed out", "TimeoutError"));
  await rejected;
  assert.equal(children.length, 1);
  assert.equal(children[0]?.alive, false);
  const line = warnings.find(entry => entry.startsWith("[voice] speech-synthesizer failed "));
  assert.ok(line, warnings.join("\n"));
  assert.match(line, /part=2\/4 attempt=1 reason=timeout retrying=no elapsedMs=15000 timeoutMs=15000 textChars=36 words=4 speed=1\.5$/u);
  assert.doesNotMatch(warnings.join("\n"), /Confidential|phoenix/u, "never log spoken text");
});

test("synthesis timeout scales with text length at 1x cost and never shrinks at faster playback speeds", async t => {
  assert.equal(VOICE_SYNTHESIS_TIMEOUT_MIN_MS, VOICE_SPEECH_PREPARE_LIMIT_MS);
  const shortText = "CI passed on the branch.";
  const thresholdText = "a".repeat(VOICE_SYNTHESIS_TIMEOUT_BASE_CHARS);
  const mediumText = "word ".repeat(56).trim(); // 279 chars
  const longText = "word ".repeat(110).trim(); // 549 chars
  const veryLongText = "word ".repeat(200).trim(); // 999 chars
  assert.equal(synthesisTimeoutMs(shortText), VOICE_SYNTHESIS_TIMEOUT_MIN_MS);
  assert.equal(synthesisTimeoutMs(thresholdText), VOICE_SYNTHESIS_TIMEOUT_MIN_MS);
  assert.ok(synthesisTimeoutMs(mediumText) > VOICE_SYNTHESIS_TIMEOUT_MIN_MS && synthesisTimeoutMs(mediumText) < VOICE_SYNTHESIS_TIMEOUT_MAX_MS);
  assert.equal(synthesisTimeoutMs(longText), VOICE_SYNTHESIS_TIMEOUT_MAX_MS);
  assert.equal(synthesisTimeoutMs(veryLongText), VOICE_SYNTHESIS_TIMEOUT_MAX_MS);

  const requestedTimeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    requestedTimeouts.push(ms);
    return new AbortController().signal;
  });
  const { synth } = fixture();
  t.after(() => synth.stop());
  for (const speed of [1, 1.25, 1.5, 2]) {
    await synth.synthesize(mediumText, voice, { speed });
  }
  assert.deepEqual(requestedTimeouts, [
    synthesisTimeoutMs(mediumText),
    synthesisTimeoutMs(mediumText),
    synthesisTimeoutMs(mediumText),
    synthesisTimeoutMs(mediumText),
  ], "timeout is identical at 1x, 1.25x, 1.5x, and 2x because Supertonic 3 always synthesizes at 1x");
});

test("logs helper crash retries and explicit errors cleanly while staying silent on caller cancellation", async t => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = originalWarn; });

  const crashing = fixture("crash", "ok");
  t.after(() => crashing.synth.stop());
  const secret = "Private roadmap milestone details.";
  await crashing.synth.synthesize(secret, voice, { speed: 1.75, part: { index: 3, count: 5 } });
  const crashLog = warnings.find(entry => entry.includes("reason=helper-exit"));
  assert.ok(crashLog, warnings.join("\n"));
  assert.match(crashLog, /part=3\/5 attempt=1 reason=helper-exit retrying=yes .* words=4 speed=1\.75$/u);

  const failing = fixture({ failed: true });
  t.after(() => failing.synth.stop());
  const countBeforeError = warnings.length;
  await assert.rejects(failing.synth.synthesize("Another secret phrase.", voice, { speed: 2 }), { message: "Speech synthesis failed" });
  const errorLog = warnings.slice(countBeforeError).find(entry => entry.includes("reason=error"));
  assert.ok(errorLog, warnings.join("\n"));
  assert.match(errorLog, /part=1\/1 attempt=1 reason=error retrying=no .* words=3 speed=2$/u);

  const hanging = fixture("hang");
  t.after(() => hanging.synth.stop());
  const countBeforeCancel = warnings.length;
  const controller = new AbortController();
  const cancelled = assert.rejects(hanging.synth.synthesize("Cancelled secret line.", voice, { signal: controller.signal }), { name: "AbortError" });
  controller.abort();
  await cancelled;
  assert.equal(warnings.length, countBeforeCancel, "caller cancellation must not log a synthesis failure");
  assert.doesNotMatch(warnings.join("\n"), /Private|roadmap|Another|Cancelled/u, "never log spoken prose");
});

test("stopping a preparing audition immediately releases its helper for the next audition", async t => {
  const { synth, children } = fixture("hang", "ok");
  t.after(() => synth.stop());
  const audition = new AbortController();
  const discarded = assert.rejects(synth.synthesize("First audition", voice, { signal: audition.signal }), { name: "AbortError" });
  audition.abort();
  const replacement = synth.synthesize("Next audition", voice);
  assert.equal((await replacement).durationMs, 10);
  await discarded;
  assert.equal(children.length, 2);
  assert.equal(children[0]?.alive, false);
  assert.deepEqual(children.map(child => child.messages.map(m => m.text)), [["First audition"], ["Next audition"]]);
});

test("shutdown cancels outstanding work without restarting the child", async () => {
  const { synth, children } = fixture("hang");
  const work = synth.synthesize("Steve?", voice);
  synth.stop();
  await assert.rejects(work);
  assert.equal(children.length, 1);
  assert.equal(children[0]?.alive, false);
});

test("the cache keeps the 32 most recently used sentence, voice and speed combinations", async () => {
  const { synth, children } = fixture();
  for (let i = 0; i < 32; i++) await synth.synthesize(String(i), voice);
  await synth.synthesize("0", voice);
  await synth.synthesize("0", { ...voice, id: "supertonic-3/M1" });
  await synth.synthesize("0", voice);
  assert.equal(children[0]?.messages.length, 33);
  await synth.synthesize("0", voice, { speed: 2 });
  await synth.synthesize("0", voice, { speed: 2 });
  await synth.synthesize("0", voice);
  assert.deepEqual(children[0]?.messages.slice(-2).map(message => message.speed), [1, 2]);
  await synth.synthesize("1", voice);
  assert.equal(children[0]?.messages.length, 35);
  synth.stop();
});

test("resolving warms only a neural voice that could ask aloud", async t => {
  const { synth, children } = fixture();
  const config = { ...VOICE_CONFIG_DEFAULTS, whenUnsure: "ask" as "ask" | "show" };
  const store = new VoiceStateStore({ now: Date.now, config: () => config, enabled: () => true,
    speechBackend: { model: () => VOICE_MODEL_STATE_NONE, neural: () => [], synthesizer: synth } });
  const state = voiceStateOff();
  t.mock.method(store, "state", () => state);
  state.speech.voice = voice;
  state.capabilities["speech-output"] = { available: true, reason: null };
  for (const mode of ["off", "unavailable", "muted", "auto-muted", "push-to-talk"] as const) {
    state.mode = mode;
    store.warmForAsk();
  }
  state.mode = "listening";
  config.whenUnsure = "show";
  store.warmForAsk();
  config.whenUnsure = "ask";
  state.capabilities["speech-output"].available = false;
  store.warmForAsk();
  state.capabilities["speech-output"].available = true;
  for (const other of [null, { engine: "system", id: "sample" }] as Array<VoiceSpeechVoice | null>) {
    state.speech.voice = other;
    store.warmForAsk();
  }
  assert.equal(children.length, 0);
  state.speech.voice = voice;
  store.warmForAsk();
  assert.equal(children.length, 1);
  store.reset();
  assert.equal(children[0]?.alive, false);
});
