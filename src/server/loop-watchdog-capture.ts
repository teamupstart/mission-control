/**
 * The watchdog's worker thread: notices that the main thread stopped beating, and captures
 * what it is doing.
 *
 * A blocked main thread cannot report on itself, so this runs on its own thread and its own
 * event loop. The main thread advances a counter in shared memory every
 * `LOOP_WATCHDOG_HEARTBEAT_MS`; this thread reads it every `LOOP_WATCHDOG_POLL_MS` and hands
 * the observations to `StallTracker`.
 *
 * The capture is an inspector `Profiler` session on the MAIN isolate. `Session.connectToMainThread()`
 * gives this thread a protocol session there, and V8 services its messages through an interrupt
 * that a busy main thread takes at its next JavaScript stack check, so `Profiler.start` lands
 * inside the stall and the sampler, which runs on its own thread, records the main thread. The
 * worker asks it to stop when the stall ends or `maxProfileMs` passes, but `Profiler.stop` lands
 * only when the main thread next takes the interrupt, so a stall can carry the profile past its
 * cap (see `stopProfile`). The profile is written beside the report as a
 * `.cpuprofile` that Chrome DevTools opens, and its hottest call paths go into the report.
 * This works in an Electron 43 utility process, where the daemon runs, with no inspector port
 * and no command-line flag. `process.report.writeReport()` was the other candidate and cannot do
 * this: called from a worker, it reports the worker's own stack.
 *
 * The profile has one measured blind spot (2026-11-30, Node 26.7.0 and an Electron 43.8.4
 * utility process; see docs/troubleshooting.md): a function spinning in one loop was missing from
 * it, every sample attributed to its caller. The inferred cause, not confirmed in V8's source, is
 * that V8 had already optimized the loop (on-stack, or inlined into its caller) - and a loop that
 * never yields is exactly the shape of a stall. So each capture also takes ONE `Debugger.pause`
 * snapshot at detection:
 * the main thread stops, typically for a millisecond or two, while its call frames are read, and
 * resumes. A resume that fails or times out disconnects the session, which releases the thread.
 * When it lands inside the stall, the snapshot names the innermost function; the profile shows
 * where the time went. The snapshot can fail, or land after the stall and keep no frames.
 *
 * Both land only when the main thread takes the inspector's interrupt. A single long native call,
 * such as one `node:sqlite` statement, delays that until it returns (measured: the session could
 * not even open until such a call returned). A JavaScript loop going seconds without one was seen
 * once and has not reproduced since. The snapshot's `pauseLatencyMs`
 * and the profile's `startLatencyMs` say how late they landed, not which of the two it was.
 *
 * Everything is written synchronously and from this thread: the report, the profile, and the
 * log line on fd 1. A worker's `console` is relayed through the main thread, which is the one
 * thread that cannot relay anything right now.
 */
import { Session } from "node:inspector";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { parentPort } from "node:worker_threads";
import { foreignLine } from "./log-timestamps.ts";
import {
  CaptureRateLimiter,
  currentCaptureSurvival,
  LOOP_STALL_PROFILE_INTERVAL_US,
  LOOP_STALL_REPORT_HEADROOM_BYTES,
  LOOP_STALL_TEMP_SUFFIX,
  profileAttributable,
  profileClockOffsetUs,
  stallEndBound,
  StallTracker,
  formatFrame,
  hottestStacks,
  loopStallProfileName,
  loopStallReportName,
  reportsToPrune,
  type ClockReading,
  type CpuProfile,
  type HotStack,
  type StackFrame,
} from "./loop-watchdog-policy.ts";

export interface LoopWatchdogWorkerData {
  heartbeat: SharedArrayBuffer;
  thresholdMs: number;
  reportDir: string;
  pid: number;
  pollMs: number;
  cooldownMs: number;
  maxProfileMs: number;
  reportsKept: number;
  reportsMaxBytes: number;
  /** Write the in-stall log line to fd 1. Off in tests, where fd 1 is the test runner's. */
  logToStdout: boolean;
  /** Whether stdout is mid-line, shared with the main thread's log stamping (`log-timestamps.ts`). */
  stdoutLineState: SharedArrayBuffer;
  /**
   * Test seam: make one inspector step fail, which a test cannot provoke from outside in any
   * reasonable time (a snapshot fails for real only after a 30-second pause timeout). Never set
   * by the daemon.
   */
  inspectorFault?: InspectorFault;
  /**
   * Test seam: the running worker throws (`error`) or exits with code 3 (`exit`) this many
   * milliseconds after starting, the failures the main thread's fallback exists for. Never set by
   * the daemon.
   */
  workerFault?: { kind: "error" | "exit"; afterMs: number };
  /**
   * Test seam: microseconds added to every `process.hrtime` read, the heartbeat's included, to
   * stand for a Mac's sleep since boot, which `process.hrtime` counts and V8's profile clock does
   * not. Never set by the daemon.
   */
  hrtimeAheadUs?: number;
  /**
   * The daemon has an inspector server open (`inspector.url()`), so another debugger can attach,
   * and its explicit pauses would be indistinguishable from the snapshot's. The snapshot is then
   * skipped, and the capture rests on the profile.
   */
  debuggerAttachable?: boolean;
}

