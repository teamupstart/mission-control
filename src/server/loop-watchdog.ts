/**
 * The daemon's event-loop stall watchdog, main-thread half.
 *
 * Issue #1843: the daemon's loop stops for minutes at a time, every request made in that window
 * looks like a frozen dashboard, and nothing records why. This module keeps three instruments:
 *
 *   - a heartbeat in shared memory, which the worker in `loop-watchdog-capture.ts` reads. When
 *     it stops moving for the threshold, the worker tries, outside the capture cooldown, to
 *     record a CPU profile of the main thread and a snapshot of its JavaScript stack into a
 *     report under the state directory. Both reach the main thread only when it takes the
 *     inspector's interrupt: inside the stall while it is still running JavaScript, but only
 *     after it when the stall is one long native call, and they are then marked stale rather
 *     than used;
 *   - `monitorEventLoopDelay`, whose percentiles go into every stall record and into a periodic
 *     summary line;
 *   - the heartbeat timer's own drift, which still notices a stall after the fact while the
 *     worker is not running: it could not start, or it failed or exited later.
 *
 * Each finished stall is one timestamped `[watchdog] event_loop_blocked` line and one call to
 * `onStall`, which the daemon turns into a `mission.daemon.loop_stall` telemetry fact. A healthy
 * loop costs two quarter-second timers and the histogram's own native timer, and writes nothing
 * but the summary line.
 *
 * Nothing here touches the database, so a test can run it in-process against a temp directory.
 */
import { monitorEventLoopDelay, performance, type IntervalHistogram } from "node:perf_hooks";
import { mkdirSync } from "node:fs";
import { url as inspectorUrl } from "node:inspector";
import { Worker } from "node:worker_threads";
import { STDOUT_LINE_STATE } from "./log-timestamps.ts";
import type {
  InspectorFault, LoopStallCapture, LoopStallMessage, LoopWatchdogReadyMessage, LoopWatchdogWorkerData,
} from "./loop-watchdog-capture.ts";
import {
  LOOP_DELAY_SUMMARY_MS,
  LOOP_STALL_CAPTURE_COOLDOWN_MS,
  LOOP_STALL_REPORTS_KEPT,
  LOOP_STALL_REPORTS_MAX_BYTES,
  LOOP_STALL_MAX_PROFILE_MS,
  LOOP_WATCHDOG_HEARTBEAT_MS,
  HEARTBEAT_SLOTS,
  heartbeatTimeSlot,
  LOOP_WATCHDOG_POLL_MS,
} from "./loop-watchdog-policy.ts";

export interface LoopStallRecord {
  startedAt: number;
  /** Awake time the main thread spent without yielding, in ms. */
  blockedMs: number;
  /** `unavailable`: the worker was not running, so this was noticed afterwards with no stack. */
  capture: LoopStallCapture | "unavailable";
  reportPath: string | null;
  /**
   * The snapshot's innermost frame when the snapshot is fresh and has one; otherwise the innermost
   * frame of the profile's hottest call path, when the profile is attributable to the stall; null
   * when neither is, or the capture did not succeed.
   */
  topFrame: string | null;
  /** Why the capture failed, when `capture` is `failed`. */
  error: string | null;
  /**
   * Loop-delay percentiles, in ms, over the current summary window, or the larger of the current
   * and previous windows' values for a stall that started before the last summary reset.
   */
  p99DelayMs: number;
  maxDelayMs: number;
}

export interface LoopWatchdogOptions {
  thresholdMs: number;
  reportDir: string;
  onStall?: (record: LoopStallRecord) => void;
  /** Receives every line. Defaults to `console.log`, whose daemon stream adds the timestamp (`log-timestamps.ts`). */
  log?: (line: string) => void;
  /** Whether the worker writes its in-stall line straight to fd 1. Defaults to true. */
  workerLogsToStdout?: boolean;
  cooldownMs?: number;
  /** The longest CPU profile one capture records. */
  maxProfileMs?: number;
  reportsKept?: number;
  reportsMaxBytes?: number;
  summaryEveryMs?: number;
  /** Test seam: one of the worker's inspector steps fails. */
  inspectorFaultForTest?: InspectorFault;
  /** Test seam: whether another debugger can attach; the daemon reads `inspector.url()`. */
  debuggerAttachableForTest?: boolean;
  /** Test seam: the running worker throws or exits after this long. */
  workerFaultForTest?: { kind: "error" | "exit"; afterMs: number };
  /**
   * Test seam: how far, in microseconds, `process.hrtime` runs ahead of V8's profile clock, as it
   * does on a Mac by every second it has slept since boot. Both threads' hrtime reads are shifted.
   */
  hrtimeAheadUsForTest?: number;
}

