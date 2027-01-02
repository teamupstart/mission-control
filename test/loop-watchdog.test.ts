import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import perfHooks from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test from "node:test";
import workerThreads from "node:worker_threads";
import { tempDir } from "./temp-root.mjs";
import {
  CaptureRateLimiter,
  LOOP_STALL_DEFAULT_THRESHOLD_MS,
  StallTracker,
  currentCaptureSurvival,
  hottestStacks,
  formatFrame,
  profileAttributable,
  profileClockOffsetUs,
  stallEndBound,
  CLOCK_OFFSET_MAX_BRACKET_US,
  loopStallProfileName,
  loopStallReportName,
  reportsToPrune,
  type CpuProfile,
  resolveLoopWatchdogConfig,
  resolveLoopWatchdogTuning,
  type StallEvent,
} from "../src/server/loop-watchdog-policy.ts";
import {
  CLOCK_OFFSET_ROUNDS,
  MainThreadSampler,
  measureProfileClockOffsetUs,
  pruneLoopStallReports,
  type InspectorSessionLike,
  type LoopStallMessage,
  type LoopStallReport,
} from "../src/server/loop-watchdog-capture.ts";
import { startLoopWatchdog, type LoopStallRecord } from "../src/server/loop-watchdog.ts";

/** Ticks a tracker every `step` ms with an unchanging heartbeat, collecting what it emits. */
function holdBeat(tracker: StallTracker, from: number, to: number, beat: number, step = 250): StallEvent[] {
  const events: StallEvent[] = [];
  for (let now = from; now <= to; now += step) events.push(...tracker.tick(now, beat));
  return events;
}

test("the threshold comes from MISSION_LOOP_STALL_MS, and an unusable value keeps the default", () => {
  assert.deepEqual(resolveLoopWatchdogConfig(undefined), { enabled: true, thresholdMs: LOOP_STALL_DEFAULT_THRESHOLD_MS, warning: null });
  assert.deepEqual(resolveLoopWatchdogConfig("  "), { enabled: true, thresholdMs: 5_000, warning: null });
  assert.deepEqual(resolveLoopWatchdogConfig("12000"), { enabled: true, thresholdMs: 12_000, warning: null });
  // The minimum is 1000ms exactly: one below is refused, the minimum and one above are taken.
  assert.deepEqual(resolveLoopWatchdogConfig("1000"), { enabled: true, thresholdMs: 1_000, warning: null });
  assert.deepEqual(resolveLoopWatchdogConfig("1001"), { enabled: true, thresholdMs: 1_001, warning: null });
  assert.deepEqual(resolveLoopWatchdogConfig("0"), { enabled: false, thresholdMs: null, warning: null });
  assert.deepEqual(resolveLoopWatchdogConfig("OFF"), { enabled: false, thresholdMs: null, warning: null });
  for (const bad of ["999", "500", "5s", "-1", "1e4", "abc"]) {
    const config = resolveLoopWatchdogConfig(bad);
    assert.equal(config.enabled, true, bad);
    assert.equal(config.thresholdMs, 5_000, bad);
    assert.match(config.warning ?? "", /MISSION_LOOP_STALL_MS/, bad);
  }
});

test("retention and the capture cooldown come from their MISSION_LOOP_STALL_* variables, and unusable values keep the defaults", () => {
  const read = (values: Record<string, string>) => (suffix: string) => values[suffix];
  assert.deepEqual(resolveLoopWatchdogTuning(read({})), {
    reportsKept: 10, reportsMaxBytes: 8 * 1024 * 1024, cooldownMs: 300_000, warnings: [],
  });
  assert.deepEqual(resolveLoopWatchdogTuning(read({
    LOOP_STALL_REPORTS_KEPT: "3", LOOP_STALL_REPORTS_MAX_BYTES: "1048576", LOOP_STALL_COOLDOWN_MS: "0",
  })), { reportsKept: 3, reportsMaxBytes: 1_048_576, cooldownMs: 0, warnings: [] });
  // Each minimum is exact: one below it is refused, and each refusal names its variable and default.
  const refused = resolveLoopWatchdogTuning(read({
    LOOP_STALL_REPORTS_KEPT: "0", LOOP_STALL_REPORTS_MAX_BYTES: "1048575", LOOP_STALL_COOLDOWN_MS: "-1",
  }));
  assert.deepEqual([refused.reportsKept, refused.reportsMaxBytes, refused.cooldownMs], [10, 8 * 1024 * 1024, 300_000]);
  assert.deepEqual(refused.warnings, [
    'MISSION_LOOP_STALL_REPORTS_KEPT="0" is not a whole number of at least 1; using 10',
    'MISSION_LOOP_STALL_REPORTS_MAX_BYTES="1048575" is not a whole number of at least 1048576; using 8388608',
    'MISSION_LOOP_STALL_COOLDOWN_MS="-1" is not a whole number of at least 0; using 300000',
  ]);
  assert.equal(resolveLoopWatchdogTuning(read({ LOOP_STALL_REPORTS_KEPT: "1" })).reportsKept, 1);
  assert.equal(resolveLoopWatchdogTuning(read({ LOOP_STALL_COOLDOWN_MS: "5m" })).warnings.length, 1);
});

test("a stall is reported once it reaches the threshold, never before, and ends when the heartbeat moves", () => {
  const tracker = new StallTracker({ thresholdMs: 5_000 });
  assert.deepEqual(tracker.tick(0, 1), []);
  // 4.75s without a beat is below the threshold.
  assert.deepEqual(holdBeat(tracker, 250, 4_750, 1), []);
  assert.equal(tracker.stalled, false);
  assert.deepEqual(tracker.tick(5_000, 1), [{ kind: "blocked", startedAt: 0, blockedMs: 5_000 }]);
  assert.equal(tracker.stalled, true);
  // However long it lasts, a stall is reported as blocked once.
  assert.deepEqual(holdBeat(tracker, 5_250, 20_000, 1), []);
  assert.deepEqual(tracker.tick(20_250, 2), [{ kind: "ended", startedAt: 0, blockedMs: 20_000 }]);
  assert.equal(tracker.stalled, false);
  // A healthy heartbeat afterwards emits nothing at all.
  for (let now = 20_500, beat = 3; now < 40_000; now += 250, beat += 1) assert.deepEqual(tracker.tick(now, beat), []);
});

test("a heartbeat that keeps moving never stalls, and blocked time below the threshold is forgotten", () => {
  const tracker = new StallTracker({ thresholdMs: 5_000 });
  tracker.tick(0, 1);
  holdBeat(tracker, 250, 4_000, 1);
  assert.deepEqual(tracker.tick(4_250, 2), []);
  assert.deepEqual(holdBeat(tracker, 4_500, 8_750, 2), [], "the 4s before the beat does not count toward the next stall");
});

test("a host sleep is not a stall: a late worker tick credits nothing", () => {
  const tracker = new StallTracker({ thresholdMs: 5_000, suspendGapMs: 2_000 });
  tracker.tick(0, 1);
  // The whole process froze for ten minutes; on wake the heartbeat is ten minutes old.
  assert.deepEqual(tracker.tick(600_000, 1), []);
  assert.equal(tracker.stalled, false);
  assert.deepEqual(tracker.tick(600_250, 2), [], "the beat resumed with no stall reported");
  // A real block afterwards still counts from zero.
  assert.deepEqual(holdBeat(tracker, 600_500, 605_250, 2).map((e) => e.kind), ["blocked"]);
});

test("captures are rate-limited to one per cooldown window", () => {
  const limiter = new CaptureRateLimiter(300_000);
  assert.equal(limiter.tryAcquire(1_000), true);
  assert.equal(limiter.tryAcquire(2_000), false);
  assert.equal(limiter.tryAcquire(300_999), false);
  assert.equal(limiter.tryAcquire(301_000), true);
  assert.equal(limiter.tryAcquire(301_001), false);
});

test("retention keeps the newest captures within the count and byte budget, and only touches captures", () => {
  const names = [0, 1, 2, 3, 4].map((i) => loopStallReportName(Date.UTC(2026, 10, 29, 13, 50, i), 42));
  assert.equal(names[0], "loop-stall-2026-11-29T13-50-00-000Z-42.json");
  assert.equal(loopStallProfileName(names[0]!), "loop-stall-2026-11-29T13-50-00-000Z-42.cpuprofile");
  const entries = [...names.map((name) => ({ name, size: 100 })), { name: "notes.txt", size: 10_000 }];
  assert.deepEqual(reportsToPrune(entries, { keep: 3, maxBytes: 10_000 }), [names[1], names[0]]);
  assert.deepEqual(reportsToPrune(entries, { keep: 10, maxBytes: 250 }), [names[2], names[1], names[0]]);
  // Once the budget is spent, every older capture goes, even ones small enough to fit.
  const mixed = [{ name: names[4]!, size: 100 }, { name: names[3]!, size: 900 }, { name: names[2]!, size: 10 }];
  assert.deepEqual(reportsToPrune(mixed, { keep: 10, maxBytes: 500 }), [names[3], names[2]]);
  // The total never exceeds the budget, even for the newest capture alone: it sheds its profile
  // first and keeps its report while that fits.
  const newestProfile = loopStallProfileName(names[4]!);
  assert.deepEqual(reportsToPrune([{ name: names[4]!, size: 300 }, { name: newestProfile, size: 9_999 }, { name: names[3]!, size: 1 }],
    { keep: 10, maxBytes: 500 }), [newestProfile], "the report and the older 1-byte capture still fit");
  assert.deepEqual(reportsToPrune([{ name: names[4]!, size: 9_999 }, { name: names[3]!, size: 1 }], { keep: 10, maxBytes: 10 }),
    [names[4]], "a report that alone is over the budget is not kept either; the older capture that fits is");
  // A report that cannot fit takes its profile with it, even when the profile alone would fit,
  // and a capture that is not kept holds no slot: with keep 1, the older capture that fits stays.
  assert.deepEqual(reportsToPrune([
    { name: names[4]!, size: 9_999 }, { name: loopStallProfileName(names[4]!), size: 5 }, { name: names[3]!, size: 1 },
  ], { keep: 1, maxBytes: 10 }), [names[4], loopStallProfileName(names[4]!)]);
  // Only generated names are captures: an operator's look-alike files are neither counted nor removed.
  assert.deepEqual(reportsToPrune([
    { name: names[4]!, size: 100 }, { name: "loop-stall-notes.json", size: 9_999 }, { name: "loop-stall-notes.json.tmp", size: 9_999 },
    { name: "loop-stall-2026-11-29T13-50-00-000Z-x.json", size: 9_999 },
  ], { keep: 1, maxBytes: 1_000 }), []);
  // A report and its profile are one capture: counted once, sized together, pruned together.
  const paired = names.slice(2).flatMap((name) => [{ name, size: 50 }, { name: loopStallProfileName(name), size: 150 }]);
  assert.deepEqual(reportsToPrune(paired, { keep: 2, maxBytes: 10_000 }), [loopStallProfileName(names[2]!), names[2]]);
  assert.deepEqual(reportsToPrune(paired, { keep: 10, maxBytes: 399 }), [
    loopStallProfileName(names[3]!), names[3], loopStallProfileName(names[2]!), names[2],
  ]);

  const dir = tempDir("mission-loop-watchdog-retention-");
  for (const name of [...names, loopStallProfileName(names[1]!), loopStallProfileName(names[4]!), "notes.txt"]) {
    writeFileSync(join(dir, name), "x".repeat(100));
  }
  assert.deepEqual(pruneLoopStallReports(dir, { keep: 2, maxBytes: 1_000_000 }),
    [names[2], loopStallProfileName(names[1]!), names[1], names[0]]);
  assert.deepEqual(readdirSync(dir).sort(), [names[3], names[4], loopStallProfileName(names[4]!), "notes.txt"].sort());
});

