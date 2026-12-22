import { EventEmitter, once } from "node:events";
import type { ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { VOICE_LISTENER_UNCONFIRMED_GRACE_MS, VoiceListener } from "../src/main/voice-listener.ts";
import {
  KEY_UP_SHELL_REPORT_RETRY_DELAYS_MS, KEY_UP_SHELL_REPORT_TIMEOUT_MS,
  postEdgeShellReport, postShellReportWithRetry, SHELL_REPORT_RETRY_DELAYS_MS, SHELL_REPORT_TIMEOUT_MS,
} from "../src/main/voice-shell-report.ts";
import { ShellVoiceStateSchema } from "../src/main/voice-state-schema.ts";
import { voiceStateOff, type VoiceState } from "../src/shared/voice.ts";
import { tempDir } from "./temp-root.mjs";

test("the shell owns one granted listener per ready model, retries crashes and drains before shutdown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const models: string[] = [];
  const signals: string[] = [];
  const diagnostics: string[] = [];
  let child = new EventEmitter();
  const listener = new VoiceListener(directory => {
    models.push(directory);
    child = new EventEmitter();
    return Object.assign(child, {
      pid: models.length === 1 ? undefined : 100 + models.length,
      kill: (signal: string) => signals.push(signal),
    }) as unknown as ChildProcess;
  }, line => diagnostics.push(line));
  const state: VoiceState = voiceStateOff();
  listener.update(state, true);
  state.mode = "unavailable";
  listener.update(state, true);
  state.model = { ...state.model, status: "ready", backend: "fluidaudio", directory: "/model/a" };
  listener.update(state, false);
  assert.deepEqual(models, []);
  listener.update(state, true);
  state.mode = "muted";
  listener.update(state, true);
  assert.deepEqual(models, ["/model/a"]);
  child.emit("error", Object.assign(new Error("spawn path should stay private"), {code: "EACCES"}));
  child.emit("close", -13, null);
  t.mock.timers.tick(499);
  assert.equal(models.length, 1);
  t.mock.timers.tick(1);
  assert.equal(models.length, 2);
  child.emit("close", 1, null);
  t.mock.timers.tick(999);
  assert.equal(models.length, 2);
  t.mock.timers.tick(1);
  state.model.directory = "/model/b";
  listener.update(state, true);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(models.length, 3);
  child.emit("close", 0, null);
  assert.equal(models.at(-1), "/model/b");
  const stopped = listener.stop();
  let drained = false;
  void stopped.then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  t.mock.timers.tick(2000);
  assert.equal(signals.at(-1), "SIGKILL");
  child.emit("close", null, "SIGKILL");
  await stopped;
  assert.deepEqual(diagnostics, [
    'Voice listener launch pid=none modelRevision="a"',
    "Voice listener close pid=none code=-13 signal=none requested=false error=EACCES",
    "Voice listener retry pid=none attempt=1 delayMs=500",
    'Voice listener launch pid=102 modelRevision="a"',
    "Voice listener close pid=102 code=1 signal=none requested=false",
    "Voice listener retry pid=102 attempt=2 delayMs=1000",
    'Voice listener launch pid=103 modelRevision="a"',
    "Voice listener close pid=103 code=0 signal=none requested=true",
    'Voice listener launch pid=104 modelRevision="b"',
    "Voice listener close pid=104 code=none signal=SIGKILL requested=true",
  ]);
  assert.ok(drained);
  listener.update(state, true);
  t.mock.timers.tick(5000);
  assert.equal(models.length, 4);
});

