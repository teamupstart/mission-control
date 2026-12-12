/**
 * The decisions the event-loop watchdog makes, kept free of timers, threads and files so a
 * test can drive every one of them with plain numbers.
 *
 * The watchdog worker (`loop-watchdog-capture.ts`) feeds `StallTracker` one tick at a time and
 * acts on what it returns; the main thread (`loop-watchdog.ts`) resolves the configuration.
 * Both threads import this module, so it may import nothing that needs the daemon's state:
 * no database, no config module, no `@shared` alias the worker's loader cannot resolve. It
 * also keeps to erasable TypeScript, because a development worker loads it through Node's
 * own type stripping rather than through the daemon's loader.
 */

/** How long the main thread may go without a heartbeat before it counts as blocked. */
export const LOOP_STALL_DEFAULT_THRESHOLD_MS = 5_000;
/** The lowest threshold an operator may configure; below it, ordinary GC pauses would capture. */
export const LOOP_STALL_MIN_THRESHOLD_MS = 1_000;
export const LOOP_WATCHDOG_HEARTBEAT_MS = 250;
export const LOOP_WATCHDOG_POLL_MS = 250;
/**
 * A worker tick later than this means the whole process was not running - the host slept, or
 * the process was stopped - so the time is not credited to a blocked main thread.
 */
export const LOOP_WATCHDOG_SUSPEND_GAP_MS = 2_000;
/** At most one stack capture per this window, however many stalls arrive inside it. */
export const LOOP_STALL_CAPTURE_COOLDOWN_MS = 5 * 60_000;
export const LOOP_STALL_MAX_PROFILE_MS = 10_000;
export const LOOP_STALL_PROFILE_INTERVAL_US = 1_000;
export const LOOP_STALL_REPORTS_KEPT = 10;
export const LOOP_STALL_REPORTS_MAX_BYTES = 8 * 1024 * 1024;
/**
 * The allowance a profile leaves for its capture's report inside the byte budget: a profile larger
 * than the budget less this is summarised in the report and not saved. It is an allowance, not a
 * bound on the report. The snapshot keeps at most 40 frames, but the profile's five hot stacks are
 * whole call paths, so a report can exceed it; retention then removes what does not fit, and the
 * capture says so.
 */
export const LOOP_STALL_REPORT_HEADROOM_BYTES = 256 * 1024;
export const LOOP_DELAY_SUMMARY_MS = 15 * 60_000;

export const LOOP_STALL_REPORT_PREFIX = "loop-stall-";
export const LOOP_STALL_REPORT_SUFFIX = ".json";
/** The capture's CPU profile, beside its report under the same stem. Chrome DevTools opens it. */
export const LOOP_STALL_PROFILE_SUFFIX = ".cpuprofile";

export type LoopWatchdogConfig =
  | { enabled: true; thresholdMs: number; warning: string | null }
  | { enabled: false; thresholdMs: null; warning: string | null };

/**
 * `MISSION_LOOP_STALL_MS`: unset means the default, `0` or `off` turns the watchdog off, and a
 * whole number of milliseconds at or above the minimum sets the threshold. Anything else keeps
 * the default and says why, rather than silently running with a value nobody chose.
 */
export function resolveLoopWatchdogConfig(raw: string | undefined): LoopWatchdogConfig {
  const value = raw?.trim();
  if (value === undefined || value === "") {
    return { enabled: true, thresholdMs: LOOP_STALL_DEFAULT_THRESHOLD_MS, warning: null };
  }
  if (value === "0" || value.toLowerCase() === "off") return { enabled: false, thresholdMs: null, warning: null };
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (Number.isSafeInteger(parsed) && parsed >= LOOP_STALL_MIN_THRESHOLD_MS) {
    return { enabled: true, thresholdMs: parsed, warning: null };
  }
  return {
    enabled: true,
    thresholdMs: LOOP_STALL_DEFAULT_THRESHOLD_MS,
    warning: `MISSION_LOOP_STALL_MS=${JSON.stringify(raw)} is not 0, off, or a whole number of milliseconds of at least ` +
      `${LOOP_STALL_MIN_THRESHOLD_MS}; using ${LOOP_STALL_DEFAULT_THRESHOLD_MS}`,
  };
}