test("an interrupted write's temporary file is always pruned and never counted toward the budget", () => {
  const [older, newer] = [1, 2].map((i) => loopStallReportName(Date.UTC(2026, 10, 29, 13, 50, i), 42));
  const entries = [
    { name: newer!, size: 400 }, { name: `${newer}.tmp`, size: 9_000_000 },
    { name: older!, size: 400 }, { name: `${loopStallProfileName(older!)}.tmp`, size: 9_000_000 },
    { name: "notes.tmp", size: 9_000_000 },
  ];
  // Both captures fit a 1000-byte budget: the 18 MB of orphans neither counts nor survives,
  // and a temporary file that belongs to no capture is not touched.
  assert.deepEqual(reportsToPrune(entries, { keep: 10, maxBytes: 1_000 }), [`${loopStallProfileName(older!)}.tmp`, `${newer}.tmp`].sort());
});

test("which of the current capture's files retention removed", () => {
  const report = loopStallReportName(Date.UTC(2026, 10, 29, 13, 50, 0), 42);
  assert.deepEqual(currentCaptureSurvival([], report), { reportRemoved: false, profileRemoved: false });
  assert.deepEqual(currentCaptureSurvival([loopStallProfileName(report)], report), { reportRemoved: false, profileRemoved: true });
  assert.deepEqual(currentCaptureSurvival([report, loopStallProfileName(report), "other.json"], report), { reportRemoved: true, profileRemoved: true });
  assert.deepEqual(currentCaptureSurvival(["loop-stall-other.json"], report), { reportRemoved: false, profileRemoved: false });
});

test("the profile's hottest call paths are counted by whole stack, innermost first, without V8's pseudo-frames", () => {
  const frame = (functionName: string, lineNumber: number) => ({ functionName, url: "file:///daemon.mjs", lineNumber, columnNumber: 4 });
  const profile: CpuProfile = {
    startTime: 0, endTime: 1,
    nodes: [
      { id: 1, callFrame: { ...frame("(root)", -1), url: "" }, children: [2, 5, 6] },
      { id: 2, callFrame: frame("sweepSubmissions", 10), children: [3, 4] },
      { id: 3, callFrame: frame("readRow", 20) },
      { id: 4, callFrame: frame("decode", 30) },
      { id: 5, callFrame: { ...frame("(idle)", -1), url: "" } },
      { id: 6, callFrame: { ...frame("(garbage collector)", -1), url: "" } },
    ],
    samples: [3, 3, 3, 4, 5, 5, 6, 2],
  };
  const summary = hottestStacks(profile, 2);
  assert.equal(summary.samples, 8);
  assert.equal(summary.jsSamples, 5);
  assert.deepEqual(summary.stacks, [
    { hits: 3, share: 0.6, frames: [
      { functionName: "readRow", url: "file:///daemon.mjs", line: 21, column: 5 },
      { functionName: "sweepSubmissions", url: "file:///daemon.mjs", line: 11, column: 5 },
    ] },
    { hits: 1, share: 0.2, frames: [{ functionName: "sweepSubmissions", url: "file:///daemon.mjs", line: 11, column: 5 }] },
  ]);
  assert.deepEqual(hottestStacks({ ...profile, samples: [5, 6] }).stacks, [], "an idle profile has no stack");
});

/** Spins the main thread. Named, because the report has to name it. */
function blockTheMainThreadSynchronously(ms: number): number {
  const until = Date.now() + ms;
  let spins = 0;
  while (Date.now() < until) spins += 1;
  return spins;
}

function nextStall(stalls: LoopStallRecord[], count: number, timeoutMs = 10_000): Promise<LoopStallRecord> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (stalls.length >= count) {
        clearInterval(poll);
        resolve(stalls[count - 1]!);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(poll);
        reject(new Error(`no stall ${count} within ${timeoutMs}ms`));
      }
    }, 50);
  });
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long a block that must be captured lasts: detection takes the 1s threshold, and the rest
 * leaves the inspector time to start the profile and take the snapshot inside the stall even on a
 * loaded CI runner, where that has taken more than 1.5s.
 */
const CAPTURE_BLOCK_MS = 3_500;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("a synthetic block writes a CPU profile and a report naming the blocking function, a log line and a stall record; a second one inside the cooldown is not captured", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-capture-"), "diagnostics", "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l), workerLogsToStdout: false,
  });
  try {
    await settle(600);
    assert.equal(watchdog.capturing, true);
    assert.equal(await watchdog.ready, true, "the worker reported its first poll");
    assert.ok(lines.some((l) => /^\[watchdog\] capture worker ready threshold_ms=1000$/.test(l)), JSON.stringify(lines));
    // Healthy: the loop idles past the threshold and nothing is captured.
    await settle(1_500);
    assert.deepEqual(stalls, []);
    assert.deepEqual(readdirSync(reportDir), []);

    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const first = await nextStall(stalls, 1);
    assert.equal(first.capture, "captured");
    assert.equal(first.error, null);
    assert.ok(first.blockedMs >= 1_000 && first.blockedMs <= CAPTURE_BLOCK_MS + 1_000, `blocked ${first.blockedMs}ms`);
    assert.match(first.topFrame ?? "", /^blockTheMainThreadSynchronously \(.*loop-watchdog\.test\.ts:\d+:\d+\)$/);
    assert.ok(first.maxDelayMs >= 1_000, `histogram max ${first.maxDelayMs}ms`);
    assert.ok(first.reportPath && existsSync(first.reportPath));

    const report = JSON.parse(readFileSync(first.reportPath, "utf8")) as LoopStallReport;
    assert.equal(report.kind, "mission-control.loop-stall");
    assert.equal(report.version, 2);
    assert.equal(report.capture, "captured");
    assert.equal(report.pid, process.pid);
    // Owner-only: the report holds the daemon's call stacks.
    assert.equal(statSync(first.reportPath).mode & 0o777, 0o600);
    assert.equal(statSync(reportDir).mode & 0o777, 0o700);
    assert.ok(report.endedAt);
    // The profile: written beside the report, sampled while the main thread was blocked.
    const profile = report.profile!;
    assert.equal(profile.path, join(reportDir, loopStallProfileName(first.reportPath.split("/").at(-1)!)));
    assert.ok(profile.jsSamples > 100, `${profile.jsSamples} JavaScript samples`);
    assert.ok(profile.hottest[0]!.frames.some((f) => f.url.endsWith("loop-watchdog.test.ts")), JSON.stringify(profile.hottest[0]));
    const cpuprofile = JSON.parse(readFileSync(profile.path!, "utf8")) as CpuProfile;
    // The file keeps every sample; the summary splits them at the stall's first heartbeat.
    assert.ok(cpuprofile.nodes.length > 0);
    assert.equal(cpuprofile.samples?.length ?? 0, profile.samples + profile.samplesAfterStall);
    // The snapshot: the exact innermost frame, which names the function even though it was
    // compiled on-stack before the profile began.
    assert.equal(report.snapshot?.stale, false);
    assert.equal(report.snapshot?.frames[0]?.functionName, "blockTheMainThreadSynchronously");

    const line = lines.find((l) => l.startsWith("[watchdog] event_loop_blocked"));
    assert.match(line ?? "", new RegExp(`^\\[watchdog\\] event_loop_blocked ms=\\d+ started=\\S+Z p99_ms=\\d+ max_ms=\\d+ ` +
      `capture=captured report=${escape(first.reportPath)} top="blockTheMainThreadSynchronously `));

    // Inside the cooldown: still logged and recorded, but no second capture.
    blockTheMainThreadSynchronously(1_800);
    const second = await nextStall(stalls, 2);
    assert.equal(second.capture, "rate_limited");
    assert.equal(second.reportPath, null);
    assert.equal(second.topFrame, null);
    assert.deepEqual(readdirSync(reportDir).sort(), [first.reportPath.split("/").at(-1), profile.path!.split("/").at(-1)].sort());
  } finally {
    await watchdog.stop();
  }
});