/**
 * The inspector step `inspectorFault` disturbs: opening the session, the snapshot, or stopping the
 * profile fails; `snapshot_slow`, where the snapshot answers only after three seconds, as it does
 * when the main thread is inside a long native call; or `resume_fail`, where the snapshot really
 * pauses the main thread and then its `Debugger.resume` fails; or `profile_start_slow`, where
 * `Profiler.start` is sent only after three seconds, as when a long native call delays it; or
 * `profile_stop_late`, where `Profiler.stop` is sent `LATE_STOP_FAULT_MS` after it is due, as when
 * the main thread takes the stop's interrupt only well after the stall ended, so work that ran
 * after the stall is certain to be in the profile; or `clock_offset`, where the profiler clock's
 * offset from `process.hrtime` cannot be measured.
 */
export type InspectorFault = "session" | "snapshot" | "snapshot_slow" | "profile_stop" | "resume_fail" | "profile_start_slow"
  | "profile_stop_late" | "clock_offset";

const SLOW_SNAPSHOT_FAULT_MS = 3_000;
/**
 * How late `profile_stop_late` sends the stop. Without it the stop follows the worker's first
 * poll after the stall, anywhere from 0 to `LOOP_WATCHDOG_POLL_MS` later, so whether the profile
 * caught any later work was the luck of the poll's phase and of a loaded sampler thread.
 */
const LATE_STOP_FAULT_MS = 300;

/** What the worker could get. `unavailable` is the main thread's own, when this worker is not running. */
export type LoopStallCapture = "captured" | "rate_limited" | "failed";

/** Sent once, from the first polling tick: detection is running. */
export interface LoopWatchdogReadyMessage {
  type: "ready";
}

export interface LoopStallMessage {
  type: "stall";
  startedAt: number;
  blockedMs: number;
  capture: LoopStallCapture;
  /** Null when no report was asked for (`rate_limited`) or none could be written. */
  reportPath: string | null;
  /** Chosen as `LoopStallRecord.topFrame` in loop-watchdog.ts describes. */
  topFrame: string | null;
  /** Why a capture failed, when it did. */
  error: string | null;
}

export interface LoopStallSnapshot {
  at: string;
  blockedMs: number;
  /** From asking the main thread to pause to its pausing. Large means the interrupt landed late. */
  pauseLatencyMs: number;
  /** The heartbeat moved before the pause landed, so these frames are after the stall, not in it. */
  stale: boolean;
  frames: StackFrame[];
}

export interface LoopStallProfileSummary {
  /** The `.cpuprofile` beside this report, or null when it could not be written. */
  path: string | null;
  /** When profiling began: when `Profiler.start` answered. */
  startedAt: string;
  /** From asking the profiler to start to its starting. Large means the interrupt landed late. */
  startLatencyMs: number;
  /**
   * Whether `samples`, `jsSamples` and `hottest` cover only the stall: samples taken after the
   * first heartbeat that followed it are left out of them and counted in `samplesAfterStall`.
   * False when the stall's end could not be placed on the profile's clock: the clocks disagreed, or
   * the heartbeat ran on so long before the stop answered that its ring no longer held the first
   * beat after the stall. Such a profile may hold later work, so it neither counts as a capture nor
   * supplies the top frame. The `.cpuprofile` file keeps every sample either way.
   */
  boundedToStall: boolean;
  samplesAfterStall: number;
  durationMs: number;
  samples: number;
  jsSamples: number;
  hottest: HotStack[];
  /**
   * Profiling began after the stall ended: the heartbeat had already moved when `Profiler.start`
   * answered, and no fresh snapshot shows it landed earlier. Its samples are not the stall's, so
   * they neither count as a capture nor supply the top frame.
   */
  stale: boolean;
}

export interface LoopStallReport {
  kind: "mission-control.loop-stall";
  version: 2;
  pid: number;
  thresholdMs: number;
  startedAt: string;
  detectedAt: string;
  endedAt: string | null;
  blockedMs: number;
  capture: LoopStallCapture | "in_progress";
  profile: LoopStallProfileSummary | null;
  snapshot: LoopStallSnapshot | null;
  error: string | null;
}

const PAUSE_TIMEOUT_MS = 30_000;
const PROTOCOL_TIMEOUT_MS = 10_000;
const MAX_FRAMES = 40;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface PausedParams {
  callFrames: Array<{ functionName: string; location: { scriptId: string; lineNumber: number; columnNumber?: number } }>;
  /** `other` for an explicit `Debugger.pause`; `exception`, `assert` and the like otherwise. */
  reason?: string;
  /** Set when a breakpoint caused the pause. */
  hitBreakpoints?: string[];
}

