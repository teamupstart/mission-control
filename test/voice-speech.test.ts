import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, stat } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test, { before } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import {
  askAloudPossible, askSentence, resolveSpeechVoice, synthesisTimeoutMs,
  VOICE_SPEECH_CONFIRM_LIMIT_MS, VOICE_SPEECH_DEFAULT_NEURAL, VOICE_SPEECH_END_MARGIN_MS,
  VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS, VOICE_SPEECH_PART_WAIT_MS,
  VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SPEECH_STALL_GRACE_MS,
  VOICE_SPEECH_STALL_THRESHOLD_MS, VOICE_SPEECH_START_LIMIT_MS,
} from "../src/shared/voice-speech.ts";
import { SPEECH_PART_MAX_CHARS } from "../src/shared/voice-announcements.ts";
import { VOICE_CONFIG_DEFAULTS, VOICE_SPEECH_STOP_UNCONFIRMED, voiceStateOff } from "../src/shared/voice.ts";
import { VoiceSpeechManager } from "../src/server/voice/speech.ts";
import { tempDir } from "./temp-root.mjs";

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

test("two or three names form a question", () => {
  assert.deepEqual([1, 2, 3, 4].map(n => askSentence(["A", "B", "C", "D"].slice(0, n))), [null, "A or B?", "A, B or C?", null]);
});

test("automatic prefers F4 then the best English system voice; an explicit voice wins when installed and stays unavailable when missing", () => {
  const entry = (id: string, detail: string) => ({ id, name: id, detail });
  const system = ["default", "enhanced", "premium"].map(q => entry(q, q));
  const catalog = { neural: [entry(VOICE_SPEECH_DEFAULT_NEURAL, "")], system };
  const resolve = (neural = catalog.neural, installed = system) => resolveSpeechVoice(VOICE_CONFIG_DEFAULTS, { neural, system: installed }).voice?.id;
  assert.equal(resolve(), VOICE_SPEECH_DEFAULT_NEURAL);
  assert.equal(resolve([]), "premium");
  assert.equal(resolve([], system.slice(0, 2)), "enhanced");
  assert.equal(resolve([], []), undefined);
  const selected = { engine: "system", id: "enhanced" } as const;
  assert.deepEqual(resolveSpeechVoice({ ...VOICE_CONFIG_DEFAULTS, speech: { ...VOICE_CONFIG_DEFAULTS.speech, voice: selected } }, catalog),
    { voice: selected, reason: null });
  assert.equal(resolveSpeechVoice({ ...VOICE_CONFIG_DEFAULTS, speech: { ...VOICE_CONFIG_DEFAULTS.speech, voice: { engine: "system", id: "missing" } } }, catalog).voice, null);
  const state = { ...voiceStateOff(), capabilities: { "speech-output": { available: true, reason: null } } };
  const ask = { ...VOICE_CONFIG_DEFAULTS, whenUnsure: "ask" as const };
  assert.equal(askAloudPossible(ask, { ...state, mode: "listening" }), true);
  for (const mode of ["off", "muted", "auto-muted", "push-to-talk", "unavailable"] as const) assert.equal(askAloudPossible(ask, { ...state, mode }), false);
  assert.equal(askAloudPossible(VOICE_CONFIG_DEFAULTS, { ...state, mode: "listening" }), false);
  assert.equal(askAloudPossible(ask, { ...state, mode: "listening", capabilities: {} }), false);
});