test("a configured cooldown of 0 captures a second stall that the default would rate-limit", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-cooldown-zero-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false, cooldownMs: 0,
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    assert.equal((await nextStall(stalls, 1)).capture, "captured");
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const second = await nextStall(stalls, 2);
    assert.equal(second.capture, "captured", "no cooldown: the second stall is captured too");
    assert.ok(second.reportPath && existsSync(second.reportPath));
    assert.notEqual(second.reportPath, stalls[0]!.reportPath);
  } finally {
    await watchdog.stop();
  }
});

test("an inspector that refuses the session fails the capture, says why, and still leaves the report", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-inspector-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l),
    workerLogsToStdout: false, inspectorFaultForTest: "session",
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(1_800);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "failed");
    assert.equal(stall.topFrame, null);
    assert.match(stall.error ?? "", /inspector refused the session/);
    assert.ok(stall.reportPath && existsSync(stall.reportPath), "the report records the failure");
    const report = JSON.parse(readFileSync(stall.reportPath, "utf8")) as LoopStallReport;
    assert.equal(report.capture, "failed");
    assert.match(report.error ?? "", /inspector refused the session/);
    assert.equal(report.profile, null);
    assert.equal(report.snapshot, null);
    assert.deepEqual(readdirSync(reportDir), [stall.reportPath.split("/").at(-1)], "no profile was written");
    const line = lines.find((l) => l.startsWith("[watchdog] event_loop_blocked"));
    assert.match(line ?? "", / capture=failed report=\S+ error="the inspector refused the session \(test fault\)"$/);

    // The failed attempt still started the cooldown: a second stall inside it is not captured.
    blockTheMainThreadSynchronously(1_800);
    const second = await nextStall(stalls, 2);
    assert.equal(second.capture, "rate_limited");
    assert.equal(second.reportPath, null);
    assert.equal(second.error, null);
    assert.deepEqual(readdirSync(reportDir), [stall.reportPath.split("/").at(-1)], "no new report");
    assert.match(lines.filter((l) => l.startsWith("[watchdog] event_loop_blocked"))[1] ?? "", / capture=rate_limited report=none$/);
  } finally {
    await watchdog.stop();
  }
});

test("a snapshot that fails after the profile started still captures from the profile, and says why the snapshot is missing", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-snapshot-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, inspectorFaultForTest: "snapshot",
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured", "the profile alone carries the capture");
    assert.equal(stall.error, null);
    // No snapshot, so the top frame is the profile's hottest stack, in this file.
    assert.match(stall.topFrame ?? "", /\(.*loop-watchdog\.test\.ts:\d+:\d+\)$/);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.capture, "captured");
    assert.equal(report.snapshot, null);
    assert.equal(report.error, "snapshot: Debugger.pause failed (test fault)");
    assert.ok(report.profile?.path && existsSync(report.profile.path), "the profile was still saved");
    assert.ok(report.profile.jsSamples > 100, `${report.profile.jsSamples} JavaScript samples`);
    assert.ok(report.profile.hottest[0]!.frames.some((f) => f.url.endsWith("loop-watchdog.test.ts")));
  } finally {
    await watchdog.stop();
  }
});

test("a profile that cannot be stopped still captures from the snapshot, and saves no profile", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-profile-stop-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, inspectorFaultForTest: "profile_stop",
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured", "the snapshot alone carries the capture");
    assert.equal(stall.error, null);
    assert.match(stall.topFrame ?? "", /^blockTheMainThreadSynchronously \(/);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.capture, "captured");
    assert.equal(report.error, "profile: Profiler.stop failed (test fault)");
    assert.equal(report.snapshot?.frames[0]?.functionName, "blockTheMainThreadSynchronously");
    // The profile started, so its start is recorded, but nothing it sampled was kept.
    assert.equal(report.profile?.path, null);
    assert.equal(report.profile?.samples, 0);
    assert.deepEqual(report.profile?.hottest, []);
    assert.deepEqual(readdirSync(reportDir).filter((name) => !name.endsWith(".json")), [], "no profile file");
  } finally {
    await watchdog.stop();
  }
});

test("a stall longer than the profile cap stops the profile at the cap, while still blocked, and is recorded on recovery", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-profile-cap-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, maxProfileMs: 500,
  });
  try {
    await settle(600);
    // Detection at ~1s, the cap at ~1.5s, and the block goes on to 4s.
    blockTheMainThreadSynchronously(4_000);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured");
    assert.ok(stall.blockedMs >= 3_000, `blocked ${stall.blockedMs}ms`);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    const profile = report.profile!;
    assert.ok(profile.path && existsSync(profile.path));
    // Stopped near the cap, not at the stall's end 2.5s later.
    assert.ok(profile.durationMs >= 450 && profile.durationMs < 1_500, `profiled ${profile.durationMs}ms`);
    const cpuprofile = JSON.parse(readFileSync(profile.path, "utf8")) as CpuProfile;
    const spanMs = (cpuprofile.endTime - cpuprofile.startTime) / 1_000;
    assert.ok(spanMs >= 450 && spanMs < 1_500, `the saved profile spans ${spanMs}ms`);
    // Every sample in it was taken while the main thread was blocked, so it is all JavaScript.
    assert.ok(profile.jsSamples / profile.samples > 0.9, `${profile.jsSamples}/${profile.samples} JavaScript samples`);
    assert.ok(report.blockedMs >= 3_000 && report.endedAt, "the stall itself is recorded in full on recovery");
  } finally {
    await watchdog.stop();
  }
});

test("a report that cannot be written fails the capture and points at no file", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-write-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l), workerLogsToStdout: false,
  });
  try {
    await settle(600);
    // The report directory is replaced by a plain file, so nothing can be written inside it - for
    // any user, root included, which a permission change would not achieve.
    rmSync(reportDir, { recursive: true });
    writeFileSync(reportDir, "");
    blockTheMainThreadSynchronously(1_800);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "failed");
    assert.equal(stall.reportPath, null);
    assert.equal(stall.topFrame, null);
    assert.match(stall.error ?? "", /^report: .*ENOTDIR/);
    assert.equal(statSync(reportDir).isFile(), true, "nothing was written");
    const line = lines.find((l) => l.startsWith("[watchdog] event_loop_blocked"));
    assert.match(line ?? "", / capture=failed report=none error="report: .*ENOTDIR/);
  } finally {
    await watchdog.stop();
  }
});

/**
 * Blocks the main thread, and once the worker has written the report at detection, occupies the
 * profile's path with a directory: the report keeps writing, and only the profile's rename fails.
 */
function blockAndOccupyTheProfilePath(reportDir: string, ms: number): string | null {
  let occupied: string | null = null;
  const until = Date.now() + ms;
  let nextLook = 0;
  while (Date.now() < until) {
    if (occupied || Date.now() < nextLook) continue;
    nextLook = Date.now() + 20;
    const report = readdirSync(reportDir).find((name) => name.endsWith(".json"));
    if (report) mkdirSync(occupied = join(reportDir, loopStallProfileName(report)));
  }
  return occupied;
}

test("a profile that cannot be written leaves the report, says why, and claims no profile file", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-profile-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l), workerLogsToStdout: false,
  });
  try {
    await settle(600);
    const occupied = blockAndOccupyTheProfilePath(reportDir, CAPTURE_BLOCK_MS);
    assert.ok(occupied, "the report appeared while the main thread was still blocked");
    const stall = await nextStall(stalls, 1);
    // The snapshot still names the function, so the capture stands; only the profile is lost.
    assert.equal(stall.capture, "captured");
    assert.equal(stall.error, null);
    assert.ok(stall.reportPath && existsSync(stall.reportPath));
    const report = JSON.parse(readFileSync(stall.reportPath, "utf8")) as LoopStallReport;
    assert.equal(report.capture, "captured");
    // The sampler may interrupt an fs or path helper called by the blocking fixture.
    const frames = report.snapshot && !report.snapshot.stale && report.snapshot.frames.length
      ? report.snapshot.frames : report.profile?.hottest[0]?.frames;
    assert.ok(frames?.length);
    assert.equal(stall.topFrame, formatFrame(frames[0]!));
    assert.ok(frames.some(frame => frame.functionName === "blockAndOccupyTheProfilePath" && frame.url.endsWith("loop-watchdog.test.ts")));
    assert.equal(report.profile?.path, null, "a profile that was not saved is not claimed");
    assert.ok((report.profile?.samples ?? 0) > 0, "the summary of what was sampled survives");
    assert.match(report.error ?? "", /^profile: /);
    assert.ok(statSync(occupied).isDirectory(), "nothing was written over the occupied path");
    assert.deepEqual(readdirSync(reportDir).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left behind");
    assert.match(lines.find((l) => l.startsWith("[watchdog] event_loop_blocked")) ?? "", / capture=captured report=\S+\.json /);
  } finally {
    await watchdog.stop();
  }
});

test("a profile over the byte budget is summarised in the report and not saved, so the capture stays within the cap", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-profile-budget-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  // 256 bytes left for the profile after the report's 256 KiB headroom: less than any real profile,
  // whose node table alone is larger, however few samples a loaded machine gives it.
  const reportsMaxBytes = 256 * 1024 + 256;
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false, reportsMaxBytes,
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured");
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.profile?.path, null);
    assert.match(report.error ?? "", /^profile: \d+ bytes is over the 256-byte budget, so it was not saved$/);
    assert.ok((report.profile?.jsSamples ?? 0) > 0, "the summary of what was sampled is kept");
    assert.ok(report.profile!.hottest.length > 0);
    const names = readdirSync(reportDir);
    assert.deepEqual(names, [stall.reportPath!.split("/").at(-1)]);
    const total = names.reduce((sum, name) => sum + statSync(join(reportDir, name)).size, 0);
    assert.ok(total <= reportsMaxBytes, `${total} bytes on disk`);
  } finally {
    await watchdog.stop();
  }
});