/**
 * Whether a pause can be one this watchdog requested. `Debugger.pause` pauses with reason `other`
 * and no breakpoint; a breakpoint, an exception or an assertion is always someone else's. An
 * explicit pause from another client looks the same as ours, which is why the snapshot is skipped
 * while another debugger can attach (`debuggerAttachable`).
 */
export function couldBeRequestedPause(params: { reason?: string; hitBreakpoints?: string[] }): boolean {
  return params.reason === "other" && (params.hitBreakpoints?.length ?? 0) === 0;
}

const hrNowUs = (): number => Number(process.hrtime.bigint() / 1000n);

/** The most start-and-stop rounds `measureProfileClockOffsetUs` takes; each costs one `Profiler.start`. */
export const CLOCK_OFFSET_ROUNDS = 5;

/**
 * How far the profiler's clock runs ahead of `process.hrtime`'s right now, in microseconds, or
 * `null` when it cannot be measured (see `profileClockOffsetUs` for why the two differ on a Mac
 * that has slept). It starts and stops a profile on this worker's own isolate, each call between
 * two `process.hrtime` reads: V8's clock is one per process, so the main isolate's profile reads
 * the same one. A session connected to its own thread answers inside `post`, so this is
 * synchronous and each bracket is as tight as its call.
 *
 * A bracket is only as tight as the thread is left running: preempted inside both calls of a
 * round, on a machine busy enough to stall the daemon in the first place, a round's readings stay
 * wider than `CLOCK_OFFSET_MAX_BRACKET_US`, and one round left that stall's profile unbounded.
 * So it takes up to `CLOCK_OFFSET_ROUNDS` rounds and answers from all their readings together.
 * The offset is one constant across them, so every reading confines it and each round can only
 * narrow the overlap. Readings that contradict each other, as when the machine slept between
 * rounds, still answer `null`.
 */
export function measureProfileClockOffsetUs(
  fault: InspectorFault | null = null,
  readHrUs: () => number = hrNowUs,
  rounds = CLOCK_OFFSET_ROUNDS,
): number | null {
  if (fault === "clock_offset") return null;
  const session = new Session();
  const post = (method: string): unknown => {
    let answered = false;
    let failure: Error | null = null;
    let result: unknown;
    session.post(method, (error, value) => {
      answered = true;
      failure = error;
      result = value;
    });
    if (!answered) throw new Error(`${method} did not answer synchronously`);
    if (failure) throw failure;
    return result;
  };
  try {
    session.connect();
    post("Profiler.enable");
    const readings: ClockReading[] = [];
    for (let round = 0; round < rounds; round += 1) {
      const beforeStartUs = readHrUs();
      post("Profiler.start");
      const afterStartUs = readHrUs();
      const beforeStopUs = readHrUs();
      const { profile } = post("Profiler.stop") as { profile: CpuProfile };
      const afterStopUs = readHrUs();
      readings.push(
        { profileUs: profile.startTime, hrBeforeUs: beforeStartUs, hrAfterUs: afterStartUs },
        { profileUs: profile.endTime, hrBeforeUs: beforeStopUs, hrAfterUs: afterStopUs },
      );
      const offset = profileClockOffsetUs(readings);
      if (offset !== null) return offset;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      session.disconnect();
    } catch {
      // Never connected: nothing to release.
    }
  }
}

/** The part of `inspector.Session` the sampler uses, so a test can stand in for the main isolate. */
export interface InspectorSessionLike {
  connectToMainThread(): void;
  on(event: string, listener: (message: { params?: unknown }) => void): unknown;
  post(method: string, params: object, callback: (error: Error | null, result?: unknown) => void): void;
  disconnect(): void;
}

export interface MainThreadSamplerOptions {
  session?: InspectorSessionLike;
  protocolTimeoutMs?: number;
  pauseTimeoutMs?: number;
}

/** One inspector session on the main isolate, for one stall. */
export class MainThreadSampler {
  private readonly session: InspectorSessionLike;
  private readonly scripts = new Map<string, string>();
  private readonly fault: InspectorFault | null;
  private readonly protocolTimeoutMs: number;
  private readonly pauseTimeoutMs: number;
  private waiter: ((params: PausedParams) => void) | null = null;
  /** Pauses this sampler requested whose snapshot gave up before they landed. */
  private abandonedPauses = 0;
  /** Set once `release()` has disconnected the session; nothing is posted after that. */
  private released = false;

  constructor(fault: InspectorFault | null, options: MainThreadSamplerOptions = {}) {
    this.fault = fault;
    this.session = options.session ?? (new Session() as unknown as InspectorSessionLike);
    this.protocolTimeoutMs = options.protocolTimeoutMs ?? PROTOCOL_TIMEOUT_MS;
    this.pauseTimeoutMs = options.pauseTimeoutMs ?? PAUSE_TIMEOUT_MS;
  }