test("an already-exited asynchronous launch cannot signal its replacement or finish its shutdown", async () => {
  let deliver!: (child: ChildProcess) => void;
  const launching = new Promise<ChildProcess>(resolve => { deliver = resolve; });
  const signals: string[] = [];
  const replacement = Object.assign(new EventEmitter(), { kill: (signal: string) => signals.push(signal) });
  const listener = new VoiceListener(directory => directory === "/a" ? launching : replacement as unknown as ChildProcess, () => {});
  const state = voiceStateOff();
  state.mode = "listening";
  state.model = { ...state.model, status: "ready", backend: "fluidaudio", directory: "/a" };
  listener.update(state, true);
  state.model.directory = "/b";
  listener.update(state, true);
  deliver(Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null }) as ChildProcess);
  await launching;
  assert.equal(replacement.listenerCount("close"), 1);
  assert.deepEqual(signals, []);

  let drained = false;
  const stopped = listener.stop().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(drained, false);
  replacement.emit("close", 0, null);
  await stopped;
});

test("switching voice off disarms a pending retry", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let starts = 0;
  const child = new EventEmitter();
  const listener = new VoiceListener(() => { starts++; return child as ChildProcess; });
  const off = voiceStateOff();
  listener.update({ ...off, mode: "unavailable", model: { ...off.model, directory: "/a", status: "ready", backend: "fluidaudio" } }, true);
  child.emit("close", 1);
  listener.update(off, true);
  t.mock.timers.tick(5000);
  assert.equal(starts, 1);
});

test("an unconfirmed stop code replaces once after grace regardless of display text and waits for actual close", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const signals: string[] = [];
  const children: EventEmitter[] = [];
  const listener = new VoiceListener(() => {
    const child = new EventEmitter();
    children.push(child);
    return Object.assign(child, {kill: (signal: string) => signals.push(signal)}) as unknown as ChildProcess;
  }, () => {});
  const state = voiceStateOff();
  state.mode = "listening";
  state.model = {...state.model, status: "ready", backend: "fluidaudio", directory: "/model"};
  listener.update(state, true);
  state.capabilities.listener = {available: false, reason: "the listener did not confirm that speech had stopped"};
  listener.update(ShellVoiceStateSchema.parse(state), true);
  assert.deepEqual(signals, []);
  state.capabilities.listener = {available: false, code: "speech_stop_unconfirmed", reason: "The stop deadline passed."};
  const missedStop = ShellVoiceStateSchema.parse(state);
  listener.update(missedStop, true);
  listener.update(missedStop, true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS - 1);
  assert.deepEqual(signals, [], "does not kill before the unconfirmed grace window elapses");
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(2500);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(children.length, 1);
  children[0]!.emit("close", null, "SIGKILL");
  t.mock.timers.tick(500);
  listener.update(missedStop, true);
  assert.equal(children.length, 2);
  assert.equal(signals.length, 2);
  const stopped = listener.stop();
  children[1]!.emit("close", 0);
  await stopped;
});

test("clearing speech_stop_unconfirmed within grace keeps a healthy listener alive", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals: string[] = [];
  const children: EventEmitter[] = [];
  const listener = new VoiceListener(() => {
    const child = new EventEmitter();
    children.push(child);
    return Object.assign(child, { kill: (signal: string) => signals.push(signal) }) as unknown as ChildProcess;
  }, () => {});
  const healthy = ShellVoiceStateSchema.parse({
    ...voiceStateOff(),
    mode: "listening",
    model: { status: "ready", backend: "fluidaudio", directory: "/model" },
    capabilities: { listener: { available: true, reason: null } },
  });
  const unconfirmed = ShellVoiceStateSchema.parse({
    ...healthy,
    capabilities: { listener: { available: false, code: "speech_stop_unconfirmed", reason: "The stop deadline passed." } },
  });
  listener.update(healthy, true);
  listener.update(unconfirmed, true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS - 100);
  assert.deepEqual(signals, []);
  listener.update(healthy, true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS * 2);
  assert.deepEqual(signals, [], "transient stop-unconfirmed cleared in flight must not kill the listener");
  assert.equal(children.length, 1);
  const stopped = listener.stop();
  children[0]!.emit("close", 0);
  await stopped;
});