test("the profile cap holds while the snapshot is still waiting on the main thread", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-cap-slow-snapshot-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, maxProfileMs: 500, inspectorFaultForTest: "snapshot_slow",
  });
  try {
    await settle(600);
    // Detection at ~1s, the cap at ~1.5s, and the snapshot answers only at ~4s.
    blockTheMainThreadSynchronously(5_000);
    const stall = await nextStall(stalls, 1, 20_000);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.ok(report.profile!.durationMs >= 450 && report.profile!.durationMs < 1_500,
      `profiled ${report.profile!.durationMs}ms; waiting for the 3s snapshot would have taken it past 3000ms`);
    assert.ok(report.profile!.path && existsSync(report.profile!.path));
    // The slow snapshot still lands inside the stall and still names the function.
    assert.equal(report.snapshot?.stale, false);
    assert.equal(report.snapshot?.frames[0]?.functionName, "blockTheMainThreadSynchronously");
    assert.equal(stall.capture, "captured");
  } finally {
    await watchdog.stop();
  }
});

test("a stall that straddles a summary-window reset keeps its delay percentiles", async (t) => {
  const reportDir = join(tempDir("mission-loop-watchdog-summary-reset-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  // A single long sample can be above p99. Drive the histogram and worker delivery
  // separately so the test decides which window owns that sample.
  const histogram = perfHooks.createHistogram();
  for (let sample = 0; sample < 110; sample++) histogram.record(20_000_000);
  histogram.record(3_000_000_000);
  const delayMonitor = t.mock.method(perfHooks, "monitorEventLoopDelay", () =>
    Object.assign(histogram, { enable: () => true, disable: () => true }));
  const worker = new class extends EventEmitter {
    unref() {}
    async terminate() { return 0; }
  }();
  const workerConstructor = t.mock.method(workerThreads, "Worker", function () { return worker; });
  syncBuiltinESMExports();
  t.after(() => {
    delayMonitor.mock.restore();
    workerConstructor.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000 });
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l),
    workerLogsToStdout: false, summaryEveryMs: 3_500,
  });
  try {
    const previousMax = Math.round(histogram.max / 1e6);
    t.mock.timers.tick(4_000);
    assert.equal(histogram.count, 0, "the summary reset the histogram before the worker reported the stall");
    histogram.record(10_000_000);
    const result = { type: "stall", blockedMs: 3_000, capture: "captured", reportPath: null, topFrame: null, error: null };
    worker.emit("message", { ...result, startedAt: 2_000 });
    assert.match(lines.find((line) => line.startsWith("[watchdog] loop ")) ?? "", /p99_ms=20/);
    assert.deepEqual([stalls[0]?.p99DelayMs, stalls[0]?.maxDelayMs], [20, previousMax]);

    worker.emit("message", { ...result, startedAt: Date.now() });
    assert.deepEqual([stalls[1]?.p99DelayMs, stalls[1]?.maxDelayMs], [10, 10]);
  } finally {
    await watchdog.stop();
  }
});

/** A stand-in for the main isolate's inspector session, driven by the test. */
function fakeSession(answer: (method: string) => "ok" | "never" | "error") {
  const listeners = new Map<string, (message: { params?: unknown }) => void>();
  const posted: string[] = [];
  const state = { disconnected: false };
  const session: InspectorSessionLike = {
    connectToMainThread() {},
    on(event, listener) { listeners.set(event, listener); return session; },
    post(method, _params, callback) {
      posted.push(method);
      const outcome = answer(method);
      if (outcome === "ok") queueMicrotask(() => callback(null, {}));
      else if (outcome === "error") queueMicrotask(() => callback(new Error(`${method} refused`)));
    },
    disconnect() { state.disconnected = true; },
  };
  // An explicit pause by default, the kind `Debugger.pause` causes; a test passes others.
  const pause = (params: { reason?: string; hitBreakpoints?: string[] } = { reason: "other" }) =>
    listeners.get("Debugger.paused")!({ params: { callFrames: [], ...params } });
  return { session, posted, pause, state };
}

const settleMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

for (const [what, answer] of [
  ["the pause request itself times out", (method: string): "ok" | "never" => (method === "Debugger.pause" ? "never" : "ok")],
  ["the pause is acknowledged but never lands in time", (): "ok" | "never" => "ok"],
] as const) {
  test(`a late pause is resumed when ${what}, so the main thread is never left stopped`, async () => {
    const fake = fakeSession(answer);
    const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 50 });
    await sampler.open();
    await assert.rejects(sampler.snapshot(() => 0n), /timed out after 50ms/);
    assert.equal(fake.posted.includes("Debugger.resume"), false);
    // The main thread finally takes the interrupt and pauses, after the snapshot gave up.
    fake.pause();
    assert.equal(fake.posted.at(-1), "Debugger.resume", "the abandoned pause was resumed");
  });
}

for (const [what, reply] of [
  ["never answers", "never"],
  ["fails", "error"],
] as const) {
  test(`a pause that lands before its own request ${what} is resumed, so the main thread is not left stopped`, async () => {
    const fake = fakeSession((method) => (method === "Debugger.pause" ? reply : "ok"));
    const post = fake.session.post.bind(fake.session);
    fake.session.post = (method, params, callback) => {
      post(method, params, callback);
      // The main thread takes the interrupt and pauses before the request's reply is settled.
      if (method === "Debugger.pause") queueMicrotask(() => fake.pause());
    };
    const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 1_000 });
    await sampler.open();
    await assert.rejects(sampler.snapshot(() => 0n), reply === "never" ? /Debugger\.pause timed out after 50ms/ : /Debugger\.pause refused/);
    assert.equal(fake.posted.at(-1), "Debugger.resume", "the landed pause was resumed");
    assert.equal(fake.state.disconnected, false, "the resume worked, so the session stays");
  });
}

test("a pause that lands before its failed request, whose resume also fails, disconnects the session", async () => {
  const fake = fakeSession((method) => (method === "Debugger.pause" || method === "Debugger.resume" ? "error" : "ok"));
  const post = fake.session.post.bind(fake.session);
  fake.session.post = (method, params, callback) => {
    post(method, params, callback);
    if (method === "Debugger.pause") queueMicrotask(() => fake.pause());
  };
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 1_000 });
  await sampler.open();
  await assert.rejects(sampler.snapshot(() => 0n), /Debugger\.pause refused/);
  assert.equal(fake.posted.at(-1), "Debugger.resume");
  assert.equal(fake.state.disconnected, true, "disconnecting released the thread");
  assert.equal(sampler.isReleased, true);
});

test("a resume that never answers disconnects the session, which releases the main thread, and keeps the frames", async () => {
  const fake = fakeSession((method) => (method === "Debugger.resume" ? "never" : "ok"));
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 1_000 });
  await sampler.open();
  const snapshot = sampler.snapshot(() => 0n);
  await settleMicrotasks();
  fake.pause();
  const result = await snapshot;
  assert.match(result.releaseError ?? "", /^Debugger\.resume timed out after 50ms; disconnected the inspector session/);
  assert.deepEqual(result.frames, [], "the frames read before the resume are returned");
  assert.equal(fake.state.disconnected, true);
  assert.equal(sampler.isReleased, true);
  // Nothing more is sent on a released session, and closing it later sends nothing either.
  const before = fake.posted.length;
  await assert.rejects(sampler.stopProfile(), /Profiler\.stop: the inspector session was released/);
  await sampler.close();
  assert.equal(fake.posted.length, before);
});

test("a late pause whose resume is refused disconnects the session rather than leave the main thread stopped", async () => {
  const fake = fakeSession((method) => (method === "Debugger.pause" ? "never" : method === "Debugger.resume" ? "error" : "ok"));
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 50 });
  await sampler.open();
  await assert.rejects(sampler.snapshot(() => 0n), /Debugger\.pause timed out/);
  fake.pause();
  await settleMicrotasks();
  assert.equal(fake.posted.at(-1), "Debugger.resume");
  assert.equal(fake.state.disconnected, true, "the refused resume was followed by a disconnect");
});

test("on the real main thread, a failed resume after the snapshot releases the thread at once and the capture stands", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-resume-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, inspectorFaultForTest: "resume_fail",
  });
  try {
    assert.equal(await watchdog.ready, true);
    // The worker writes the snapshot after disconnecting. Reaching that write from this
    // synchronous block proves that the snapshot landed and the main thread was released.
    assert.ok(blockUntil(() => snapshotWritten(reportDir)), "the released snapshot was written during the stall");
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured", "the snapshot's frames were kept");
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.snapshot?.stale, false);
    assert.ok(report.snapshot?.frames.some((frame) => frame.functionName === blockUntil.name));
    assert.equal(stall.topFrame, formatFrame(report.snapshot!.frames[0]!));
    assert.match(report.error ?? "", /^snapshot: Debugger\.resume failed \(test fault\); disconnected the inspector session to release the main thread/);
    // The released session cannot stop the profile, and says so instead of claiming one.
    assert.match(report.error ?? "", /; profile: Profiler\.stop: the inspector session was released$/);
    assert.equal(report.profile?.path, null);
  } finally {
    await watchdog.stop();
  }
});

const directoryBytes = (dir: string) => readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);