/** The smallest retention byte budget an operator may set: room for a report and a short profile. */
export const LOOP_STALL_MIN_REPORTS_MAX_BYTES = 1024 * 1024;

export interface LoopWatchdogTuning {
  reportsKept: number;
  reportsMaxBytes: number;
  cooldownMs: number;
  /** One line per variable that was set but unusable, each naming the default it kept. */
  warnings: string[];
}

/** A whole number at or above `min`, or the default and a warning when it was set but is not one. */
function wholeSetting(name: string, raw: string | undefined, min: number, fallback: number): { value: number; warning: string | null } {
  const value = raw?.trim();
  if (value === undefined || value === "") return { value: fallback, warning: null };
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (Number.isSafeInteger(parsed) && parsed >= min) return { value: parsed, warning: null };
  return { value: fallback, warning: `${name}=${JSON.stringify(raw)} is not a whole number of at least ${min}; using ${fallback}` };
}

/**
 * The retention and rate-limit settings, from `MISSION_LOOP_STALL_REPORTS_KEPT` (at least 1),
 * `MISSION_LOOP_STALL_REPORTS_MAX_BYTES` (at least 1 MiB) and `MISSION_LOOP_STALL_COOLDOWN_MS`
 * (at least 0; 0 attempts a capture for every stall, which are each at least the threshold long).
 * `read` takes the name without its prefix, as `envVar` does. An unusable value keeps the default
 * and says why.
 */
export function resolveLoopWatchdogTuning(read: (suffix: string) => string | undefined): LoopWatchdogTuning {
  const kept = wholeSetting("MISSION_LOOP_STALL_REPORTS_KEPT", read("LOOP_STALL_REPORTS_KEPT"), 1, LOOP_STALL_REPORTS_KEPT);
  const bytes = wholeSetting("MISSION_LOOP_STALL_REPORTS_MAX_BYTES", read("LOOP_STALL_REPORTS_MAX_BYTES"),
    LOOP_STALL_MIN_REPORTS_MAX_BYTES, LOOP_STALL_REPORTS_MAX_BYTES);
  const cooldown = wholeSetting("MISSION_LOOP_STALL_COOLDOWN_MS", read("LOOP_STALL_COOLDOWN_MS"), 0, LOOP_STALL_CAPTURE_COOLDOWN_MS);
  return {
    reportsKept: kept.value,
    reportsMaxBytes: bytes.value,
    cooldownMs: cooldown.value,
    warnings: [kept.warning, bytes.warning, cooldown.warning].filter((w): w is string => w !== null),
  };
}

export type StallEvent =
  /** The main thread has now been blocked for the threshold. Emitted once per stall. */
  | { kind: "blocked"; startedAt: number; blockedMs: number }
  /** The heartbeat moved again. `blockedMs` counts awake time only. */
  | { kind: "ended"; startedAt: number; blockedMs: number };

export interface StallTrackerOptions {
  thresholdMs: number;
  suspendGapMs?: number;
}

/**
 * Turns a stream of `(now, heartbeat)` observations into stall events.
 *
 * Blocked time accrues only across worker ticks that themselves arrived on time. A host sleep
 * freezes both threads, so on wake the heartbeat looks minutes old; the worker's own late tick
 * is what tells that apart from a main thread that was running and never yielded. Under-counting
 * is the safe direction: the final interval, in which the heartbeat moved, is never credited.
 */
export class StallTracker {
  private readonly thresholdMs: number;
  private readonly suspendGapMs: number;
  private lastBeat: number | bigint | null = null;
  private lastTickAt: number | null = null;
  private blockedMs = 0;
  private active: { startedAt: number } | null = null;