test("unconfirmed-stop grace timer is invalidated on directory change, child exit, and shutdown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children: Array<{ emitter: EventEmitter; signals: string[] }> = [];
  const listener = new VoiceListener(() => {
    const emitter = new EventEmitter();
    const signals: string[] = [];
    children.push({ emitter, signals });
    return Object.assign(emitter, { kill: (signal: string) => signals.push(signal) }) as unknown as ChildProcess;
  }, () => {});
  const makeState = (directory: string, unconfirmed: boolean) => ShellVoiceStateSchema.parse({
    ...voiceStateOff(),
    mode: "listening",
    model: { status: "ready", backend: "fluidaudio", directory },
    capabilities: {
      listener: unconfirmed
        ? { available: false, code: "speech_stop_unconfirmed", reason: "The stop deadline passed." }
        : { available: true, reason: null },
    },
  });

  // 1. Directory change while grace timer is pending must clear it so replacement is never signaled.
  listener.update(makeState("/model-a", false), true);
  listener.update(makeState("/model-a", true), true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS - 100);
  listener.update(makeState("/model-b", true), true);
  assert.deepEqual(children[0]!.signals, ["SIGTERM"]);
  children[0]!.emitter.emit("close", 0, "SIGTERM");
  assert.equal(children.length, 2);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS * 2);
  assert.deepEqual(children[1]!.signals, [], "stale grace timer from previous model directory must not signal replacement");

  // 2. Child exit while grace timer is pending must clear it so retry replacement is never signaled.
  listener.update(makeState("/model-b", false), true);
  listener.update(makeState("/model-b", true), true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS - 100);
  children[1]!.emitter.emit("close", 1, null);
  t.mock.timers.tick(500);
  assert.equal(children.length, 3);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS * 2);
  assert.deepEqual(children[2]!.signals, [], "stale grace timer from exited child must not signal retry replacement");

  // 3. Supervisor stop() while grace timer is pending must clear it without extra signals.
  listener.update(makeState("/model-b", false), true);
  listener.update(makeState("/model-b", true), true);
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS - 100);
  const stopped = listener.stop();
  assert.deepEqual(children[2]!.signals, ["SIGTERM"]);
  children[2]!.emitter.emit("close", 0, "SIGTERM");
  await stopped;
  t.mock.timers.tick(VOICE_LISTENER_UNCONFIRMED_GRACE_MS * 2);
  assert.deepEqual(children[2]!.signals, ["SIGTERM"]);
  assert.equal(children.length, 3);
});