test("preparing, queued, failed and expired jobs preserve handoff order", async t => {
  const home = tempDir("speech-queue-");
  const directory = join(home, "voice");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  let complete!: () => void;
  let reject!: () => void;
  const timers = new Map<() => void, number>();
  const manager = new VoiceSpeechManager({ directory, now: Date.now, changed() {},
    setTimer(fn, ms) { timers.set(fn, ms); return fn; }, clearTimer(handle) { timers.delete(handle as () => void); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: { warm() {}, stop() {}, synthesize: () => new Promise((resolve, fail) => {
      complete = () => resolve({ wav: new Uint8Array([1]), durationMs: 42 }); reject = fail;
    }) },
  });
  manager.supervised(instance, "started", proof("started"));
  const first = manager.open("ask", "First?", "A");
  const dropped = manager.open("ask", "Dropped?", "B");
  const last = manager.open("audition", "Last?", null);
  assert.ok(first && dropped && last);
  manager.stopCard("B");
  assert.equal(dropped.state, "stopped");
  complete();
  await Promise.resolve();
  assert.equal(first.state, "ready");
  assert.deepEqual(manager.speak(instance), { id: first.id, kind: "audio", durationMs: 42 });
  manager.event(first.id, instance, "started");
  const [timer, limit] = [...timers][0]!;
  assert.equal(limit, 42 + VOICE_SPEECH_END_MARGIN_MS);
  timer();
  assert.equal(first.state, "stopping");
  assert.equal(last.state, "preparing");
  manager.event(first.id, instance, "ended", "stopped");
  assert.equal(first.state, "timed-out");
  assert.equal(manager.live, last);
  reject();
  await Promise.resolve();
  assert.equal(last.state, "failed");
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "speech-holds.json"), "utf8")), []);
  const neverPlayed = manager.open("ask", "Preparing?", "C");
  assert.ok(neverPlayed);
  manager.stopCard("C");
  complete(); await Promise.resolve();
  assert.equal(neverPlayed.state, "stopped");
  assert.equal(manager.held, false);

  // A writable state directory can still refuse the atomic rename to the ledger.
  const blocked = join(directory, "speech-holds.json");
  rmSync(blocked);
  mkdirSync(blocked);
  const failed = manager.open("audition", "Cannot persist", null);
  assert.ok(failed);
  complete(); await Promise.resolve();
  assert.equal(failed.state, "failed");
  assert.equal(manager.speak(instance), null);
  manager.dispose();
});

test("stalled preparation fails on its deadline, advances the queue and discards late audio", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const home = tempDir("speech-preparation-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const complete: Array<() => void> = [];
  let stops = 0;
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"), now: Date.now, changed() {},
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: { warm() {}, stop() { stops++; }, synthesize: () => new Promise(resolve => {
      const sample = complete.length + 1;
      complete.push(() => resolve({ wav: new Uint8Array([sample]), durationMs: 25 }));
    }) },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  const first = manager.open("audition", "First?", null);
  const second = manager.open("audition", "Second?", null);
  assert.ok(first && second);
  t.mock.timers.tick(VOICE_SPEECH_PREPARE_LIMIT_MS - 1);
  assert.equal(first.state, "preparing");
  assert.equal(complete.length, 1);
  assert.equal(manager.held, false);
  t.mock.timers.tick(1);
  assert.equal(stops, 1);
  assert.deepEqual(manager.lastAudition, { id: first.id, state: "failed" });
  assert.equal(manager.live, second);
  assert.equal(complete.length, 2);
  assert.equal(manager.speak(instance), null);
  complete[1]!(); await Promise.resolve();
  complete[0]!(); await Promise.resolve();
  assert.equal(first.state, "failed");
  assert.equal(manager.audio(first.id, instance), undefined);
  assert.deepEqual(manager.audio(second.id, instance), new Uint8Array([2]));
  assert.equal(manager.speak(instance)?.id, second.id);
  assert.equal(manager.held, true);
  assert.equal(manager.event(second.id, instance, "ended"), "accepted");
  assert.equal(manager.held, false);
});