  async open(): Promise<void> {
    if (this.fault === "session") throw new Error("the inspector refused the session (test fault)");
    this.session.connectToMainThread();
    this.session.on("Debugger.scriptParsed", (event) => {
      const { scriptId, url } = event.params as { scriptId: string; url: string };
      this.scripts.set(scriptId, url);
    });
    this.session.on("Debugger.paused", (event) => {
      const params = event.params as PausedParams;
      // A breakpoint, exception or assertion pause belongs to whoever set it up: never take it as
      // ours, never resume it. A waiting snapshot keeps waiting; its own pause lands after it.
      if (!couldBeRequestedPause(params)) return;
      const waiter = this.waiter;
      this.waiter = null;
      if (waiter) {
        waiter(params);
      } else if (this.abandonedPauses > 0) {
        // A pause this watchdog asked for and then stopped waiting for - its snapshot gave up on
        // the request or on the pause itself - must never leave the main thread stopped.
        this.abandonedPauses -= 1;
        this.resumeOrRelease().catch(() => {});
      }
      // Any other pause belongs to someone else: a developer's debugger stopped at a breakpoint is
      // reported to this session when its Debugger domain is enabled, and is theirs to resume.
    });
    // Only the profiler's domain here, so the profile can start as early in the stall as possible.
    // The Debugger domain replays a `scriptParsed` event for every loaded script, which takes the
    // longest; it is enabled just before the snapshot, the one step that needs it.
    await withTimeout(this.post("Profiler.enable"), this.protocolTimeoutMs, "Profiler.enable");
    await withTimeout(this.post("Profiler.setSamplingInterval", { interval: LOOP_STALL_PROFILE_INTERVAL_US }),
      this.protocolTimeoutMs, "Profiler.setSamplingInterval");
  }

  private debuggerEnabled = false;

  private async enableDebugger(): Promise<void> {
    if (this.debuggerEnabled) return;
    await withTimeout(this.post("Debugger.enable"), this.protocolTimeoutMs, "Debugger.enable");
    this.debuggerEnabled = true;
  }

  /** Resolves once the profiler is sampling, with how long that took to land. */
  async startProfile(): Promise<number> {
    if (this.fault === "profile_start_slow") await new Promise((resolve) => setTimeout(resolve, SLOW_SNAPSHOT_FAULT_MS));
    const requested = Date.now();
    await withTimeout(this.post("Profiler.start"), this.protocolTimeoutMs, "Profiler.start");
    return Date.now() - requested;
  }

  async stopProfile(): Promise<CpuProfile> {
    // Left running on purpose: `close()` disables the Profiler domain, which stops it.
    if (this.fault === "profile_stop") throw new Error("Profiler.stop failed (test fault)");
    if (this.fault === "profile_stop_late") await new Promise((resolve) => setTimeout(resolve, LATE_STOP_FAULT_MS));
    const result = await withTimeout(this.post("Profiler.stop"), this.protocolTimeoutMs, "Profiler.stop");
    return (result as { profile: CpuProfile }).profile;
  }

  /**
   * `readBeat` is called once the main thread has paused and before it is resumed, so
   * `beatAtPause` is the heartbeat as it stood at the moment the frames were taken: a stall that
   * ends right after the resume cannot make those frames look like they came after it.
   * `releaseError` is set when the resume failed and the session was disconnected instead: the
   * frames were read before that, so they are still returned.
   */
  async snapshot(readBeat: () => bigint): Promise<{
    frames: StackFrame[]; pauseLatencyMs: number; beatAtPause: bigint; releaseError: string | null;
  }> {
    if (this.fault === "snapshot") throw new Error("Debugger.pause failed (test fault)");
    if (this.fault === "snapshot_slow") await new Promise((resolve) => setTimeout(resolve, SLOW_SNAPSHOT_FAULT_MS));
    await this.enableDebugger();
    const requested = Date.now();
    let landed = false;
    const paused = new Promise<PausedParams>((resolve) => {
      this.waiter = (params) => { landed = true; resolve(params); };
    });
    let params: PausedParams;
    // A request the inspector answered with an error will never pause anything, so it is not owed
    // a resume; one that timed out, or was accepted but never landed, still may.
    let rejected = false;
    try {
      await withTimeout(this.post("Debugger.pause").catch((error: unknown) => {
        rejected = true;
        throw error;
      }), this.protocolTimeoutMs, "Debugger.pause");
      params = await withTimeout(paused, this.pauseTimeoutMs, "the main thread pausing");
    } catch (error) {
      // Whichever step gave up, nobody waits for this pause any more: a late one is resumed.
      this.waiter = null;
      if (!landed && !rejected) this.abandonedPauses += 1;
      // The pause can land before its own request answers, and that request can then still fail
      // or time out. The main thread is stopped by then and cannot end the stall by itself, so it
      // is resumed here, or the session disconnected if even that fails.
      if (landed) await this.resumeOrRelease().catch(() => {});
      throw error;
    }
    // The main thread is stopped here and cannot advance its heartbeat until the resume below.
    const beatAtPause = readBeat();
    const pauseLatencyMs = Date.now() - requested;
    const frames = params.callFrames.slice(0, MAX_FRAMES).map((f) => ({
      functionName: f.functionName,
      url: this.scripts.get(f.location.scriptId) ?? "",
      line: f.location.lineNumber + 1,
      column: (f.location.columnNumber ?? 0) + 1,
    }));
    let releaseError: string | null = null;
    try {
      await this.resumeOrRelease();
    } catch (error) {
      releaseError = message(error);
    }
    return { frames, pauseLatencyMs, beatAtPause, releaseError };
  }