test("postShellReportWithRetry verifies retry bounds, HTTP 408/429/503 recovery, timeouts, lifetime abort, and key-up edge contract", async t => {
  assert.equal(SHELL_REPORT_TIMEOUT_MS, 7_000);
  assert.deepEqual(SHELL_REPORT_RETRY_DELAYS_MS, [0, 300]);
  assert.equal(KEY_UP_SHELL_REPORT_TIMEOUT_MS, 500);
  assert.deepEqual(KEY_UP_SHELL_REPORT_RETRY_DELAYS_MS, [0, 100, 250]);

  // 1. Recovers from undefined and retryable HTTP 408/429/503 with fresh payloads.
  for (const firstFailure of [undefined, { ok: false, status: 408 }, { ok: false, status: 429 }, { ok: false, status: 503 }] as const) {
    const waits: number[] = [];
    const sent: number[] = [];
    let seq = 0;
    const recovered = await postShellReportWithRetry({
      report: () => ++seq,
      post: async payload => {
        sent.push(payload);
        return sent.length === 1 ? firstFailure : { ok: true, status: 200 };
      },
      shouldContinue: () => true,
      lifetime: new AbortController().signal,
      wait: async ms => { waits.push(ms); },
    });
    assert.deepEqual(recovered, { accepted: true, relevant: true, status: 200 });
    assert.deepEqual(sent, [1, 2], "re-samples a fresh report payload on routine retry");
    assert.deepEqual(waits, [300]);
  }

  // 2. Persistent retryable failure exhausts configured retry delays and reports terminal failure.
  const exhaustWaits: number[] = [];
  let exhaustAttempts = 0;
  const exhausted = await postShellReportWithRetry({
    report: () => ++exhaustAttempts,
    post: async () => ({ ok: false, status: 503 }),
    shouldContinue: () => true,
    lifetime: new AbortController().signal,
    wait: async ms => { exhaustWaits.push(ms); },
  });
  assert.deepEqual(exhausted, { accepted: false, relevant: true, status: 503 });
  assert.equal(exhaustAttempts, 2);
  assert.deepEqual(exhaustWaits, [300]);

  // 3. Non-retryable 4xx stops immediately without backoff.
  let clientErrors = 0;
  const nonRetryable = await postShellReportWithRetry({
    report: () => ({}),
    post: async () => { clientErrors++; return { ok: false, status: 401 }; },
    shouldContinue: () => true,
    lifetime: new AbortController().signal,
    wait: async () => assert.fail("must not back off on HTTP 401"),
  });
  assert.deepEqual(nonRetryable, { accepted: false, relevant: true, status: 401 });
  assert.equal(clientErrors, 1);

  // 4. Supersession via shouldContinue stops retries immediately.
  let active = true;
  let supersededAttempts = 0;
  const superseded = await postShellReportWithRetry({
    report: () => ({}),
    post: async () => { supersededAttempts++; active = false; return { ok: false, status: 503 }; },
    shouldContinue: () => active,
    lifetime: new AbortController().signal,
    wait: async () => assert.fail("must not retry after being superseded"),
  });
  assert.deepEqual(superseded, { accepted: false, relevant: false });
  assert.equal(supersededAttempts, 1);

  // 5. Real lifetime AbortController cancels both in-flight post signal and pending backoff wait.
  const lifetimeInFlight = new AbortController();
  let inFlightSignalAborted = false;
  let inFlightAttempts = 0;
  const abortedInFlight = await postShellReportWithRetry({
    report: () => ({}),
    post: async (_payload, signal) => {
      inFlightAttempts++;
      lifetimeInFlight.abort();
      inFlightSignalAborted = signal.aborted;
      return undefined;
    },
    shouldContinue: () => true,
    lifetime: lifetimeInFlight.signal,
    wait: async () => assert.fail("must not enter retry wait after lifetime abort"),
  });
  assert.equal(inFlightSignalAborted, true);
  assert.equal(inFlightAttempts, 1);
  assert.deepEqual(abortedInFlight, { accepted: false, relevant: false });

  const lifetimeDuringBackoff = new AbortController();
  let backoffAttempts = 0;
  const backoffPromise = postShellReportWithRetry({
    report: () => ({}),
    post: async () => { backoffAttempts++; return { ok: false, status: 503 }; },
    shouldContinue: () => true,
    lifetime: lifetimeDuringBackoff.signal,
    retryDelaysMs: [0, 5_000],
  });
  setTimeout(() => lifetimeDuringBackoff.abort(), 20);
  const abortedBackoff = await backoffPromise;
  assert.equal(backoffAttempts, 1);
  assert.deepEqual(abortedBackoff, { accepted: false, relevant: false });

  // Keep the event loop referenced while awaiting AbortSignal.timeout() (whose timer is unref'd in Node).
  const activeKeepAlives = new Set<ReturnType<typeof setInterval>>();
  t.after(() => {
    for (const handle of activeKeepAlives) clearInterval(handle);
    activeKeepAlives.clear();
  });
  const waitForAbort = async (signal: AbortSignal) => {
    if (signal.aborted) return;
    const keepAlive = setInterval(() => {}, 60_000);
    activeKeepAlives.add(keepAlive);
    try {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    } finally {
      clearInterval(keepAlive);
      activeKeepAlives.delete(keepAlive);
    }
  };

  // 6. Real per-attempt AbortSignal.timeout fires on a hung attempt and recovers on retry.
  let timedOutSignal = false;
  let timeoutAttempts = 0;
  const timeoutRecovered = await postShellReportWithRetry({
    report: () => ++timeoutAttempts,
    post: async (_payload, signal) => {
      if (timeoutAttempts === 1) {
        await waitForAbort(signal);
        timedOutSignal = signal.aborted;
        return undefined;
      }
      return { ok: true, status: 200 };
    },
    shouldContinue: () => true,
    lifetime: new AbortController().signal,
    timeoutMs: 25,
    retryDelaysMs: [0, 5],
  });
  assert.equal(timedOutSignal, true);
  assert.equal(timeoutAttempts, 2);
  assert.deepEqual(timeoutRecovered, { accepted: true, relevant: true, status: 200 });

  // 7. Caller edge helper preserves key-up's 500 ms timeout, [0, 100, 250] ms delays, and original edge timestamp.
  const keyUpEdge = { pushToTalk: false, reportedAtHostUs: 987_654_321 };
  const keyUpWaits: number[] = [];
  const keyUpPayloads: Array<typeof keyUpEdge> = [];
  const keyUpStart = performance.now();
  const keyUpResult = await postEdgeShellReport(keyUpEdge, {
    post: async (payload, signal) => {
      keyUpPayloads.push(payload);
      if (keyUpPayloads.length === 1) {
        await waitForAbort(signal);
        assert.equal(signal.aborted, true);
        return undefined;
      }
      return { ok: false, status: 503 };
    },
    shouldContinue: () => true,
    lifetime: new AbortController().signal,
    wait: async ms => { keyUpWaits.push(ms); },
  });
  const keyUpFirstAttemptMs = performance.now() - keyUpStart;
  assert.ok(keyUpFirstAttemptMs >= 450 && keyUpFirstAttemptMs < 2_500,
    `key-up timeout should fire near 500 ms, took ${Math.round(keyUpFirstAttemptMs)} ms`);
  assert.deepEqual(keyUpWaits, [100, 250]);
  assert.equal(keyUpPayloads.length, 3);
  assert.ok(keyUpPayloads.every(p => p === keyUpEdge && p.reportedAtHostUs === 987_654_321),
    "key-up retries must reuse the exact captured edge and original timestamp");
  assert.deepEqual(keyUpResult, { accepted: false, relevant: true, status: 503 });

  // Key-down uses routine [0, 300] ms schedule while reusing the captured edge.
  const keyDownEdge = { pushToTalk: true, reportedAtHostUs: 123_456_789 };
  const keyDownWaits: number[] = [];
  const keyDownPayloads: Array<typeof keyDownEdge> = [];
  const keyDownResult = await postEdgeShellReport(keyDownEdge, {
    post: async payload => {
      keyDownPayloads.push(payload);
      return keyDownPayloads.length === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 };
    },
    shouldContinue: () => true,
    lifetime: new AbortController().signal,
    wait: async ms => { keyDownWaits.push(ms); },
  });
  assert.deepEqual(keyDownWaits, [300]);
  assert.deepEqual(keyDownPayloads, [keyDownEdge, keyDownEdge]);
  assert.deepEqual(keyDownResult, { accepted: true, relevant: true, status: 200 });
});