test("cancelling active preparation aborts and stops synthesis before starting the next job", async t => {
  const home = tempDir("speech-cancel-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const events: string[] = [];
  let complete!: () => void;
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"), now: Date.now, changed() {},
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: { warm() {}, stop() { events.push("stop"); }, synthesize: (text, _voice, { signal } = {}) => new Promise(resolve => {
      events.push("start " + text);
      signal?.addEventListener("abort", () => events.push("abort " + text), { once: true });
      complete = () => resolve({ wav: new Uint8Array([1]), durationMs: 10 });
    }) },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  const first = manager.open("audition", "first", null)!;
  const completeFirst = complete;
  const dropped = manager.open("audition", "unused", null)!;
  const second = manager.open("audition", "second", null)!;
  manager.stop(dropped.id);
  assert.deepEqual(events, ["start first"]);
  manager.stop(first.id);
  assert.deepEqual(events, ["start first", "abort first", "stop", "start second"]);
  assert.equal(manager.held, false);
  completeFirst(); await Promise.resolve();
  assert.equal(manager.speak(instance), null);
  assert.equal(manager.audio(first.id, instance), undefined);
  complete(); await Promise.resolve();
  assert.equal(manager.speak(instance)?.id, second.id);
  assert.equal(first.state, "stopped");
});

test("widened speech deadlines preserve stall margin and cover the synthesis retry window", () => {
  assert.equal(VOICE_SPEECH_START_LIMIT_MS, 6_000);
  assert.equal(VOICE_SPEECH_END_MARGIN_MS, 5_000);
  assert.equal(VOICE_SPEECH_CONFIRM_LIMIT_MS, 10_000);
  assert.equal(VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS, 2);
  assert.equal(VOICE_SPEECH_PART_WAIT_MS, 48_000);
  assert.ok(
    VOICE_SPEECH_PART_WAIT_MS >
      VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS * synthesisTimeoutMs("x".repeat(SPEECH_PART_MAX_CHARS)) +
      VOICE_SPEECH_END_MARGIN_MS + VOICE_SPEECH_START_LIMIT_MS,
    "part wait must outlast both max-length scaled synthesis attempts plus daemon stall and handoff slack",
  );
  const playbackSwift = readFileSync(
    new URL("../native/voice-listener/Sources/VoiceListener/Playback.swift", import.meta.url),
    "utf8",
  );
  const match = /\bstatic let defaultPartWaitMs\s*=\s*([\d_]+)\b/.exec(playbackSwift);
  assert.ok(match, "Playback.swift must declare static let defaultPartWaitMs");
  const swiftDefaultPartWaitMs = Number(match[1]!.replaceAll("_", ""));
  assert.equal(
    swiftDefaultPartWaitMs,
    VOICE_SPEECH_PART_WAIT_MS,
    "Swift Playback.defaultPartWaitMs must stay aligned with TypeScript VOICE_SPEECH_PART_WAIT_MS",
  );
});

test("event-loop stall extends playback start and end deadlines once so delayed callbacks finish cleanly", async t => {
  const home = tempDir("speech-stall-grace-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  let now = 10_000;
  let stallMs = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 0;
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.map(String).join(" ")));
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"),
    now: () => now,
    eventLoopStallMs: () => stallMs,
    changed() {},
    setTimer(fn, ms) { const id = ++nextTimerId; timers.set(id, { fn, ms }); return id; },
    clearTimer(handle) { timers.delete(handle as number); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: {
      warm() {},
      stop() {},
      synthesize: async () => ({ wav: new Uint8Array([1, 2]), durationMs: 1_000 }),
    },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));

  // Start phase: timer fires after a 2.5 s daemon stall -> extends once by VOICE_SPEECH_STALL_GRACE_MS.
  const first = manager.open("audition", "First?", null)!;
  await Promise.resolve();
  assert.equal(first.state, "ready");
  const startTimer = [...timers.values()][0]!;
  assert.equal(startTimer.ms, VOICE_SPEECH_START_LIMIT_MS);
  now += VOICE_SPEECH_START_LIMIT_MS + 2_500;
  stallMs = 2_500;
  timers.clear();
  startTimer.fn();
  assert.equal(first.state, "ready", "stalled start timer extends once instead of stopping");
  assert.equal([...timers.values()][0]?.ms, VOICE_SPEECH_STALL_GRACE_MS);

  // Delayed started callback arrives within the grace window and resets the stall budget for playout.
  stallMs = 0;
  now += 500;
  assert.equal(manager.event(first.id, instance, "started"), "accepted");
  assert.equal(first.state, "speaking");
  const endTimer = [...timers.values()][0]!;
  assert.equal(endTimer.ms, 1_000 + VOICE_SPEECH_END_MARGIN_MS);

  // End phase: daemon stalls past playBy, and delayed ended:finished arrives before timer runs.
  now += 1_000 + VOICE_SPEECH_END_MARGIN_MS + 200;
  stallMs = VOICE_SPEECH_STALL_THRESHOLD_MS + 1_000;
  assert.equal(manager.event(first.id, instance, "ended", "finished"), "accepted");
  assert.equal(first.state, "finished", "healthy finish after a daemon stall is not rewritten to timed-out");
  assert.equal(warnings.filter(line => line.startsWith("[voice] speech deadline extended ")).length, 2);

  // A genuinely wedged listener still times out once the single grace window elapses.
  stallMs = 0;
  const hung = manager.open("audition", "Hung?", null)!;
  await Promise.resolve();
  const hungStart = [...timers.values()][0]!;
  now += VOICE_SPEECH_START_LIMIT_MS + 2_000;
  stallMs = 2_000;
  timers.clear();
  hungStart.fn();
  assert.equal(hung.state, "ready");
  const graceTimer = [...timers.values()][0]!;
  assert.equal(graceTimer.ms, VOICE_SPEECH_STALL_GRACE_MS);
  now += VOICE_SPEECH_STALL_GRACE_MS + 2_000;
  timers.clear();
  graceTimer.fn();
  assert.equal(hung.state, "stopping", "a second stall does not extend indefinitely");
  assert.equal(manager.event(hung.id, instance, "ended", "stopped"), "accepted");
  assert.equal(hung.state, "timed-out");
});