  constructor(options: StallTrackerOptions) {
    this.thresholdMs = options.thresholdMs;
    this.suspendGapMs = options.suspendGapMs ?? LOOP_WATCHDOG_SUSPEND_GAP_MS;
  }

  /** Whether a stall has crossed the threshold and not yet ended. */
  get stalled(): boolean {
    return this.active !== null;
  }

  tick(now: number, beat: number | bigint): StallEvent[] {
    const previousTick = this.lastTickAt;
    this.lastTickAt = now;
    if (previousTick === null || this.lastBeat === null) {
      this.lastBeat = beat;
      return [];
    }
    if (beat !== this.lastBeat) {
      this.lastBeat = beat;
      const ended = this.active;
      const blockedMs = this.blockedMs;
      this.active = null;
      this.blockedMs = 0;
      return ended ? [{ kind: "ended", startedAt: ended.startedAt, blockedMs }] : [];
    }
    const gap = now - previousTick;
    if (gap > 0 && gap <= this.suspendGapMs) this.blockedMs += gap;
    if (this.active || this.blockedMs < this.thresholdMs) return [];
    this.active = { startedAt: now - this.blockedMs };
    return [{ kind: "blocked", startedAt: this.active.startedAt, blockedMs: this.blockedMs }];
  }
}

/** One capture per cooldown window. The first stall is always allowed. */
export class CaptureRateLimiter {
  private readonly cooldownMs: number;
  private lastAt: number | null = null;