test("during a stall that outlasts its profile, writing the profile prunes to the byte cap before the stall ends", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-mid-stall-retention-"), "loop-stalls");
  mkdirSync(reportDir, { recursive: true });
  const reportsMaxBytes = 1024 * 1024;
  const old = join(reportDir, loopStallReportName(Date.UTC(2020, 0, 1), 7));
  // Leave room for the initial report, then let the profile write use up that room.
  const initialRoom = 1_024;
  writeFileSync(old, Buffer.alloc(reportsMaxBytes - initialRoom));
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, maxProfileMs: 1_000, reportsMaxBytes, debuggerAttachableForTest: true,
  });
  try {
    assert.equal(await watchdog.ready, true);
    // Watch both publication and deletion while the heartbeat is blocked. Seeing a
    // profile alone can precede pruning, and ending the stall triggers another prune.
    assert.ok(blockUntil(() => !existsSync(old) && readdirSync(reportDir).some((name) => name.endsWith(".cpuprofile"))),
      "the profile was published and the older capture pruned during the stall");
    const names = readdirSync(reportDir).sort();
    const report = names.find((name) => name.endsWith(".json"));
    assert.ok(report);
    assert.deepEqual(names, [loopStallProfileName(report), report].sort());
    const during = JSON.parse(readFileSync(join(reportDir, report), "utf8")) as LoopStallReport;
    assert.equal(during.endedAt, null, "the prune did not wait for the heartbeat to recover");
    const bytes = directoryBytes(reportDir);
    assert.ok(bytes > initialRoom && bytes <= reportsMaxBytes, `capture size ${bytes} bytes`);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "captured");
    assert.ok(existsSync(stall.reportPath!));
  } finally {
    await watchdog.stop();
  }
});

test("a snapshot that lands after the profile stopped rewrites the report within the byte cap, mid-stall", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-late-snapshot-retention-"), "loop-stalls");
  mkdirSync(reportDir, { recursive: true });
  const reportsMaxBytes = 1024 * 1024;
  const old = [0, 1].map((i) => loopStallReportName(Date.UTC(2020, 0, 1, 0, 0, i), 7));
  for (const name of old) writeFileSync(join(reportDir, name), "x".repeat(100_000));
  const filler = loopStallReportName(Date.UTC(2020, 0, 1, 0, 0, 5), 7);
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, maxProfileMs: 500, reportsMaxBytes, inspectorFaultForTest: "snapshot_slow",
  });
  try {
    await settle(600);
    // Detection at ~1s, the profile written at its cap at ~1.6s, the top-up at 2.5s, the slow
    // snapshot rewriting the report with its frames at ~4.2s, and the measurement at 5.5s.
    blockTheMainThreadSynchronously(2_500);
    const atTopUp = readdirSync(reportDir);
    const report = atTopUp.find((name) => name.endsWith(".json") && name !== filler && !old.includes(name));
    assert.ok(report && atTopUp.includes(loopStallProfileName(report)), `report and profile by 2.5s: ${JSON.stringify(atTopUp)}`);
    const reportPath = join(reportDir, report);
    assert.equal((JSON.parse(readFileSync(reportPath, "utf8")) as LoopStallReport).snapshot, null, "the snapshot has not landed yet");
    writeFileSync(join(reportDir, filler), "x".repeat(reportsMaxBytes - directoryBytes(reportDir) - 1));
    blockTheMainThreadSynchronously(3_000);
    // Still blocked: the stall has not ended, so only the rewrite's own prune can have run.
    const names = readdirSync(reportDir).sort();
    const total = directoryBytes(reportDir);
    const rewritten = JSON.parse(readFileSync(reportPath, "utf8")) as LoopStallReport;
    assert.equal(rewritten.snapshot?.frames[0]?.functionName, "blockTheMainThreadSynchronously", "the late snapshot grew the report");
    assert.ok(total <= reportsMaxBytes, `${total} bytes on disk mid-stall, over the ${reportsMaxBytes}-byte cap`);
    assert.ok(names.includes(report) && names.includes(loopStallProfileName(report)), "the current capture is kept whole");
    assert.equal(names.includes(old[0]!), false, "the oldest capture made room");
    const stall = await nextStall(stalls, 1, 20_000);
    assert.equal(stall.capture, "captured");
  } finally {
    await watchdog.stop();
  }
});

test("the profile summary can be bounded to the stall: samples after the bound are counted, not summarised", () => {
  const frame = (functionName: string) => ({ functionName, url: "file:///daemon.mjs", lineNumber: 0, columnNumber: 0 });
  const profile: CpuProfile = {
    startTime: 1_000, endTime: 1_600,
    nodes: [
      { id: 1, callFrame: { ...frame("(root)"), url: "" }, children: [2, 3] },
      { id: 2, callFrame: frame("stallingQuery") },
      { id: 3, callFrame: frame("workAfterTheStall") },
    ],
    // Samples at 1100, 1200, 1300 (the stall) and 1400, 1500 (after it).
    samples: [2, 2, 2, 3, 3],
    timeDeltas: [100, 100, 100, 100, 100],
  };
  const bounded = hottestStacks(profile, 5, 1_300);
  assert.equal(bounded.samples, 3);
  assert.equal(bounded.samplesAfter, 2);
  assert.deepEqual(bounded.stacks.map((s) => s.frames[0]!.functionName), ["stallingQuery"]);
  const unbounded = hottestStacks(profile);
  assert.equal(unbounded.samplesAfter, 0);
  assert.deepEqual(unbounded.stacks.map((s) => s.frames[0]!.functionName), ["stallingQuery", "workAfterTheStall"]);
});

test("the stall's end is placed on the profile's clock only when the ring still holds the first beat after it", () => {
  const times = new Map<number, bigint>([[1 + Number(11n % 8n), 5_000_000_000n]]);
  const base = {
    beatAtStart: 10n, profileStartUs: 4_000_000, startedAtHrUs: 4_000_100, clockOffsetUs: 0,
    readBeatTimeNs: (slot: number) => times.get(slot) ?? 0n, ringSlots: 8,
  };
  // Still stalled: every sample is the stall's.
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 10n }), { untilUs: null, bounded: true });
  // Recovered, and the first beat after the stall (11) is still in the ring.
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 12n }), { untilUs: 5_000_000, bounded: true });
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 18n }), { untilUs: 5_000_000, bounded: true });
  // Eight beats on, beat 11's slot has been overwritten: the end can no longer be placed.
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 19n }), { untilUs: null, bounded: false });
  // A profile start that the offset does not place near when Profiler.start answered: the offset
  // no longer holds for this profile, so it cannot be bounded.
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 12n, startedAtHrUs: 4_000_000 + 5_000_001 }), { untilUs: null, bounded: false });
  // An offset that could not be measured cannot bound it either, once the heartbeat has moved.
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 12n, clockOffsetUs: null }), { untilUs: null, bounded: false });
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => 10n, clockOffsetUs: null }), { untilUs: null, bounded: true });
  // The heartbeat laps the ring while the slot is being read (18 before, 19 after): the slot may
  // now hold beat 19's time, so the end is not placed.
  const reads = [18n, 19n];
  assert.deepEqual(stallEndBound({ ...base, readBeatNow: () => reads.shift() ?? 19n }), { untilUs: null, bounded: false });
});

test("on a Mac that has slept, the stall's end is moved onto the profile's clock by the measured offset", () => {
  // V8's profile clock leaves out sleep and process.hrtime counts it: 1135 s apart on the
  // machine that reported this, with the profile clock behind.
  const sleptUs = 1_135_000_000;
  const hrStartUs = 2_000_000_000;
  const times = new Map<number, bigint>([[1 + Number(11n % 8n), BigInt(hrStartUs + 3_000_000) * 1000n]]);
  const bound = stallEndBound({
    beatAtStart: 10n, readBeatNow: () => 12n, ringSlots: 8,
    profileStartUs: hrStartUs - sleptUs - 150, startedAtHrUs: hrStartUs, clockOffsetUs: -sleptUs,
    readBeatTimeNs: (slot: number) => times.get(slot) ?? 0n,
  });
  // Three seconds after the profile started, on the profile's own clock.
  assert.deepEqual(bound, { untilUs: hrStartUs - sleptUs + 3_000_000, bounded: true });
  // The same profile read as if the clocks agreed - what the watchdog did before - cannot be bounded.
  assert.deepEqual(stallEndBound({
    beatAtStart: 10n, readBeatNow: () => 12n, ringSlots: 8,
    profileStartUs: hrStartUs - sleptUs - 150, startedAtHrUs: hrStartUs, clockOffsetUs: 0,
    readBeatTimeNs: (slot: number) => times.get(slot) ?? 0n,
  }), { untilUs: null, bounded: false });
  // A sleep while the profile ran changes the offset after the start, by more than the start's latency allows.
  assert.deepEqual(stallEndBound({
    beatAtStart: 10n, readBeatNow: () => 12n, ringSlots: 8,
    profileStartUs: hrStartUs - sleptUs, startedAtHrUs: hrStartUs, clockOffsetUs: -sleptUs - 60_000_000,
    readBeatTimeNs: (slot: number) => times.get(slot) ?? 0n,
  }), { untilUs: null, bounded: false });
});

test("the clock offset is the middle of where its hrtime brackets overlap, and loose, broken or contradictory ones give none", () => {
  const reading = (profileUs: number, hrBeforeUs: number, hrAfterUs: number) => ({ profileUs, hrBeforeUs, hrAfterUs });
  // One tight bracket: 1135 s of sleep, profile clock behind.
  assert.equal(profileClockOffsetUs([reading(865_000_100, 2_000_000_000, 2_000_000_200)]), -1_135_000_000);
  assert.equal(profileClockOffsetUs([reading(5_000, 4_990, 5_010)]), 0);
  // As measured: a slow start (stamped as it began, 13 ms bracket) and a fast stop (1.6 ms
  // bracket). The start alone is off by half its bracket; the stop narrows it to under a millisecond.
  const sleptUs = 1_135_000_000;
  const start = reading(10_000_020 - sleptUs, 10_000_000, 10_013_000);
  const stop = reading(10_013_900 - sleptUs, 10_013_000, 10_014_600);
  const offset = profileClockOffsetUs([start, stop])!;
  assert.ok(Math.abs(offset + sleptUs) <= 800, `offset ${offset}`);
  assert.ok(Math.abs(profileClockOffsetUs([start])! + sleptUs) > 6_000, "the start alone is several ms off");
  // Within the limit only as a whole: two loose brackets whose overlap is tight are usable.
  assert.notEqual(profileClockOffsetUs([reading(0, 0, 30_000), reading(40_000, 30_000, 45_000)]), null);
  assert.equal(profileClockOffsetUs([reading(5_000, 0, CLOCK_OFFSET_MAX_BRACKET_US)]), 5_000 - CLOCK_OFFSET_MAX_BRACKET_US / 2);
  assert.equal(profileClockOffsetUs([reading(5_000, 0, CLOCK_OFFSET_MAX_BRACKET_US + 1)]), null);
  // Readings that cannot both be true: the clocks moved apart between them.
  assert.equal(profileClockOffsetUs([reading(1_000, 1_000, 1_010), reading(5_000_000, 2_000, 2_010)]), null);
  assert.equal(profileClockOffsetUs([reading(5_000, 10, 0)]), null);
  assert.equal(profileClockOffsetUs([reading(Number.NaN, 0, 10)]), null);
  assert.equal(profileClockOffsetUs([]), null);
  assert.equal(profileClockOffsetUs(null), null);
});