test("event-loop stall extends stop confirmation once before reporting speech_stop_unconfirmed", async t => {
  const home = tempDir("speech-confirm-stall-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  let now = 20_000;
  let stallMs = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 0;
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"),
    now: () => now,
    eventLoopStallMs: () => stallMs,
    changed() {},
    setTimer(fn, ms) { const id = ++nextTimerId; timers.set(id, { fn, ms }); return id; },
    clearTimer(handle) { timers.delete(handle as number); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: {
      warm() {},
      stop() {},
      synthesize: async () => ({ wav: new Uint8Array([1]), durationMs: 500 }),
    },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));

  const active = manager.open("audition", "Active?", null)!;
  const queued = manager.open("audition", "Queued?", null)!;
  await Promise.resolve();
  assert.equal(manager.event(active.id, instance, "started"), "accepted");
  manager.stop(active.id);
  assert.equal(active.state, "stopping");
  const confirmTimer = [...timers.values()][0]!;
  assert.equal(confirmTimer.ms, VOICE_SPEECH_CONFIRM_LIMIT_MS);

  const listenerFailure = () => manager.listenerFailure;
  // Overdue timer after a daemon stall grants one grace window without failing queued jobs.
  now += VOICE_SPEECH_CONFIRM_LIMIT_MS + 2_000;
  stallMs = 2_000;
  timers.clear();
  confirmTimer.fn();
  assert.equal(listenerFailure(), null);
  assert.equal(queued.state, "preparing");
  const graceTimer = [...timers.values()][0]!;
  assert.equal(graceTimer.ms, VOICE_SPEECH_STALL_GRACE_MS);

  // If the listener confirms within the grace window, the queued job proceeds.
  stallMs = 0;
  now += 400;
  assert.equal(manager.event(active.id, instance, "ended", "stopped"), "accepted");
  await Promise.resolve();
  assert.equal(listenerFailure(), null);
  assert.equal(queued.state, "ready");

  // If confirmation still never arrives after the grace window, speech_stop_unconfirmed fires.
  manager.stop(queued.id);
  const queuedConfirm = [...timers.values()][0]!;
  now += VOICE_SPEECH_CONFIRM_LIMIT_MS + 2_000;
  stallMs = 2_000;
  timers.clear();
  queuedConfirm.fn();
  assert.equal(listenerFailure(), null);
  const queuedGrace = [...timers.values()][0]!;
  now += VOICE_SPEECH_STALL_GRACE_MS;
  timers.clear();
  queuedGrace.fn();
  assert.equal(listenerFailure()?.code, VOICE_SPEECH_STOP_UNCONFIRMED);
  assert.equal(manager.event(queued.id, instance, "ended", "stopped"), "accepted");
});