test("confined launch records its OS identity and replays its exit before it can reuse the slot", {
  skip: process.platform !== "darwin", timeout: 20000,
}, async t => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { statSync, readFileSync, existsSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { MacListenerSupervisor, hasPendingMacListenerRecovery } = await import("../src/server/voice/macos-supervisor.ts");
  const { createVoiceSupervisor, supervisorIssuer } = await import("../src/server/voice/supervisor-auth.ts");
  const { voiceProcessBirth } = await import("../src/server/voice/process-birth.ts");
  const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
  ensureNativeStateLockAddon();
  const home = tempDir("mc-speech-supervisor-");
  const slot = join(home, "voice", "supervised", "dev.json");
  const read = () => JSON.parse(readFileSync(slot, "utf8"));
  const signer = createVoiceSupervisor("dev", generateKeyPairSync("ed25519").privateKey);
  let online = true;
  let exited = false;
  let starts = 0;
  let exitAttempts = 0;
  let instance: string | undefined;
  const supervisor = new MacListenerSupervisor(home, "dev", signer, "/bin/cat", async (id, state, proof) => {
    assert.equal(supervisorIssuer(id, state, proof)?.name, "dev");
    if (state === "started") {
      starts++;
      assert.equal(read().pid, undefined);
      assert.ok(read().instance === id && id !== instance);
      instance = id;
    } else {
      exitAttempts++;
      assert.ok(exited);
      assert.ok(id === instance);
      if (!online) throw new Error("Daemon offline");
    }
  });
  t.after(async () => {
    await supervisor.close();
    signer.pauseExitRetries();
    rmSync(home, {recursive: true, force: true});
  });
  assert.equal(hasPendingMacListenerRecovery(home), false);
  const first = await supervisor.start(process.env);
  t.after(() => first.kill());
  assert.equal(read().pid, first.pid);
  assert.equal(read().startedAt, voiceProcessBirth(first.pid!));
  assert.equal(statSync(slot).mode & 0o777, 0o600);
  assert.equal(statSync(join(slot, "..")).mode & 0o777, 0o700);
  online = false;
  first.once("exit", () => { exited = true; });
  const close = once(first, "close");
  first.kill();
  assert.equal(exitAttempts, 0);
  await close;
  await t.waitFor(() => assert.ok(exitAttempts > 0));
  assert.ok(existsSync(slot));
  assert.equal(hasPendingMacListenerRecovery(home), true, "a deferred signer is needed to recover the earlier run");
  await assert.rejects(supervisor.start(process.env));
  assert.equal(starts, 1);
  online = true;
  supervisor.reconnect();
  await t.waitFor(() => assert.equal(existsSync(slot), false));
  assert.equal(hasPendingMacListenerRecovery(home), false);
  const second = await supervisor.start(process.env);
  assert.equal(starts, 2);
  const done = once(second, "close");
  second.kill();
  await done;
  await t.waitFor(() => assert.equal(existsSync(slot), false));
});