test("the clock offset is measured on this machine, agrees with a profile started on the same clock, and a fault refuses it", async () => {
  const offset = measureProfileClockOffsetUs();
  assert.ok(offset !== null && Number.isFinite(offset), `measured ${offset}`);
  // A profile started now, on its own session, must land within the measured offset of hrtime.
  const { Session } = await import("node:inspector");
  const session = new Session();
  session.connect();
  try {
    const post = (method: string) => new Promise<unknown>((resolve, reject) => {
      session.post(method, (error, result) => (error ? reject(error) : resolve(result)));
    });
    await post("Profiler.enable");
    const before = Number(process.hrtime.bigint() / 1000n);
    await post("Profiler.start");
    const after = Number(process.hrtime.bigint() / 1000n);
    const { profile } = await post("Profiler.stop") as { profile: CpuProfile };
    const placed = profile.startTime - offset;
    assert.ok(placed >= before - 50_000 && placed <= after + 50_000, `start ${placed} against [${before}, ${after}]`);
  } finally {
    session.disconnect();
  }
  assert.equal(measureProfileClockOffsetUs("clock_offset"), null);
});

/** `process.hrtime` in us, with `shift(call)` added to its `call`th read (counted from 1). */
function shiftedHrUs(shift: (call: number) => number): () => number {
  let call = 0;
  return () => {
    call += 1;
    return Number(process.hrtime.bigint() / 1000n) + shift(call);
  };
}

test("a round whose thread was preempted inside both calls does not cost the clock offset: a later round settles it", () => {
  // The two after-reads of the first round come back 60 ms late, as when the thread lost the CPU
  // inside each call. Either reading alone then spans 60 ms, past what the offset may be uncertain over.
  const preemptedFirstRound = (call: number) => (call === 2 || call === 4 ? 60_000 : 0);
  assert.equal(measureProfileClockOffsetUs(null, shiftedHrUs(preemptedFirstRound), 1), null, "one round is not enough");
  const offset = measureProfileClockOffsetUs(null, shiftedHrUs(preemptedFirstRound));
  const honest = measureProfileClockOffsetUs();
  assert.ok(offset !== null && honest !== null, `measured ${offset} and ${honest}`);
  assert.ok(Math.abs(offset - honest) <= CLOCK_OFFSET_MAX_BRACKET_US, `${offset} against ${honest}`);
});

test("rounds that contradict each other, as when the machine slept between them, still measure no offset", () => {
  // From the second round on, hrtime is 1135 s further ahead of the profile clock than in the first.
  const sleptAfterFirstRound = (call: number) => (call === 2 || call === 4 ? 60_000 : call > 4 ? 1_135_000_000 : 0);
  assert.equal(measureProfileClockOffsetUs(null, shiftedHrUs(sleptAfterFirstRound)), null);
  assert.ok(CLOCK_OFFSET_ROUNDS > 1);
});

test("a clock offset that cannot be measured leaves the profile unbounded, says why, and a profile alone does not capture", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-clock-offset-fault-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false,
    debuggerAttachableForTest: true, inspectorFaultForTest: "clock_offset",
  });
  try {
    assert.equal(await watchdog.ready, true);
    blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
    const stall = await nextStall(stalls, 1);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.snapshot, null, "no pause was requested");
    assert.equal(report.profile?.boundedToStall, false);
    assert.match(report.error ?? "", /profile: the profiler clock's offset from process\.hrtime could not be measured/);
    assert.match(report.error ?? "", /profile: its samples could not be bounded to the stall/);
    assert.equal(stall.capture, "failed", "an unbounded profile is not the stall's");
    assert.equal(stall.topFrame, null);
  } finally {
    await watchdog.stop();
  }
});

test("only a profile that began inside the stall and is bounded to it may stand for the stall", () => {
  assert.equal(profileAttributable({ stale: false, boundedToStall: true }), true);
  assert.equal(profileAttributable({ stale: false, boundedToStall: false }), false, "an unbounded profile may hold later work");
  assert.equal(profileAttributable({ stale: true, boundedToStall: true }), false, "a profile that began after the stall");
  assert.equal(profileAttributable(null), false);
});

/** Spins after the stall has ended; it must never be reported as the stall's stack. */
function workAfterTheStallRecovered(ms: number): number {
  const until = Date.now() + ms;
  let spins = 0;
  while (Date.now() < until) spins += 1;
  return spins;
}

/** The same spin as `workAfterTheStallRecovered`, under its own name for a second run in this process. */
function workAfterTheStallRecoveredOnASleptMac(ms: number): number {
  const until = Date.now() + ms;
  let spins = 0;
  while (Date.now() < until) spins += 1;
  return spins;
}

/** The report in `dir` holds a snapshot: the profile started, and the snapshot landed, inside the stall. */
function snapshotWritten(dir: string): boolean {
  const name = existsSync(dir) ? readdirSync(dir).find((n) => n.endsWith(".json")) : undefined;
  if (!name) return false;
  try {
    return (JSON.parse(readFileSync(join(dir, name), "utf8")) as LoopStallReport).snapshot !== null;
  } catch {
    return false;
  }
}

/**
 * Keep the heartbeat blocked while the worker reaches the requested capture phase.
 * Poll every 10ms so the main thread spends most of its time in the spin.
 */
function blockUntil(condition: () => boolean): boolean {
  const deadline = Date.now() + 20_000;
  let nextCheck = 0;
  while (Date.now() < deadline) {
    if (Date.now() < nextCheck) continue;
    if (condition()) return true;
    nextCheck = Date.now() + 10;
  }
  return false;
}

/** `process.hrtime` ahead of V8's profile clock by the 1135 s of sleep seen on the reporting Mac. */
const SLEPT_MAC_HRTIME_AHEAD_US = 1_135_000_000;

// Each run spins in its own function: a second call into an already-optimized spin is credited to
// its caller (the profile's measured blind spot), so the raw profile would no longer name it.
for (const [label, hrtimeAheadUs, recoveredWork] of [
  ["", 0, workAfterTheStallRecovered],
  [" on a Mac that has slept since boot", SLEPT_MAC_HRTIME_AHEAD_US, workAfterTheStallRecoveredOnASleptMac],
] as const) {
  test(`work that runs after the stall's first heartbeat, while the profile is still running, is left out of the stall's summary${label}`, async () => {
    const reportDir = join(tempDir("mission-loop-watchdog-post-stall-work-"), "loop-stalls");
    const stalls: LoopStallRecord[] = [];
    const watchdog = startLoopWatchdog({
      thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false,
      hrtimeAheadUsForTest: hrtimeAheadUs,
      // The stop lands well after the stall, so the profile is certain to hold the recovered work.
      // Left to the worker's first poll after the stall, it could land before the sampler took one
      // sample of that work, and the case below would then hold no work to leave out.
      inspectorFaultForTest: "profile_stop_late",
    });
    try {
      await settle(600);
      assert.ok(blockUntil(() => snapshotWritten(reportDir)), "the snapshot landed inside the stall");
      // Scheduled as the block ends, so it is due after the overdue heartbeat and runs right after
      // it: recovered work, which spins long enough for the late stop to land inside it. (A
      // timer that fell due before the heartbeat would run inside the busy period, and count as the
      // stall's: the watchdog's stall ends at the first heartbeat.)
      setTimeout(() => recoveredWork(1_000), 0);
      const stall = await nextStall(stalls, 1);
      const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
      const profile = report.profile!;
      assert.equal(profile.boundedToStall, true);
      const inSummary = profile.hottest.flatMap((s) => s.frames.map((f) => f.functionName));
      assert.ok(profile.hottest.length > 0, JSON.stringify(profile.hottest));
      assert.equal(inSummary.includes(recoveredWork.name), false, "recovered work is not the stall's stack");
      assert.equal((stall.topFrame ?? "").startsWith(`${recoveredWork.name} `), false);
      // When the raw profile caught the recovered work, the summary counted it as after the stall.
      const raw = JSON.parse(readFileSync(profile.path!, "utf8")) as CpuProfile;
      const recoveredNodes = new Set(raw.nodes.filter((n) => n.callFrame.functionName === recoveredWork.name).map((n) => n.id));
      const recoveredSamples = (raw.samples ?? []).filter((id) => recoveredNodes.has(id)).length;
      assert.ok(profile.samplesAfterStall >= recoveredSamples, `${profile.samplesAfterStall} after the stall, ${recoveredSamples} of recovered work`);
      assert.ok(recoveredSamples > 0, "the profile was still running when the recovered work ran");
    } finally {
      await watchdog.stop();
    }
  });
}