test("stall threshold boundary and independent detection paths (eventLoopStallMs vs timer overshoot and delayed stop confirm)", async t => {
  const home = tempDir("speech-stall-boundaries-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  let now = 50_000;
  let stallMs = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 0;
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"),
    now: () => now,
    eventLoopStallMs: () => stallMs,
    changed() {},
    setTimer(fn, ms) { const id = ++nextTimerId; timers.set(id, { fn, ms }); return id; },
    clearTimer(handle) { timers.delete(handle as number); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: {
      warm() {},
      stop() {},
      synthesize: async () => ({ wav: new Uint8Array([1]), durationMs: 400 }),
    },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));

  // 1. Injected stall immediately below, at, and above threshold with zero timer overshoot.
  for (const [lag, expectGrace] of [
    [VOICE_SPEECH_STALL_THRESHOLD_MS - 1, false],
    [VOICE_SPEECH_STALL_THRESHOLD_MS, true],
    [VOICE_SPEECH_STALL_THRESHOLD_MS + 1, true],
  ] as const) {
    stallMs = 0;
    const job = manager.open("audition", `Lag ${lag}?`, null)!;
    await Promise.resolve();
    const startTimer = [...timers.values()][0]!;
    now += VOICE_SPEECH_START_LIMIT_MS; // exact deadline => 0 ms timer overshoot
    stallMs = lag;
    timers.clear();
    startTimer.fn();
    if (!expectGrace) {
      assert.equal(job.state, "stopping", `lag=${lag} must not grant grace`);
      assert.equal(manager.event(job.id, instance, "ended", "stopped"), "accepted");
      assert.equal(job.state, "timed-out");
    } else {
      assert.equal(job.state, "ready", `lag=${lag} must grant one-shot grace`);
      assert.equal([...timers.values()][0]?.ms, VOICE_SPEECH_STALL_GRACE_MS);
      stallMs = 0;
      assert.equal(manager.event(job.id, instance, "started"), "accepted");
      assert.equal(manager.event(job.id, instance, "ended", "finished"), "accepted");
      assert.equal(job.state, "finished");
    }
  }

  // 2. Timer overshoot alone (eventLoopStallMs = 0): below vs at threshold.
  stallMs = 0;
  for (const [overshoot, expectGrace] of [
    [VOICE_SPEECH_STALL_THRESHOLD_MS - 1, false],
    [VOICE_SPEECH_STALL_THRESHOLD_MS, true],
  ] as const) {
    const job = manager.open("audition", `Overshoot ${overshoot}?`, null)!;
    await Promise.resolve();
    const startTimer = [...timers.values()][0]!;
    now += VOICE_SPEECH_START_LIMIT_MS + overshoot;
    timers.clear();
    startTimer.fn();
    if (!expectGrace) {
      assert.equal(job.state, "stopping", `overshoot=${overshoot} alone must not grant grace`);
      assert.equal(manager.event(job.id, instance, "ended", "stopped"), "accepted");
      assert.equal(job.state, "timed-out");
    } else {
      assert.equal(job.state, "ready", `overshoot=${overshoot} alone must grant one-shot grace`);
      assert.equal(manager.event(job.id, instance, "started"), "accepted");
      assert.equal(manager.event(job.id, instance, "ended", "finished"), "accepted");
      assert.equal(job.state, "finished");
    }
  }

  // 3. Delayed stop confirmation arriving before its timer callback under detected lag keeps queued job alive.
  const first = manager.open("audition", "First?", null)!;
  const second = manager.open("audition", "Second?", null)!;
  await Promise.resolve();
  assert.equal(manager.event(first.id, instance, "started"), "accepted");
  manager.stop(first.id);
  assert.equal(first.state, "stopping");
  // Advance past confirmBy by only 500 ms (< stall threshold), while eventLoopStallMs reports 2,000 ms lag.
  // Do NOT fire the timer callback: ended arrives directly in finish().
  now += VOICE_SPEECH_CONFIRM_LIMIT_MS + 500;
  stallMs = 2_000;
  assert.equal(manager.event(first.id, instance, "ended", "stopped"), "accepted");
  stallMs = 0;
  await Promise.resolve();
  assert.equal(manager.listenerFailure, null, "delayed stop confirm under lag must not trigger speech_stop_unconfirmed");
  assert.equal(second.state, "ready", "queued job proceeds once delayed confirmation is accepted");
  assert.equal(manager.event(second.id, instance, "started"), "accepted");
  assert.equal(manager.event(second.id, instance, "ended", "finished"), "accepted");
  assert.equal(second.state, "finished");
});