export interface LoopWatchdog {
  /** Whether the capturing worker is running. False before it starts and after it fails. */
  readonly capturing: boolean;
  /** True once the worker's first poll ran, so detection is live; false if it never will. */
  readonly ready: Promise<boolean>;
  stop(): Promise<void>;
}

/**
 * How long a stall the main thread saw end stays owed to the worker. Past it the worker has had
 * time to report it (its longest finalisation is a 30s pause wait plus 10s protocol steps); a
 * gap it never reports was not a stall at all, such as a host sleep.
 */
const PENDING_STALL_MS = 90_000;

const ms = (ns: number) => Math.round(ns / 1e6);

function delaySummary(histogram: IntervalHistogram): { p50: number; p99: number; max: number } {
  if (histogram.count === 0) return { p50: 0, p99: 0, max: 0 };
  return { p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max) };
}

export function startLoopWatchdog(options: LoopWatchdogOptions): LoopWatchdog {
  const log = options.log ?? ((line: string) => console.log(line));
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let stalls = 0;
  // The window the last summary reset, and when. A stall can straddle that reset: its own delay
  // sample may have landed before the reset, and the summary's overdue tick can run on recovery
  // before the worker's message is handled. Such a stall reads both windows, never only the new one.
  let previousWindow: { p99: number; max: number } | null = null;
  let windowStartedAt = Date.now();
  let stopped = false;
  let stopping: Promise<void> | null = null;
  let capturing = false;
  // A stall the main thread saw end while the worker was running, until the worker reports it.
  // If the worker fails or exits first, this is all that is left of it.
  let pending: { startedAt: number; blockedMs: number; expiresAt: number } | null = null;
  let settleReady: (ready: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => { settleReady = resolve; });
  const workerGone = () => {
    capturing = false;
    settleReady(false);
    const owed = pending;
    pending = null;
    if (owed && !stopped && Date.now() <= owed.expiresAt) {
      finish({ startedAt: owed.startedAt, blockedMs: owed.blockedMs, capture: "unavailable", reportPath: null, topFrame: null,
        error: "the capture worker stopped before reporting this stall" });
    }
  };

  const finish = (record: Omit<LoopStallRecord, "p99DelayMs" | "maxDelayMs">) => {
    stalls += 1;
    const current = delaySummary(histogram);
    const delay = previousWindow && record.startedAt < windowStartedAt
      ? { p99: Math.max(current.p99, previousWindow.p99), max: Math.max(current.max, previousWindow.max) }
      : current;
    const full: LoopStallRecord = { ...record, p99DelayMs: delay.p99, maxDelayMs: delay.max };
    log(`[watchdog] event_loop_blocked ms=${full.blockedMs} started=${new Date(full.startedAt).toISOString()} ` +
      `p99_ms=${full.p99DelayMs} max_ms=${full.maxDelayMs} capture=${full.capture} report=${full.reportPath ?? "none"}` +
      (full.topFrame ? ` top=${JSON.stringify(full.topFrame)}` : "") +
      (full.error ? ` error=${JSON.stringify(full.error)}` : ""));
    try {
      options.onStall?.(full);
    } catch (error) {
      log(`[watchdog] could not record the stall: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const hrtimeAheadNs = BigInt(options.hrtimeAheadUsForTest ?? 0) * 1000n;
  const heartbeat = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * HEARTBEAT_SLOTS);
  const beat = new BigInt64Array(heartbeat);
  let lastTick = performance.now();
  const heartbeatTimer = setInterval(() => {
    // The time first, then the counter: a worker that sees the new beat also sees when it fired.
    const next = Atomics.load(beat, 0) + 1n;
    Atomics.store(beat, heartbeatTimeSlot(next), process.hrtime.bigint() + hrtimeAheadNs);
    Atomics.store(beat, 0, next);
    const now = performance.now();
    const blockedMs = Math.round(now - lastTick - LOOP_WATCHDOG_HEARTBEAT_MS);
    lastTick = now;
    // The worker owns detection while it runs: it can tell a host sleep from a blocked loop,
    // and this timer cannot.
    if (!capturing && blockedMs >= options.thresholdMs) {
      finish({ startedAt: Date.now() - blockedMs, blockedMs, capture: "unavailable", reportPath: null, topFrame: null, error: null });
    } else if (blockedMs >= options.thresholdMs) {
      pending = { startedAt: Date.now() - blockedMs, blockedMs, expiresAt: Date.now() + PENDING_STALL_MS };
    }
  }, LOOP_WATCHDOG_HEARTBEAT_MS);
  heartbeatTimer.unref();

  const summaryTimer = setInterval(() => {
    const delay = delaySummary(histogram);
    log(`[watchdog] loop p50_ms=${delay.p50} p99_ms=${delay.p99} max_ms=${delay.max} stalls=${stalls}`);
    previousWindow = { p99: delay.p99, max: delay.max };
    windowStartedAt = Date.now();
    histogram.reset();
    stalls = 0;
  }, options.summaryEveryMs ?? LOOP_DELAY_SUMMARY_MS);
  summaryTimer.unref();

  let worker: Worker | null = null;
  try {
    mkdirSync(options.reportDir, { recursive: true });
    const workerData: LoopWatchdogWorkerData = {
      heartbeat,
      thresholdMs: options.thresholdMs,
      reportDir: options.reportDir,
      pid: process.pid,
      pollMs: LOOP_WATCHDOG_POLL_MS,
      cooldownMs: options.cooldownMs ?? LOOP_STALL_CAPTURE_COOLDOWN_MS,
      maxProfileMs: options.maxProfileMs ?? LOOP_STALL_MAX_PROFILE_MS,
      reportsKept: options.reportsKept ?? LOOP_STALL_REPORTS_KEPT,
      reportsMaxBytes: options.reportsMaxBytes ?? LOOP_STALL_REPORTS_MAX_BYTES,
      logToStdout: options.workerLogsToStdout ?? true,
      stdoutLineState: STDOUT_LINE_STATE,
      inspectorFault: options.inspectorFaultForTest,
      workerFault: options.workerFaultForTest,
      hrtimeAheadUs: options.hrtimeAheadUsForTest,
      // Read on the main thread, which owns the inspector server; a worker cannot see it.
      debuggerAttachable: options.debuggerAttachableForTest ?? inspectorUrl() !== undefined,
    };
    // The same module-relative URL resolves beside `src/server/loop-watchdog.ts` in development
    // and beside the `dist/server/index.mjs` bundle in a build. `execArgv: []` keeps the
    // daemon's own loader and flags out of the worker.
    worker = new Worker(new URL("./loop-watchdog-worker.mjs", import.meta.url), { workerData, execArgv: [] });
    capturing = true;
    worker.on("message", (message: LoopStallMessage | LoopWatchdogReadyMessage) => {
      if (stopped) return;
      if (message?.type === "ready") {
        log(`[watchdog] capture worker ready threshold_ms=${options.thresholdMs}`);
        settleReady(true);
        return;
      }
      if (message?.type !== "stall") return;
      pending = null;
      finish({
        startedAt: message.startedAt, blockedMs: message.blockedMs, capture: message.capture,
        reportPath: message.reportPath, topFrame: message.topFrame, error: message.error,
      });
    });
    worker.on("error", (error) => {
      if (!stopped) log(`[watchdog] capture worker failed; stalls are still logged, without a stack: ${error.message}`);
      workerGone();
    });
    worker.on("exit", (code) => {
      if (capturing && !stopped) log(`[watchdog] capture worker exited with code ${code}; stalls are still logged, without a stack`);
      workerGone();
    });
    // After the listeners: adding the first `message` listener refs the worker's port again, and
    // the watchdog must never keep an otherwise idle process alive.
    worker.unref();
  } catch (error) {
    capturing = false;
    settleReady(false);
    log(`[watchdog] capture worker did not start; stalls are still logged, without a stack: ${
      error instanceof Error ? error.message : String(error)}`);
  }

  return {
    get capturing() {
      return capturing;
    },
    ready,
    stop() {
      stopping ??= stopOnce();
      return stopping;
    },
  };

  async function stopOnce(): Promise<void> {
    clearInterval(heartbeatTimer);
    clearInterval(summaryTimer);
    // A result the worker already posted is delivered before the worker goes, so its stall is
    // logged and recorded; a capture still in progress when the worker is terminated is lost.
    await new Promise((resolve) => setImmediate(resolve));
    stopped = true;
    histogram.disable();
    capturing = false;
    settleReady(false);
    await worker?.terminate();
  }
}