  constructor(cooldownMs = LOOP_STALL_CAPTURE_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  /** Claims the window when allowed, so two stalls racing for it cannot both capture. */
  tryAcquire(now: number): boolean {
    if (this.lastAt !== null && now - this.lastAt < this.cooldownMs) return false;
    this.lastAt = now;
    return true;
  }
}

/**
 * The report's file name. Lexical order is chronological order, which is what retention
 * sorts by: a report's mtime changes every time a later sample rewrites it.
 */
export function loopStallReportName(startedAt: number, pid: number): string {
  const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
  return `${LOOP_STALL_REPORT_PREFIX}${stamp}-${pid}${LOOP_STALL_REPORT_SUFFIX}`;
}

/** The CPU profile written beside a report. */
export function loopStallProfileName(reportName: string): string {
  return reportName.slice(0, -LOOP_STALL_REPORT_SUFFIX.length) + LOOP_STALL_PROFILE_SUFFIX;
}

/** The suffix an atomic write's temporary file carries until it is renamed into place. */
export const LOOP_STALL_TEMP_SUFFIX = ".tmp";

/** A capture's stem, for a report or its profile; null for any other file. */
/** `loop-stall-<ISO time with - for : and .>-<pid>`, exactly as `loopStallReportName` writes it. */
const GENERATED_STEM = /^loop-stall-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+$/;

function captureStem(name: string): string | null {
  if (!name.startsWith(LOOP_STALL_REPORT_PREFIX)) return null;
  for (const suffix of [LOOP_STALL_REPORT_SUFFIX, LOOP_STALL_PROFILE_SUFFIX]) {
    if (!name.endsWith(suffix)) continue;
    const stem = name.slice(0, -suffix.length);
    // Only names this watchdog generates: an operator's `loop-stall-notes.json` is not a capture.
    return GENERATED_STEM.test(stem) ? stem : null;
  }
  return null;
}

/**
 * A capture's leftover temporary file: a report or profile whose atomic write was interrupted,
 * by a crash or a kill, before its rename. Never a valid capture, so always pruned.
 */
function isOrphanedTemp(name: string): boolean {
  return name.endsWith(LOOP_STALL_TEMP_SUFFIX) && captureStem(name.slice(0, -LOOP_STALL_TEMP_SUFFIX.length)) !== null;
}

/** Which of a capture's two files retention removed, from `reportsToPrune`'s answer. */
export function currentCaptureSurvival(pruned: readonly string[], reportName: string): { reportRemoved: boolean; profileRemoved: boolean } {
  return { reportRemoved: pruned.includes(reportName), profileRemoved: pruned.includes(loopStallProfileName(reportName)) };
}

export interface ReportEntry {
  name: string;
  size: number;
}

/**
 * Which files to delete. A capture is its report and its profile together, counted and sized as
 * one. The newest captures are kept until either `keep` of them are kept or the next one would
 * take the kept set past `maxBytes`, and every older capture goes. The total never exceeds
 * `maxBytes`: the newest capture is kept even alone only by shedding what does not fit, its
 * profile first, because the report is the small part somebody reads first. The worker sizes
 * profiles to the budget before writing them, so this is the backstop for a budget smaller than
 * a report's headroom. A capture's orphaned `.tmp` file is always named. Files that belong to no
 * capture are never named.
 */
export function reportsToPrune(entries: readonly ReportEntry[], options: { keep?: number; maxBytes?: number } = {}): string[] {
  const keep = options.keep ?? LOOP_STALL_REPORTS_KEPT;
  const maxBytes = options.maxBytes ?? LOOP_STALL_REPORTS_MAX_BYTES;
  const captures = new Map<string, ReportEntry[]>();
  // Every write renames its temporary file before retention runs, so any left is an orphan:
  // removed, and never counted toward the budget the kept captures share.
  const prune: string[] = entries.filter((e) => isOrphanedTemp(e.name)).map((e) => e.name).sort();
  for (const entry of entries) {
    const stem = captureStem(entry.name);
    if (stem === null) continue;
    captures.set(stem, [...(captures.get(stem) ?? []), entry]);
  }
  const newestFirst = [...captures].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).map(([, files]) => files);
  const [newest, ...older] = newestFirst;
  if (!newest) return prune;
  // The newest capture: its report first, then its profile while it fits. A profile is never kept
  // without the report that describes it, so a report that cannot fit takes its profile with it.
  let bytes = 0;
  const report = newest.find((f) => f.name.endsWith(LOOP_STALL_REPORT_SUFFIX));
  const profiles = newest.filter((f) => f.name.endsWith(LOOP_STALL_PROFILE_SUFFIX));
  const reportKept = report !== undefined && report.size <= maxBytes;
  if (report && reportKept) bytes += report.size;
  else if (report) prune.push(report.name);
  for (const file of profiles) {
    if (reportKept && bytes + file.size <= maxBytes) bytes += file.size;
    else prune.push(file.name);
  }
  // It holds a slot only if it is still there.
  let kept = reportKept ? 1 : 0;
  let full = false;
  for (const files of older) {
    const size = files.reduce((sum, f) => sum + f.size, 0);
    if (!full && kept < keep && bytes + size <= maxBytes) {
      kept += 1;
      bytes += size;
    } else {
      full = true;
      prune.push(...files.map((f) => f.name).sort());
    }
  }
  return prune;
}

export interface StackFrame {
  functionName: string;
  url: string;
  /** One-based. */
  line: number;
  /** One-based. */
  column: number;
}

/** `name (url:line:column)`, the shape a person already reads in a Node stack trace. */
export function formatFrame(frame: StackFrame): string {
  const where = frame.url ? `${frame.url}:${frame.line}:${frame.column}` : `<unknown>:${frame.line}:${frame.column}`;
  return `${frame.functionName || "<anonymous>"} (${where})`;
}

/** The subset of a V8 `Profiler.Profile` this module reads. */
export interface CpuProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  children?: number[];
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  samples?: number[];
  /** Microseconds between consecutive samples; the first is measured from `startTime`. */
  timeDeltas?: number[];
  /**
   * Microseconds, on V8's monotonic clock. That is not `process.hrtime`'s clock on a Mac that has
   * slept since boot: see `profileClockOffsetUs`.
   */
  startTime: number;
  endTime: number;
}