test("production monitorEventLoopDelay guards against timers-before-poll race during real event-loop stall while genuine hangs expire", {
  timeout: 25_000,
}, async t => {
  const home = tempDir("speech-real-loop-delay-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.map(String).join(" ")));
  let onChanged: (() => void) | undefined;
  // Production wiring: no injected setTimer or eventLoopStallMs, so real monitorEventLoopDelay and setTimeout run.
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"),
    now: () => performance.now(),
    changed() { onChanged?.(); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: {
      warm() {},
      stop() {},
      synthesize: async () => ({ wav: new Uint8Array([1]), durationMs: 100 }),
    },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));

  const job = manager.open("audition", "Live stall?", null)!;
  await new Promise<void>(resolve => {
    if (job.state === "ready") return resolve();
    onChanged = () => { if (job.state === "ready") { onChanged = undefined; resolve(); } };
  });
  // Arm real playback deadline at ~5,100 ms (100 ms WAV + 5,000 ms end margin).
  assert.equal(manager.event(job.id, instance, "started"), "accepted");
  assert.equal(job.state, "speaking");

  // Spawn a child that writes to a kernel pipe at ~3,600 ms (before playBy = 5,100 ms),
  // while the main thread blocks inside a poll-phase fs.stat callback from 3,100 ms to ~5,400 ms.
  // When unblocked, playBy is overdue by only ~300 ms (< 1,500 ms overshoot threshold), so ONLY
  // production monitorEventLoopDelay can save the job when libuv's timers phase runs before poll.
  const child = spawn(process.execPath, ["-e", 'setTimeout(() => process.stdout.write("ended\\n"), 3600)']);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const pipeFinished = new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => {
      try {
        assert.equal(job.state, "speaking", "overdue timer must extend grace rather than aborting before poll reads completion");
        assert.equal(manager.event(job.id, instance, "ended", "finished"), "accepted");
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    child.once("error", reject);
  });
  setTimeout(() => {
    stat(".", () => {
      const unblockAt = performance.now() + 2_300;
      while (performance.now() < unblockAt) { /* intentional synchronous event-loop stall */ }
    });
  }, 3_100).unref();

  await pipeFinished;
  assert.equal(job.state, "finished", "queued completion callback finishes cleanly after real event-loop stall");
  assert.ok(
    warnings.some(line => line.includes(`[voice] speech deadline extended phase=speaking`) && line.includes(`job=${job.id}`)),
    `expected production monitorEventLoopDelay grace log, got: ${warnings.join("\n")}`,
  );

  // Genuine hang without any event-loop stall must still expire at ~5,100 ms without granting grace.
  // Hold a referenced timer so Node's event loop stays alive while awaiting the manager's unref'd timer.
  const keepAlive = setInterval(() => {}, 60_000);
  t.after(() => clearInterval(keepAlive));
  const hung = manager.open("audition", "Real hang?", null)!;
  await new Promise<void>(resolve => {
    if (hung.state === "ready") return resolve();
    onChanged = () => { if (hung.state === "ready") { onChanged = undefined; resolve(); } };
  });
  assert.equal(manager.event(hung.id, instance, "started"), "accepted");
  await new Promise<void>(resolve => {
    if (hung.state === "stopping") return resolve();
    onChanged = () => { if (hung.state === "stopping") { onChanged = undefined; resolve(); } };
  });
  assert.ok(
    !warnings.some(line => line.includes(`[voice] speech deadline extended`) && line.includes(`job=${hung.id}`)),
    "genuine hang with healthy event loop must not receive stall grace",
  );
  assert.equal(manager.event(hung.id, instance, "ended", "stopped"), "accepted");
  assert.equal(hung.state, "timed-out");
});