test("recovery stops a verified prior process, preserves a live peer, and handles incomplete records conservatively", {
  skip: process.platform !== "darwin", timeout: 20000,
}, async t => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { spawn, execFileSync } = await import("node:child_process");
  const { MacListenerSupervisor } = await import("../src/server/voice/macos-supervisor.ts");
  const { createVoiceSupervisor } = await import("../src/server/voice/supervisor-auth.ts");
  const { writeVoiceRecord } = await import("../src/server/voice/recovery-files.ts");
  const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
  ensureNativeStateLockAddon();
  const home = tempDir("mc-recovery-");
  const helper = join(home, "recovery-player-" + process.pid);
  execFileSync("xcrun", ["clang", "-x", "c", "-", "-o", helper], {
    input: "#include <unistd.h>\nint main(void) { write(1, \"ready\", 5); for (;;) pause(); }",
  });
  const slot = join(home, "voice/supervised/shell.json");
  const peer = join(home, "voice/supervised/dev.json");
  const signer = createVoiceSupervisor("shell", generateKeyPairSync("ed25519").privateKey);
  const dev = createVoiceSupervisor("dev", generateKeyPairSync("ed25519").privateKey);
  const children: ChildProcess[] = [];
  const exits: string[] = [];
  const supervisor = new MacListenerSupervisor(home, "shell", signer, helper, async (id, event) => {
    if (event === "exited") exits.push(id);
  });
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close");
      child.kill();
      await closed;
    }));
    await supervisor.close();
    signer.pauseExitRetries();
    dev.pauseExitRetries();
    rmSync(home, {recursive: true, force: true});
  });
  const prior = await signer.launch(home, helper, [], process.env, async () => {}, (instance, pid, startedAt) => {
    assert.ok(writeVoiceRecord(home, slot, {instance, pid, startedAt}));
  });
  children.push(prior.child);
  const peerChild = await dev.launch(home, helper, [], process.env, async () => {}, (instance, pid, startedAt) => {
    assert.ok(writeVoiceRecord(home, peer, {instance, pid, startedAt}));
  });
  children.push(peerChild.child);
  await Promise.all([once(prior.child.stdout, "data"), once(peerChild.child.stdout, "data")]);
  const peerOriginal = readFileSync(peer, "utf8");
  signer.pauseExitRetries();
  dev.pauseExitRetries();
  await t.waitFor(async () => {
    await supervisor.recoverPrevious();
    assert.equal(existsSync(slot), false);
  });
  assert.ok(prior.child.signalCode);
  assert.ok(exits.includes(prior.instance));
  assert.equal(readFileSync(peer, "utf8"), peerOriginal);
  assert.equal(peerChild.child.signalCode, null);

  writeFileSync(slot, "unreadable");
  await assert.rejects(supervisor.recoverPrevious(), /Waiting/);
  assert.ok(existsSync(slot));
  const peerClosed = once(peerChild.child, "close");
  peerChild.child.kill();
  await peerClosed;
  // The originating supervisor has signed its OS-observed exit, but is offline.
  await supervisor.recoverPrevious();
  assert.ok(exits.includes(peerChild.instance));
  assert.equal(existsSync(peer), false);
  assert.equal(existsSync(slot), false);

  const unrelated = spawn(helper, []);
  children.push(unrelated);
  await once(unrelated, "spawn");
  const stale = JSON.parse(peerOriginal);
  assert.ok(writeVoiceRecord(home, peer, {...stale, pid: unrelated.pid, startedAt: "earlier birth"}));
  await supervisor.recoverPrevious();
  assert.equal(existsSync(peer), false);
  assert.equal(unrelated.signalCode, null);

  assert.ok(writeVoiceRecord(home, peer, {instance: peerChild.instance}));
  await supervisor.recoverPrevious();
  assert.ok(existsSync(peer), "PID-less peer needs proof no executable remains");
  const gone = once(unrelated, "close");
  unrelated.kill();
  await gone;
  await supervisor.recoverPrevious();
  assert.equal(existsSync(peer), false);
});