/**
 * The heartbeat's shared memory: slot 0 is the beat counter, and the slots after it are a ring of
 * the `process.hrtime` (ns) at which each beat fired, indexed by beat number. The ring lets the
 * worker find when the first beat after a stall fired - the end of the stall - for a little
 * while after it happened.
 */
export const HEARTBEAT_RING_SLOTS = 64;
export const HEARTBEAT_SLOTS = 1 + HEARTBEAT_RING_SLOTS;
export function heartbeatTimeSlot(beat: bigint, ringSlots = HEARTBEAT_RING_SLOTS): number {
  return 1 + Number(beat % BigInt(ringSlots));
}

/**
 * How far the profile's start, moved onto `process.hrtime`'s clock with the measured offset, may
 * sit from when `Profiler.start` answered before the reading is not trusted. It allows for the
 * start's own latency, and refuses an offset that no longer holds - one that changed because the
 * machine slept while the profile ran.
 */
export const CLOCK_AGREEMENT_US = 5_000_000;

/** The widest range the clock offset may still be uncertain over and be used. */
export const CLOCK_OFFSET_MAX_BRACKET_US = 20_000;

/** A profiler timestamp, and the two `process.hrtime` reads (us) around the call that took it. */
export interface ClockReading {
  profileUs: number;
  hrBeforeUs: number;
  hrAfterUs: number;
}

/**
 * How far the profiler's clock runs ahead of `process.hrtime`'s, in microseconds. The two are not
 * the same clock: on macOS V8 reads `mach_absolute_time`, which stops while the machine sleeps,
 * and libuv reads `mach_continuous_time`, which does not, so they differ by every second the Mac
 * has slept since boot. On Linux both read `CLOCK_MONOTONIC` and the offset is about zero.
 *
 * Each reading confines the offset to `[profileUs - hrAfterUs, profileUs - hrBeforeUs]`, wherever
 * inside its call V8 took the timestamp; the offset is the middle of where all of them overlap.
 * Several readings matter because one call can be slow: measured on macOS and Linux,
 * `Profiler.start` takes 10-23 ms (it stamps `startTime` as it begins) while `Profiler.stop`
 * takes 1-2 ms, so the profile's `endTime` narrows what its `startTime` alone could not. `null`
 * when the readings are unusable: none, not finite, contradictory, or together still wider than
 * `CLOCK_OFFSET_MAX_BRACKET_US`.
 */
export function profileClockOffsetUs(readings: readonly ClockReading[] | null): number | null {
  if (!readings || readings.length === 0) return null;
  let low = -Infinity;
  let high = Infinity;
  for (const { profileUs, hrBeforeUs, hrAfterUs } of readings) {
    if (![profileUs, hrBeforeUs, hrAfterUs].every(Number.isFinite) || hrAfterUs < hrBeforeUs) return null;
    low = Math.max(low, profileUs - hrAfterUs);
    high = Math.min(high, profileUs - hrBeforeUs);
  }
  if (low > high || high - low > CLOCK_OFFSET_MAX_BRACKET_US) return null;
  return Math.round((low + high) / 2);
}

/**
 * Where the stall ended, in the profile's microseconds: when the first heartbeat after it fired,
 * moved from `process.hrtime`'s clock onto the profile's by `clockOffsetUs` (see
 * `profileClockOffsetUs`). `untilUs: null, bounded: true` while the heartbeat has not moved, since
 * every sample so far is inside the stall. `bounded: false` when the end cannot be placed on the
 * profile's clock - the offset could not be measured, it does not hold for this profile, or the
 * ring no longer holds the first beat after the stall - and then the profile cannot say which of
 * its samples are the stall's.
 */