  /**
   * Resumes the main thread, or, if the resume fails or times out, disconnects the session at
   * once. A paused main thread cannot advance the heartbeat, so the stall would never end and
   * `close()` would never run; V8 resumes a thread when the session that paused it disconnects,
   * so disconnecting here is what bounds the pause to `protocolTimeoutMs`.
   */
  private async resumeOrRelease(): Promise<void> {
    try {
      if (this.fault === "resume_fail") throw new Error("Debugger.resume failed (test fault)");
      await withTimeout(this.post("Debugger.resume"), this.protocolTimeoutMs, "Debugger.resume");
    } catch (error) {
      this.release();
      throw new Error(`${message(error)}; disconnected the inspector session to release the main thread`);
    }
  }

  /** Whether `release()` disconnected the session. */
  get isReleased(): boolean {
    return this.released;
  }

  /** Disconnects now, with no protocol round trip: the one release that cannot itself wait on the main thread. */
  release(): void {
    if (this.released) return;
    this.released = true;
    this.waiter = null;
    try {
      this.session.disconnect();
    } catch {
      // Already disconnected.
    }
  }

  async close(): Promise<void> {
    if (this.released) return;
    for (const method of this.debuggerEnabled ? ["Debugger.disable", "Profiler.disable"] : ["Profiler.disable"]) {
      try {
        await withTimeout(this.post(method), this.protocolTimeoutMs, method);
      } catch {
        // Disconnecting ends the session either way, and a disconnected session resumes the main thread.
      }
    }
    this.release();
  }

  private post(method: string, params?: object): Promise<unknown> {
    if (this.released) return Promise.reject(new Error(`${method}: the inspector session was released`));
    return new Promise((resolve, reject) => {
      this.session.post(method, params ?? {}, (error, result) => (error ? reject(error) : resolve(result)));
    });
  }
}