test("the shell writes ordered timestamped edges to the running listener without a daemon acknowledgement", async () => {
  const messages: string[] = [];
  const stdin = Object.assign(new EventEmitter(), { writable: true, write: (line: string) => messages.push(line) });
  const child = Object.assign(new EventEmitter(), { stdin, kill() { queueMicrotask(() => child.emit("close")); } });
  const listener = new VoiceListener(() => child as unknown as ChildProcess, () => {});
  listener.update({ mode: "waiting-for-key", model: { status: "ready", backend: "fluidaudio", directory: "/model" } }, true);
  listener.holdEdge({ session: "session", press: 1001, action: "start" });
  listener.holdEdge({ session: "session", press: 1001, action: "release", release: 2002 });
  listener.holdEdge({ session: "session", press: 3003, action: "start" });
  listener.holdEdge({ session: "session", press: 3003, action: "cancel" });
  assert.deepEqual(messages.map(line => JSON.parse(line)), [
    { session: "session", press: 1001, action: "start" },
    { session: "session", press: 1001, action: "release", release: 2002 },
    { session: "session", press: 3003, action: "start" },
    { session: "session", press: 3003, action: "cancel" },
  ]);
  await listener.stop();
});

test("a pipe write error terminates the current listener and blocks further edges during shutdown", async () => {
  const signals: string[] = [];
  const writes: string[] = [];
  const stdin = Object.assign(new EventEmitter(), { writable: true, write: (line: string) => writes.push(line) });
  const child = Object.assign(new EventEmitter(), { stdin, kill: (signal: string) => signals.push(signal) });
  const listener = new VoiceListener(() => child as unknown as ChildProcess, () => {});
  listener.update({ mode: "waiting-for-key", model: { status: "ready", backend: "fluidaudio", directory: "/model" } }, true);
  listener.holdEdge({ session: "session", press: 1, action: "start" });
  stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  assert.deepEqual(signals, ["SIGTERM"]);
  listener.holdEdge({ session: "session", press: 1, action: "cancel" });
  listener.holdEdge({ session: "session", press: 2, action: "start" });
  assert.equal(writes.length, 1);
  const stopped = listener.stop();
  child.emit("close", null, "SIGTERM");
  await stopped;
});