test("startup removes the temporary files of writes a killed daemon left behind", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-orphaned-temps-"), "loop-stalls");
  mkdirSync(reportDir, { recursive: true });
  const report = loopStallReportName(Date.UTC(2026, 10, 29, 13, 50, 0), 7);
  const orphans = [`${report}.tmp`, `${loopStallProfileName(report)}.tmp`];
  for (const name of orphans) writeFileSync(join(reportDir, name), "x".repeat(2_000_000));
  writeFileSync(join(reportDir, report), "{}");
  writeFileSync(join(reportDir, "notes.tmp"), "not a capture");
  const watchdog = startLoopWatchdog({ thresholdMs: 1_000, reportDir, log: () => {}, workerLogsToStdout: false });
  try {
    await settle(600);
    assert.deepEqual(readdirSync(reportDir).sort(), ["notes.tmp", report].sort(), "the orphans went; the capture and the foreign file stayed");
  } finally {
    await watchdog.stop();
  }
});

test("a report that retention has to remove fails the capture and points at no file", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-report-over-budget-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  // Smaller than one report with a snapshot in it (about 2 KB), so retention must remove the
  // current report once the snapshot is in it.
  const reportsMaxBytes = 1_024;
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l), workerLogsToStdout: false, reportsMaxBytes,
  });
  try {
    await settle(600);
    // The snapshot must land inside the stall to grow the report past the budget. On a loaded
    // machine the inspector can answer later than any fixed block, so block until it has: the
    // report is there from detection, and only the snapshot makes retention remove it.
    let reported = false;
    assert.ok(blockUntil(() => {
      const present = existsSync(reportDir) && readdirSync(reportDir).some((name) => name.endsWith(".json"));
      reported ||= present;
      return reported && !present;
    }), "retention removed the report inside the stall");
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "failed", "nothing durable holds the stack");
    assert.equal(stall.reportPath, null);
    assert.equal(stall.topFrame, null);
    assert.match(stall.error ?? "", /^report: retention removed it: this report alone is over the 1024-byte budget$/);
    assert.deepEqual(readdirSync(reportDir).filter((name) => !name.endsWith(".tmp")), [], "no report or profile of this capture is left");
    assert.ok(directoryBytes(reportDir) <= reportsMaxBytes);
    assert.match(lines.find((l) => l.startsWith("[watchdog] event_loop_blocked")) ?? "", / capture=failed report=none error="report: retention removed it/);
  } finally {
    await watchdog.stop();
  }
});

for (const [kind, logged] of [
  ["error", /^\[watchdog\] capture worker failed; stalls are still logged, without a stack: the watchdog worker failed \(test fault\)$/],
  ["exit", /^\[watchdog\] capture worker exited with code 3; stalls are still logged, without a stack$/],
] as const) {
  test(`a worker that ${kind === "error" ? "throws" : "exits"} while running hands detection to timer drift, and a later stall is still recorded`, async () => {
    const reportDir = join(tempDir(`mission-loop-watchdog-worker-${kind}-`), "loop-stalls");
    const stalls: LoopStallRecord[] = [];
    const lines: string[] = [];
    const watchdog = startLoopWatchdog({
      thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l),
      workerLogsToStdout: false, workerFaultForTest: { kind, afterMs: 300 },
    });
    try {
      assert.equal(watchdog.capturing, true, "the worker started");
      await settle(800);
      assert.equal(watchdog.capturing, false, "the failure was noticed");
      const failures = lines.filter((l) => l.startsWith("[watchdog] capture worker") && !l.startsWith("[watchdog] capture worker ready"));
      assert.equal(failures.length, 1, JSON.stringify(lines));
      assert.match(failures[0] ?? "", logged);
      blockTheMainThreadSynchronously(1_600);
      const stall = await nextStall(stalls, 1);
      assert.equal(stall.capture, "unavailable");
      assert.equal(stall.reportPath, null);
      assert.equal(stall.topFrame, null);
      assert.ok(stall.blockedMs >= 1_000, `blocked ${stall.blockedMs}ms`);
      assert.match(lines.find((l) => l.startsWith("[watchdog] event_loop_blocked")) ?? "", / capture=unavailable report=none$/);
      assert.deepEqual(readdirSync(reportDir), [], "no capture without the worker");
    } finally {
      await watchdog.stop();
    }
  });
}

test("a deletion that fails is skipped and reported as not removed, and a later pass removes the file", () => {
  const dir = tempDir("mission-loop-watchdog-delete-fault-");
  const names = [0, 1, 2].map((i) => loopStallReportName(Date.UTC(2026, 10, 29, 13, 50, i), 42));
  writeFileSync(join(dir, names[2]!), "x".repeat(100));
  // The two older captures cannot be unlinked: each is a non-empty directory, which `unlink`
  // refuses for any user, root included.
  for (const name of [names[0]!, names[1]!]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "held"), "x");
  }
  const retention = { keep: 1, maxBytes: 1_000_000 };
  assert.deepEqual(pruneLoopStallReports(dir, retention), [], "nothing left the directory, so nothing is reported removed");
  assert.deepEqual(readdirSync(dir).sort(), [...names].sort(), "the captures the pass wanted gone are still there");
  // Once they are removable, the next pass removes them.
  for (const name of [names[0]!, names[1]!]) {
    rmSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name), "x".repeat(100));
  }
  assert.deepEqual(pruneLoopStallReports(dir, retention), [names[1], names[0]], "the next pass removes them");
  assert.deepEqual(readdirSync(dir), [names[2]]);
});

test("a stall callback that throws is logged, and later stalls are still recorded and reported", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-callback-throws-"), "loop-stalls");
  const delivered: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, log: (l) => lines.push(l), workerLogsToStdout: false,
    onStall: (r) => {
      delivered.push(r);
      if (delivered.length === 1) throw new Error("the telemetry store is locked");
    },
  });
  try {
    await settle(600);
    blockTheMainThreadSynchronously(1_800);
    await nextStall(delivered, 1);
    assert.deepEqual(lines.filter((l) => l.startsWith("[watchdog] could not record the stall")),
      ["[watchdog] could not record the stall: the telemetry store is locked"]);
    assert.equal(watchdog.capturing, true, "the watchdog keeps running after the callback failed");
    blockTheMainThreadSynchronously(1_800);
    const second = await nextStall(delivered, 2);
    assert.equal(second.capture, "rate_limited");
    assert.equal(lines.filter((l) => l.startsWith("[watchdog] event_loop_blocked")).length, 2, "both stalls were logged");
    assert.equal(lines.filter((l) => l.startsWith("[watchdog] could not record the stall")).length, 1, "the second callback did not fail");
  } finally {
    await watchdog.stop();
  }
});

test("a snapshot that lands after the stall ended is marked stale, keeps no frames, and the top frame comes from the profile", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-stale-snapshot-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {},
    workerLogsToStdout: false, inspectorFaultForTest: "snapshot_slow",
  });
  try {
    await settle(600);
    // Detection at ~1s and the stall over at 1.5s; the snapshot pauses the thread only at ~4s,
    // inside whatever the recovered main thread runs then.
    blockTheMainThreadSynchronously(1_500);
    const blockEnded = Date.now();
    const stall = await nextStall(stalls, 1, 20_000);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    const snapshot = report.snapshot!;
    assert.ok(snapshot, "the late snapshot still landed and was recorded");
    assert.equal(snapshot.stale, true);
    assert.deepEqual(snapshot.frames, [], "no post-stall frame is kept");
    assert.ok(Date.parse(snapshot.at) >= blockEnded, `snapshot at ${snapshot.at}, after the block ended`);
    // The capture stands on the profile, recorded while the thread was blocked, and the top frame
    // is the profile's, not anything the snapshot saw after the stall.
    assert.equal(stall.capture, "captured");
    const profileTop = report.profile!.hottest[0]!.frames[0]!;
    assert.equal(stall.topFrame, `${profileTop.functionName || "<anonymous>"} (${profileTop.url}:${profileTop.line}:${profileTop.column})`);
    assert.ok(report.profile!.hottest[0]!.frames.some((f) => f.url.endsWith("loop-watchdog.test.ts")));
    assert.doesNotMatch(stall.topFrame ?? "", /^(nextStall|settle|poll) /, "not a frame from after the stall");
  } finally {
    await watchdog.stop();
  }
});

test("the snapshot reads the heartbeat while the main thread is paused, before it is resumed", async () => {
  const fake = fakeSession(() => "ok");
  let beat = 7n;
  const order: string[] = [];
  const post = fake.session.post.bind(fake.session);
  fake.session.post = (method, params, callback) => {
    order.push(method);
    // The main thread runs again once resumed: its heartbeat moves straight away.
    if (method === "Debugger.resume") beat += 1n;
    post(method, params, callback);
  };
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 1_000, pauseTimeoutMs: 1_000 });
  await sampler.open();
  const snapshot = sampler.snapshot(() => { order.push(`read beat ${beat}`); return beat; });
  await settleMicrotasks();
  fake.pause();
  const result = await snapshot;
  assert.equal(result.beatAtPause, 7n, "the beat as it stood while paused");
  assert.equal(beat, 8n, "it moved after the resume, too late to make the frames look stale");
  assert.deepEqual(order.slice(order.indexOf("Debugger.pause")), ["Debugger.pause", "read beat 7", "Debugger.resume"]);
});

test("a profile that only started after the stall ended is marked stale and is not the stall's stack", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-late-profile-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l),
    workerLogsToStdout: false, inspectorFaultForTest: "profile_start_slow",
  });
  try {
    await settle(600);
    // Detection at ~1s and the stall over at 1.5s; Profiler.start is sent only at ~4s, the way a
    // long native call delays it until the thread is free again.
    blockTheMainThreadSynchronously(1_500);
    const stall = await nextStall(stalls, 1, 20_000);
    const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
    assert.equal(report.profile?.stale, true);
    assert.equal(report.snapshot?.stale, true, "the snapshot after it landed after the stall too");
    assert.equal(stall.capture, "failed", "nothing sampled the stall itself");
    assert.equal(stall.topFrame, null, "no post-stall frame is attributed to the stall");
    assert.match(stall.error ?? "", /profile: it started after the stall ended, so its samples are not the stall's/);
    assert.match(lines.find((l) => l.startsWith("[watchdog] event_loop_blocked")) ?? "", / capture=failed /);
  } finally {
    await watchdog.stop();
  }
});