/** Atomic, so a reader never sees half a file and a crash never leaves one. */
function writeAtomically(path: string, text: string): void {
  const temp = `${path}${LOOP_STALL_TEMP_SUFFIX}`;
  try {
    // Owner-only: a report holds the daemon's call stacks, and the state home may be traversable.
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** A stall that crossed the threshold, from detection to the message the main thread gets. */
class StallEpisode {
  readonly report: LoopStallReport;
  readonly path: string | null;
  private readonly heartbeat: BigInt64Array;
  private readonly beatAtStart: bigint;
  private readonly maxProfileMs: number;
  private readonly debuggerAttachable: boolean;
  /** The most bytes a profile may take, so that after pruning one capture fits the retention budget. */
  private readonly profileBudgetBytes: number;
  private readonly reportDir: string;
  private readonly retention: { keep: number; maxBytes: number };
  private readonly sampler: MainThreadSampler | null;
  private readonly inspectorFault: InspectorFault | null;
  /** `process.hrtime` in microseconds, on the heartbeat's clock. */
  private readonly hrUs: () => number;
  /** Settles once the profile is running (true) or could not start (false). */
  private readonly profiling: Promise<boolean>;
  private snapshotting: Promise<void> = Promise.resolve();
  private profileStopped: Promise<void> | null = null;
  private profileStartedAt = 0;
  /** Whether the heartbeat was still unmoved when `Profiler.start` answered. */
  private profileStartedInStall = false;
  /** `process.hrtime` (us) when `Profiler.start` answered, to check the measured clock offset against. */
  private profileStartedAtHrUs = 0;
  private profileTimer: ReturnType<typeof setTimeout> | null = null;
  /** Why the newest write of the report failed; null once one succeeds. */
  private writeError: string | null = null;

  // Plain fields rather than parameter properties: a development worker loads this file
  // through Node's type stripping, which accepts only erasable syntax.
  constructor(data: LoopWatchdogWorkerData, heartbeat: BigInt64Array, beatAtStart: bigint,
    startedAt: number, blockedMs: number, capture: boolean) {
    this.heartbeat = heartbeat;
    this.debuggerAttachable = data.debuggerAttachable === true;
    this.beatAtStart = beatAtStart;
    this.maxProfileMs = data.maxProfileMs;
    this.profileBudgetBytes = Math.max(0, data.reportsMaxBytes - LOOP_STALL_REPORT_HEADROOM_BYTES);
    this.reportDir = data.reportDir;
    this.retention = { keep: data.reportsKept, maxBytes: data.reportsMaxBytes };
    this.report = {
      kind: "mission-control.loop-stall", version: 2, pid: data.pid, thresholdMs: data.thresholdMs,
      startedAt: new Date(startedAt).toISOString(), detectedAt: new Date().toISOString(), endedAt: null,
      blockedMs, capture: capture ? "in_progress" : "rate_limited", profile: null, snapshot: null, error: null,
    };
    this.path = capture ? join(data.reportDir, loopStallReportName(startedAt, data.pid)) : null;
    this.inspectorFault = data.inspectorFault ?? null;
    const hrtimeAheadUs = data.hrtimeAheadUs ?? 0;
    this.hrUs = () => hrNowUs() + hrtimeAheadUs;
    this.sampler = capture ? new MainThreadSampler(this.inspectorFault) : null;
    this.profiling = this.sampler ? this.begin(this.sampler, blockedMs) : Promise.resolve(false);
    this.write();
  }

  /**
   * Holds the directory to its budget now rather than when the stall ends: a stall can outlast
   * its profile by minutes, and older captures plus this one must not exceed the cap meanwhile.
   * Run after every write that can grow this capture - each report write, and the profile - so
   * no rewrite, such as a snapshot landing after the profile stopped, can leave it over. This
   * capture is the newest by name, so retention considers it first and sheds older captures before
   * it; it can still remove this capture's profile or report when they alone exceed the budget,
   * which the checks below record.
   */
  private prune(): void {
    const pruned = pruneLoopStallReports(this.reportDir, this.retention);
    if (!this.path) return;
    const { reportRemoved, profileRemoved } = currentCaptureSurvival(pruned, basename(this.path));
    if (reportRemoved) {
      // Nothing durable holds this capture, so `end()` must not point at the report.
      this.writeError = `retention removed it: this report alone is over the ${this.retention.maxBytes}-byte budget`;
    }
    if (profileRemoved && this.report.profile?.path) {
      this.report.profile.path = null;
      this.noteError(`profile: retention removed it to keep the directory within its ${this.retention.maxBytes}-byte budget`);
      // Says so on disk too. The profile is gone, so this write's own prune cannot remove it again.
      if (!reportRemoved) this.write();
    }
  }

  /** Opens the session, starts the profile, then takes the one snapshot inside the stall. */
  private async begin(sampler: MainThreadSampler, blockedMs: number): Promise<boolean> {
    let startLatencyMs: number;
    try {
      await sampler.open();
      startLatencyMs = await sampler.startProfile();
    } catch (error) {
      this.fail(error);
      // A session that connected before failing still holds the main isolate's domains open.
      await sampler.close().catch(() => {});
      return false;
    }
    this.profileStartedAt = Date.now();
    // The heartbeat cannot move while the stall lasts, so an unmoved one proves `Profiler.start`
    // landed inside it. A moved one is not proof of the opposite: the stall may have ended after
    // the start landed. `end()` lets a fresh snapshot settle that, because the main thread takes
    // the snapshot's pause after the start.
    this.profileStartedInStall = Atomics.load(this.heartbeat, 0) === this.beatAtStart;
    this.profileStartedAtHrUs = this.hrUs();
    this.report.profile = {
      path: null, startedAt: new Date(this.profileStartedAt).toISOString(), startLatencyMs, boundedToStall: true, samplesAfterStall: 0,
      durationMs: 0, samples: 0, jsSamples: 0, hottest: [], stale: false,
    };
    this.profileTimer = setTimeout(() => { void this.stopProfile(); }, this.maxProfileMs);
    this.snapshotting = this.snapshot(sampler, blockedMs + startLatencyMs);
    return true;
  }

  private async snapshot(sampler: MainThreadSampler, blockedMs: number): Promise<void> {
    if (this.debuggerAttachable) {
      this.noteError("snapshot: skipped, because an inspector server is open and another debugger's pause would look like the watchdog's");
      return;
    }
    try {
      const { frames, pauseLatencyMs, beatAtPause, releaseError } = await sampler.snapshot(() => Atomics.load(this.heartbeat, 0));
      if (releaseError) this.noteError(`snapshot: ${releaseError}`);
      const stale = beatAtPause !== this.beatAtStart;
      this.report.snapshot = {
        at: new Date().toISOString(), blockedMs: blockedMs + pauseLatencyMs, pauseLatencyMs, stale,
        frames: stale ? [] : frames,
      };
      this.write();
    } catch (error) {
      // The profile can still carry the capture; record why the snapshot did not.
      this.noteError(`snapshot: ${message(error)}`);
    }
  }

  /**
   * Stops the profile once, at `maxProfileMs` or at the stall's end, whichever comes first. It
   * never waits for the snapshot: a snapshot can take its full pause timeout while the main thread
   * sits in native code, and the cap must hold regardless.
   *
   * The cap is as good as the main thread's interrupts. `Profiler.stop`, like every inspector
   * message, lands when the main thread next takes the inspector's interrupt; during one long
   * native call that is only once the call returns, and the profile then ends with the stall. Retention holds either way: the profile is pruned against the budget as it is written,
   * mid-stall or at the end.
   */
  private stopProfile(): Promise<void> {
    this.profileStopped ??= (async () => {
      if (this.profileTimer) clearTimeout(this.profileTimer);
      if (!this.sampler || !(await this.profiling)) return;
      try {
        const profile = await this.sampler.stopProfile();
        const bound = this.stallEndUs(profile);
        const summary = hottestStacks(profile, 5, bound.untilUs);
        const profilePath = join(dirname(this.path!), loopStallProfileName(basename(this.path!)));
        const text = JSON.stringify(profile);
        const bytes = Buffer.byteLength(text);
        let written: string | null = profilePath;
        if (bytes > this.profileBudgetBytes) {
          // Its summary still goes into the report; the file would push retention past its cap.
          written = null;
          this.noteError(`profile: ${bytes} bytes is over the ${this.profileBudgetBytes}-byte budget, so it was not saved`);
        } else {
          try {
            // Pruned by the report write just below, in the same synchronous step, once the
            // report names this profile - so retention can say if it had to remove it.
            writeAtomically(profilePath, text);
          } catch (error) {
            written = null;
            this.noteError(`profile: ${message(error)}`);
          }
        }
        this.report.profile = {
          ...this.report.profile!, path: written, durationMs: Date.now() - this.profileStartedAt,
          samples: summary.samples, jsSamples: summary.jsSamples, hottest: summary.stacks,
          boundedToStall: bound.bounded, samplesAfterStall: summary.samplesAfter,
        };
      } catch (error) {
        this.noteError(`profile: ${message(error)}`);
      }
      this.write();
    })();
    return this.profileStopped;
  }

  /**
   * Where the stall ended, in the profile's microseconds: when the first heartbeat after it fired.
   * Read after `Profiler.stop` answered, so a stop that landed after the stall is bounded too.
   * `null` while the heartbeat has not moved: every sample so far is inside the stall.
   *
   * The heartbeat fires at the first timers phase the main thread reaches after the stall, with no
   * idle time before it, so this is the end of the continuous busy period the watchdog measured.
   * Work that ran in that period after the call that caused it, before the loop reached its timers,
   * is part of the period and cannot be told apart from it.
   *
   * The beat's time is read on `process.hrtime`'s clock and the profile's samples on V8's, which
   * differ by the machine's sleep since boot on macOS, so the offset between them is measured here,
   * at stop time, and the beat is moved onto the profile's clock by it.
   */
  private stallEndUs(profile: CpuProfile): { untilUs: number | null; bounded: boolean } {
    const clockOffsetUs = measureProfileClockOffsetUs(this.inspectorFault, this.hrUs);
    const bound = stallEndBound({
      beatAtStart: this.beatAtStart, readBeatNow: () => Atomics.load(this.heartbeat, 0),
      profileStartUs: profile.startTime, startedAtHrUs: this.profileStartedAtHrUs, clockOffsetUs,
      readBeatTimeNs: (slot) => Atomics.load(this.heartbeat, slot),
    });
    if (!bound.bounded && clockOffsetUs === null) {
      this.noteError("profile: the profiler clock's offset from process.hrtime could not be measured");
    }
    return bound;
  }

  /** The heartbeat moved: finish the profile, close the session, write the final report. */
  async end(blockedMs: number): Promise<LoopStallMessage> {
    await this.stopProfile();
    // Before closing: closing disables the Debugger domain under a snapshot still waiting on it.
    await this.snapshotting;
    if (this.sampler && await this.profiling) await this.sampler.close();
    this.report.endedAt = new Date().toISOString();
    this.report.blockedMs = blockedMs;
    const snapshotFresh = this.report.snapshot !== null && !this.report.snapshot.stale;
    const snapshotTop = snapshotFresh ? this.report.snapshot!.frames[0] : undefined;
    const profile = this.report.profile;
    if (profile && !this.profileStartedInStall && !snapshotFresh) {
      profile.stale = true;
      this.noteError("profile: it started after the stall ended, so its samples are not the stall's");
    }
    if (profile && !profile.stale && !profile.boundedToStall) {
      this.noteError("profile: its samples could not be bounded to the stall, so none of them is taken as the stall's");
    }
    const profileTop = profileAttributable(profile) ? profile!.hottest[0]?.frames[0] : undefined;
    if (this.report.capture === "in_progress") {
      this.report.capture = snapshotTop || profileTop ? "captured" : "failed";
      if (this.report.capture === "failed" && !this.report.error) {
        this.report.error = "the stall ended before the profile or the snapshot sampled any JavaScript";
      }
    }
    this.write();
    let reportPath = this.path;
    if (this.path && this.writeError) {
      // Nothing durable holds the stack, so say so rather than point at a file that is not there.
      reportPath = null;
      this.report.capture = "failed";
      this.report.error = `report: ${this.writeError}`;
    }
    const top = snapshotTop ?? profileTop;
    return {
      type: "stall", startedAt: Date.parse(this.report.startedAt), blockedMs, capture: this.report.capture,
      reportPath, topFrame: top && this.report.capture === "captured" ? formatFrame(top) : null,
      error: this.report.capture === "failed" ? this.report.error : null,
    };
  }

  /** Adds to the report's error rather than replacing it: a released session fails the profile too. */
  private noteError(text: string): void {
    this.report.error = this.report.error ? `${this.report.error}; ${text}` : text;
  }

  private fail(error: unknown): void {
    this.report.error = message(error);
    this.report.capture = "failed";
    this.write();
  }

  private write(): void {
    if (!this.path) return;
    try {
      writeAtomically(this.path, `${JSON.stringify(this.report, null, 2)}\n`);
      this.writeError = null;
    } catch (error) {
      // A full disk or a removed state directory loses the report, never the daemon.
      this.writeError = message(error);
    }
    // Whether or not this write landed: it is also the prune for the profile written just before.
    this.prune();
  }
}

export function pruneLoopStallReports(dir: string, options: { keep: number; maxBytes: number }): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries = names.flatMap((name) => {
    try {
      return [{ name, size: statSync(join(dir, name)).size }];
    } catch {
      return [];
    }
  });
  // Only what actually left the directory: a capture that asks whether retention removed its own
  // files must not be told so about a file a failed deletion left in place.
  const removed: string[] = [];
  for (const name of reportsToPrune(entries, options)) {
    try {
      unlinkSync(join(dir, name));
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") removed.push(name);
      // Otherwise not removable now: skipped, and the next pass tries again.
    }
  }
  return removed;
}

function logLine(data: LoopWatchdogWorkerData, line: string): void {
  if (!data.logToStdout) return;
  try {
    // On its own line even when the daemon left stdout mid-line before it blocked.
    writeSync(1, foreignLine(data.stdoutLineState, `${new Date().toISOString()} ${line}`));
  } catch {
    // A full or closed pipe drops the line. The report, the main thread's recovery line and
    // telemetry may still record the stall, but each can be missing too.
  }
}

export function runLoopWatchdogWorker(data: LoopWatchdogWorkerData): void {
  if (data.workerFault) {
    const { kind, afterMs } = data.workerFault;
    setTimeout(() => {
      if (kind === "exit") process.exit(3);
      throw new Error("the watchdog worker failed (test fault)");
    }, afterMs);
  }
  const heartbeat = new BigInt64Array(data.heartbeat);
  const tracker = new StallTracker({ thresholdMs: data.thresholdMs });
  const limiter = new CaptureRateLimiter(data.cooldownMs);
  const retention = { keep: data.reportsKept, maxBytes: data.reportsMaxBytes };
  try {
    mkdirSync(data.reportDir, { recursive: true, mode: 0o700 });
    // `mode` applies only to a directory this call creates; tighten one that already existed.
    chmodSync(data.reportDir, 0o700);
  } catch {
    // Reports will fail to write; detection and the log lines still work.
  }
  pruneLoopStallReports(data.reportDir, retention);
  let episode: StallEpisode | null = null;
  let announced = false;

  setInterval(() => {
    if (!announced) {
      announced = true;
      parentPort?.postMessage({ type: "ready" } satisfies LoopWatchdogReadyMessage);
    }
    const beat = Atomics.load(heartbeat, 0);
    for (const event of tracker.tick(Date.now(), beat)) {
      if (event.kind === "blocked") {
        // Monotonic, so a wall clock that steps backwards cannot hold the cooldown shut.
        const capture = limiter.tryAcquire(performance.now());
        episode = new StallEpisode(data, heartbeat, beat, event.startedAt, event.blockedMs, capture);
        logLine(data, `[watchdog] event_loop_blocking ms=${event.blockedMs} since=${episode.report.startedAt} ` +
          `capture=${capture ? "started" : "rate_limited"} report=${episode.path ?? "none"}`);
      } else {
        const ending = episode;
        episode = null;
        if (!ending) continue;
        void ending.end(event.blockedMs).then((result) => {
          if (ending.path) pruneLoopStallReports(data.reportDir, retention);
          parentPort?.postMessage(result);
        });
      }
    }
  }, data.pollMs);
}