test("synchronous playback deadline check accepts completion arriving before monitorEventLoopDelay refreshes while genuine hangs still expire", {
  timeout: 25_000,
}, async t => {
  const home = tempDir("speech-same-poll-stall-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.map(String).join(" ")));
  let onChanged: (() => void) | undefined;
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"),
    now: () => performance.now(),
    changed() { onChanged?.(); },
    target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
    synthesizer: {
      warm() {},
      stop() {},
      synthesize: async () => ({ wav: new Uint8Array([1]), durationMs: 100 }),
    },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));

  const job = manager.open("audition", "Same poll turn?", null)!;
  await new Promise<void>(resolve => {
    if (job.state === "ready") return resolve();
    onChanged = () => { if (job.state === "ready") { onChanged = undefined; resolve(); } };
  });
  assert.equal(manager.event(job.id, instance, "started"), "accepted");
  assert.equal(job.state, "speaking");

  const loopProbe = monitorEventLoopDelay({ resolution: 20 });
  loopProbe.enable();
  t.after(() => loopProbe.disable());

  // Block inside a poll-phase fs.stat callback from 3,100 ms to ~5,400 ms (past playBy = 5,100 ms
  // by ~300 ms), then invoke event("ended", "finished") synchronously BEFORE returning to libuv
  // so monitorEventLoopDelay has not yet sampled the 2,300 ms stall.
  let stallScheduleTimer: ReturnType<typeof setTimeout> | undefined;
  t.after(() => { if (stallScheduleTimer) clearTimeout(stallScheduleTimer); });
  await new Promise<void>((resolve, reject) => {
    stallScheduleTimer = setTimeout(() => {
      stallScheduleTimer = undefined;
      stat(".", () => {
        try {
          const unblockAt = performance.now() + 2_300;
          while (performance.now() < unblockAt) { /* intentional synchronous poll-phase stall */ }
          const sampledLagMs = loopProbe.max / 1e6;
          assert.ok(
            sampledLagMs < VOICE_SPEECH_STALL_THRESHOLD_MS,
            `expected monitorEventLoopDelay to still be stale before poll turn finishes, got ${sampledLagMs} ms`,
          );
          assert.equal(manager.event(job.id, instance, "ended", "finished"), "accepted");
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    }, 3_100);
  });

  assert.equal(job.state, "finished", "completion arriving before monitorEventLoopDelay refreshes must finish cleanly");
  assert.ok(
    warnings.some(line => line.includes(`[voice] speech deadline extended phase=speaking`) && line.includes(`job=${job.id}`)),
    `expected stall grace extension log, got: ${warnings.join("\n")}`,
  );

  // Without an event-loop stall, a genuine hang must still expire cleanly at ~5,100 ms without grace.
  // Hold a referenced timer so Node's event loop stays alive while awaiting the manager's unref'd timer.
  const keepAlive = setInterval(() => {}, 60_000);
  t.after(() => clearInterval(keepAlive));
  const hung = manager.open("audition", "Genuine hang after same-poll test?", null)!;
  await new Promise<void>(resolve => {
    if (hung.state === "ready") return resolve();
    onChanged = () => { if (hung.state === "ready") { onChanged = undefined; resolve(); } };
  });
  assert.equal(manager.event(hung.id, instance, "started"), "accepted");
  await new Promise<void>(resolve => {
    if (hung.state === "stopping") return resolve();
    onChanged = () => { if (hung.state === "stopping") { onChanged = undefined; resolve(); } };
  });
  assert.ok(
    !warnings.some(line => line.includes(`[voice] speech deadline extended`) && line.includes(`job=${hung.id}`)),
    "genuine hang with healthy event loop must not receive stall grace",
  );
  assert.equal(manager.event(hung.id, instance, "ended", "stopped"), "accepted");
  assert.equal(hung.state, "timed-out");
});