export function stallEndBound(input: {
  beatAtStart: bigint;
  readBeatNow: () => bigint;
  profileStartUs: number;
  startedAtHrUs: number;
  clockOffsetUs: number | null;
  readBeatTimeNs: (slot: number) => bigint;
  ringSlots?: number;
}): { untilUs: number | null; bounded: boolean } {
  const ringSlots = input.ringSlots ?? HEARTBEAT_RING_SLOTS;
  const beatNow = input.readBeatNow();
  if (beatNow === input.beatAtStart) return { untilUs: null, bounded: true };
  const offset = input.clockOffsetUs;
  if (offset === null || !Number.isFinite(offset)) return { untilUs: null, bounded: false };
  if (Math.abs(input.profileStartUs - offset - input.startedAtHrUs) > CLOCK_AGREEMENT_US) return { untilUs: null, bounded: false };
  const first = input.beatAtStart + 1n;
  const lapped = (now: bigint) => now - first >= BigInt(ringSlots);
  if (lapped(beatNow)) return { untilUs: null, bounded: false };
  const timeNs = input.readBeatTimeNs(heartbeatTimeSlot(first, ringSlots));
  // The heartbeat may have lapped the ring while the slot was read, overwriting it with a later
  // beat's time: re-read the counter, and use the time only if the slot still held the first beat.
  if (lapped(input.readBeatNow())) return { untilUs: null, bounded: false };
  return { untilUs: Number(timeNs / 1000n) + offset, bounded: true };
}

/**
 * Whether a profile may stand for the stall: it began inside it (`stale` false) and its summary is
 * bounded to it. An unbounded profile may hold later work, so it neither counts as a capture nor
 * names the top frame.
 */
export function profileAttributable(profile: { stale: boolean; boundedToStall: boolean } | null): boolean {
  return profile !== null && !profile.stale && profile.boundedToStall;
}

export interface HotStack {
  /** Samples whose innermost JavaScript frame was this exact call path. */
  hits: number;
  /** `hits` over all samples that were running JavaScript. */
  share: number;
  /** Innermost first, without the profiler's `(root)`. */
  frames: StackFrame[];
}

/** V8's pseudo-frames: time spent somewhere other than a JavaScript function. */
const META_FRAMES = new Set(["(root)", "(program)", "(idle)", "(garbage collector)"]);

/**
 * The call paths the main thread spent the profile in, hottest first. A node id is one exact
 * path from the root, so counting samples by node id counts by whole stack. Samples on V8's
 * pseudo-frames - idle, GC, "(program)" - are counted in `samples` but are not a stack.
 */
export function hottestStacks(profile: CpuProfile, limit = 5, untilUs: number | null = null): {
  samples: number; jsSamples: number; samplesAfter: number; stacks: HotStack[];
} {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const hits = new Map<number, number>();
  const all = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  // With `untilUs`, only samples taken at or before it are summarised; the rest are counted.
  const samples: number[] = [];
  let at = profile.startTime;
  let samplesAfter = 0;
  all.forEach((id, i) => {
    at += deltas[i] ?? 0;
    if (untilUs !== null && at > untilUs) samplesAfter += 1;
    else samples.push(id);
  });
  let jsSamples = 0;
  for (const id of samples) {
    const node = byId.get(id);
    if (!node || META_FRAMES.has(node.callFrame.functionName)) continue;
    jsSamples += 1;
    hits.set(id, (hits.get(id) ?? 0) + 1);
  }
  const stacks = [...hits].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, limit).map(([id, count]) => {
    const frames: StackFrame[] = [];
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const frame = byId.get(at)!.callFrame;
      if (frame.functionName === "(root)") continue;
      frames.push({ functionName: frame.functionName, url: frame.url, line: frame.lineNumber + 1, column: frame.columnNumber + 1 });
    }
    return { hits: count, share: Math.round((count / jsSamples) * 1000) / 1000, frames };
  });
  return { samples: samples.length, jsSamples, samplesAfter, stacks };
}