test("a worker that exits after the main thread saw the stall end, before reporting it, still has the stall recorded", async () => {
  const reportDir = join(tempDir("mission-loop-watchdog-exit-before-report-"), "loop-stalls");
  const stalls: LoopStallRecord[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false,
    // The snapshot answers only after 3s, so the worker is still finishing the capture when it
    // exits at 2.5s, after the 1.5s block has ended.
    inspectorFaultForTest: "snapshot_slow", workerFaultForTest: { kind: "exit", afterMs: 2_500 },
  });
  try {
    assert.equal(await watchdog.ready, true);
    blockTheMainThreadSynchronously(1_500);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "unavailable");
    assert.equal(stall.error, "the capture worker stopped before reporting this stall");
    assert.ok(stall.blockedMs >= 1_000 && stall.blockedMs <= 2_500, `blocked ${stall.blockedMs}ms`);
    await settle(500);
    assert.equal(stalls.length, 1, "recorded once");
  } finally {
    await watchdog.stop();
  }
});

test("a pause that belongs to another debugger is never resumed by the watchdog", async () => {
  const fake = fakeSession(() => "ok");
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 50 });
  await sampler.open();
  // A developer's debugger is stopped at a breakpoint; enabling the Debugger domain reports it.
  fake.pause({ reason: "other", hitBreakpoints: ["1:10:0:app.js"] });
  // And one with no request of ours outstanding, of the explicit kind.
  fake.pause();
  await settleMicrotasks();
  assert.equal(fake.posted.includes("Debugger.resume"), false, "theirs to resume");
  assert.equal(fake.state.disconnected, false);
});

test("a breakpoint pause during a waiting snapshot is neither taken nor resumed; the snapshot's own pause still lands", async () => {
  const fake = fakeSession(() => "ok");
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 1_000, pauseTimeoutMs: 1_000 });
  await sampler.open();
  const snapshot = sampler.snapshot(() => 0n);
  await settleMicrotasks();
  // Another debugger's breakpoint and exception pauses arrive while the snapshot waits.
  fake.pause({ reason: "other", hitBreakpoints: ["1:10:0:app.js"] });
  fake.pause({ reason: "exception" });
  await settleMicrotasks();
  assert.equal(fake.posted.includes("Debugger.resume"), false, "not taken as the snapshot's, not resumed");
  // Once they resume, the watchdog's own explicit pause lands and satisfies the snapshot.
  fake.pause();
  const result = await snapshot;
  assert.equal(result.releaseError, null);
  assert.equal(fake.posted.filter((m) => m === "Debugger.resume").length, 1, "only its own pause was resumed");
});

test("a pause request the inspector rejected is owed nothing: a later explicit pause is left alone", async () => {
  const fake = fakeSession((method) => (method === "Debugger.pause" ? "error" : "ok"));
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 50 });
  await sampler.open();
  await assert.rejects(sampler.snapshot(() => 0n), /Debugger\.pause refused/);
  // Nothing of ours can land now; an explicit pause after this is another client's.
  fake.pause();
  await settleMicrotasks();
  assert.equal(fake.posted.includes("Debugger.resume"), false);
});

test("an abandoned request is matched only by an explicit pause, never by an exception pause", async () => {
  const fake = fakeSession((method) => (method === "Debugger.pause" ? "never" : "ok"));
  const sampler = new MainThreadSampler(null, { session: fake.session, protocolTimeoutMs: 50, pauseTimeoutMs: 50 });
  await sampler.open();
  await assert.rejects(sampler.snapshot(() => 0n), /Debugger\.pause timed out/);
  fake.pause({ reason: "exception" });
  await settleMicrotasks();
  assert.equal(fake.posted.includes("Debugger.resume"), false, "an exception pause is not the abandoned request");
  fake.pause();
  await settleMicrotasks();
  assert.equal(fake.posted.at(-1), "Debugger.resume", "the late explicit pause is, and is resumed");
});

for (const [label, hrtimeAheadUs] of [["", 0], [", on a Mac that has slept since boot", SLEPT_MAC_HRTIME_AHEAD_US]] as const) {
  test(`while another debugger can attach, the snapshot is skipped and the profile carries the capture${label}`, async () => {
    const reportDir = join(tempDir("mission-loop-watchdog-debugger-attachable-"), "loop-stalls");
    const stalls: LoopStallRecord[] = [];
    const watchdog = startLoopWatchdog({
      thresholdMs: 1_000, reportDir, onStall: (r) => stalls.push(r), log: () => {}, workerLogsToStdout: false,
      debuggerAttachableForTest: true, hrtimeAheadUsForTest: hrtimeAheadUs,
    });
    try {
      assert.equal(await watchdog.ready, true);
      blockTheMainThreadSynchronously(CAPTURE_BLOCK_MS);
      const stall = await nextStall(stalls, 1);
      const report = JSON.parse(readFileSync(stall.reportPath!, "utf8")) as LoopStallReport;
      assert.equal(report.snapshot, null, "no pause was requested");
      assert.match(report.error ?? "", /^snapshot: skipped, because an inspector server is open/);
      assert.equal(stall.capture, "captured", "the profile carries it");
      assert.equal(report.profile!.boundedToStall, true);
      assert.ok(report.profile!.hottest.length > 0);
    } finally {
      await watchdog.stop();
    }
  });
}

test("the watchdog alone does not keep a process alive", () => {
  const watchdogModule = fileURLToPath(new URL("../src/server/loop-watchdog.ts", import.meta.url));
  const reportDir = join(tempDir("mission-loop-watchdog-unref-"), "loop-stalls");
  // Nothing else holds this process open: once the script ends, it must exit, with the worker
  // and its listeners still attached.
  const script = `const { startLoopWatchdog } = await import(${JSON.stringify(watchdogModule)});
startLoopWatchdog({ thresholdMs: 1000, reportDir: ${JSON.stringify(reportDir)}, log: () => {}, workerLogsToStdout: false });
console.log("started");`;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.signal, null, `the process had to be killed: ${result.stderr}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "started");
  assert.ok(Date.now() - started < 10_000, `it exited on its own, after ${Date.now() - started}ms`);
});

test("a stall result the worker posted before shutdown is still logged and recorded, exactly once", async (t) => {
  const reportDir = join(tempDir("mission-loop-watchdog-shutdown-drain-"), "loop-stalls");
  const startedAt = Date.now();
  const reportPath = join(reportDir, loopStallReportName(startedAt, process.pid));
  const result = {
    type: "stall", startedAt, blockedMs: 4_500, capture: "captured",
    reportPath, topFrame: null, error: null,
  } satisfies LoopStallMessage;
  const posted = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  // Exercise the real Worker message queue without waiting for inspector capture. The report
  // can be visible while the worker is still pruning files, before it posts the result.
  const worker = new workerThreads.Worker(`
    const { parentPort, workerData: { posted, result } } = require("node:worker_threads");
    parentPort.on("message", () => {
      parentPort.postMessage(result);
      Atomics.store(posted, 0, 1);
      Atomics.notify(posted, 0);
    });
    parentPort.postMessage({ type: "ready" });
  `, { eval: true, execArgv: [], workerData: { posted, result } });
  const workerConstructor = t.mock.method(workerThreads, "Worker", function () { return worker; });
  syncBuiltinESMExports();
  t.after(() => {
    workerConstructor.mock.restore();
    syncBuiltinESMExports();
  });
  const stalls: LoopStallRecord[] = [];
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 3_000, reportDir, onStall: (r) => stalls.push(r), log: (l) => lines.push(l), workerLogsToStdout: false,
  });
  const stallLines = () => lines.filter((l) => l.startsWith("[watchdog] event_loop_blocked"));
  try {
    assert.equal(await watchdog.ready, true);
    worker.postMessage("post stall");
    // Wait without yielding the main thread: an await could deliver the message before stop().
    Atomics.wait(posted, 0, 0, 2_800);
    assert.equal(Atomics.load(posted, 0), 1, "the worker posted the result before shutdown");
    assert.equal(stalls.length, 0, "the main thread has not handled the result yet");
    assert.deepEqual(stallLines(), []);
    await watchdog.stop();
    assert.equal(stalls.length, 1, "the posted result was delivered during shutdown");
    assert.equal(stalls[0]!.reportPath, reportPath);
    assert.equal(stallLines().length, 1, JSON.stringify(lines));
    await watchdog.stop();
    await settle(300);
    assert.equal(stalls.length, 1, "and only once, however often stop is called");
    assert.equal(stallLines().length, 1, JSON.stringify(lines));
  } finally {
    await watchdog.stop();
  }
});

test("without the worker, the heartbeat's own drift still records a stall, with no stack", async () => {
  const stalls: LoopStallRecord[] = [];
  // A report directory that cannot be created stops the worker before it starts.
  const blocker = join(tempDir("mission-loop-watchdog-fallback-"), "file");
  writeFileSync(blocker, "");
  const lines: string[] = [];
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir: join(blocker, "loop-stalls"), onStall: (r) => stalls.push(r),
    log: (l) => lines.push(l), workerLogsToStdout: false,
  });
  try {
    assert.equal(watchdog.capturing, false);
    assert.equal(await watchdog.ready, false, "a worker that never started is never ready");
    assert.match(lines[0] ?? "", /capture worker did not start/);
    await settle(400);
    blockTheMainThreadSynchronously(1_600);
    const stall = await nextStall(stalls, 1);
    assert.equal(stall.capture, "unavailable");
    assert.equal(stall.reportPath, null);
    assert.ok(stall.blockedMs >= 1_000, `blocked ${stall.blockedMs}ms`);
  } finally {
    await watchdog.stop();
  }
});
