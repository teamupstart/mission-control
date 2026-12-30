import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { processInspector } from "../src/server/process-inspection/index.ts";
import { spawnCheckProcess } from "../src/server/workflows/check-spawn.ts";
import { checkGroupAnswers } from "../src/server/workflows/check-group.ts";
import { onPath } from "../src/server/util/exec.ts";
import { configureHostSuspendClock } from "../src/server/host-suspend.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";

// The streaming adapter, against real short-lived processes. Only the missing priority
// field is simulated, leaving the actual supervisor identity and teardown reads intact.
//
// Every case here is about a claim the buffered `run()` helper cannot make: an exact count of
// dropped bytes, a tail rather than a head, stdout and stderr interleaved in arrival order, and
// a missing executable told apart from a command that ran and failed.

const dirs: string[] = [];
function workspace(): string {
  const dir = tempDir("mission-check-spawn-");
  dirs.push(dir);
  return dir;
}

/**
 * Every supervisor this file created, so the suite can PROVE it left nothing behind.
 *
 * The merge criterion is "no orphan process survives the suite - assert it, do not eyeball
 * it", and a check runtime that leaks a process group is the failure that costs a pooled
 * worktree. `ps` by hand would not have caught it.
 */
const supervisors: number[] = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  const leaked = supervisors.filter((pid) => checkGroupAnswers(pid));
  assert.deepEqual(leaked, [], "these check process groups outlived the suite");
});

const NODE = process.execPath;
/** The argv separator in `/proc/<pid>/cmdline`, built from its code point so that no
 *  invisible byte ends up sitting in this file. */
const NUL = String.fromCharCode(0);

async function run(
  command: readonly string[],
  over: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Awaited<ReturnType<typeof spawnCheckProcess>>> {
  const outcome = await spawnCheckProcess({
    attemptId: `attempt-${supervisors.length}-${command[0]}`,
    command,
    cwd: over.cwd ?? process.cwd(),
    env: over.env ?? { PATH: process.env.PATH ?? "" },
    timeoutMs: over.timeoutMs ?? 20_000,
    maxOutputBytes: over.maxOutputBytes,
  });
  if (outcome.supervisor) supervisors.push(outcome.supervisor.pid);
  return outcome;
}

test("a command that exits 0 reports its output", async () => {
  const { result, emptiness } = await run(["sh", "-c", "echo hello"]);
  assert.deepEqual(result, { kind: "exited", exitCode: 0, output: "hello\n", truncatedBytes: 0 });
  // Proven, not assumed: the group is confirmed gone before this returns.
  assert.equal(emptiness, "empty");
});

test("the owned supervisor removes Electron Node mode before running the user's command", async () => {
  const {result, emptiness} = await run(["/bin/sh", "-c", 'printf "%s" "${ELECTRON_RUN_AS_NODE-unset}"'], {
    env: {PATH: process.env.PATH ?? "", ELECTRON_RUN_AS_NODE: "1"},
  });
  assert.equal(result.kind, "exited");
  assert.equal(result.output, "unset");
  assert.equal(emptiness, "empty");
});

test("a non-zero exit is `exited`, not a failure of the runtime", async () => {
  const { result } = await run(["sh", "-c", "echo nope 1>&2; exit 7"]);
  assert.equal(result.kind, "exited");
  const { scheduling, ...exit } = result;
  assert.deepEqual(exit, { kind: "exited", exitCode: 7, output: "nope\n", truncatedBytes: 0 });
  if (process.platform === "darwin") assert.match(scheduling ?? "", /supervisor priority -?\d+, load averages/);
  else assert.equal(scheduling, undefined);
});

test("macOS checks still run and report unavailable priority when ps cannot read pri", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const inspector = processInspector();
  const read = inspector.readStartAndCommandSync.bind(inspector);
  let priorityReadFailed = false;
  t.mock.method(inspector, "readStartAndCommandSync", (...args: Parameters<typeof read>) => {
    if (args[1]?.includePriority) {
      priorityReadFailed = true;
      return null;
    }
    return read(...args);
  });

  const { result, emptiness } = await run(["sh", "-c", "echo launched; exit 7"]);
  assert.ok(priorityReadFailed);
  assert.equal(result.kind, "exited");
  assert.equal(result.exitCode, 7);
  assert.equal(result.output, "launched\n");
  assert.match(result.scheduling ?? "", /macOS (utility|direct) launch, supervisor priority unavailable, load averages/);
  assert.equal(emptiness, "empty");
});

test("stdout and stderr share one ring, in arrival order", async () => {
  // The sleeps are what make this an assertion rather than a coin toss: without them both
  // pipes can hold data at the moment the parent is scheduled, and which one is drained first
  // says nothing about which was written first.
  const { result } = await run([
    "sh",
    "-c",
    "echo one; sleep 0.05; echo two 1>&2; sleep 0.05; echo three",
  ]);
  assert.equal(result.kind, "exited");
  assert.equal(result.kind === "exited" && result.output, "one\ntwo\nthree\n");
});

test("the tail is kept and truncatedBytes is EXACT against a known byte count", async () => {
  const total = 5_000;
  const keep = 1_000;
  const { result } = await run(
    [NODE, "-e", `process.stdout.write("x".repeat(${total - 1}) + "Z")`],
    { maxOutputBytes: keep },
  );
  assert.equal(result.kind, "exited");
  if (result.kind !== "exited") return;
  assert.equal(Buffer.byteLength(result.output), keep);
  assert.equal(result.truncatedBytes, total - keep);
  assert.equal(
    Buffer.byteLength(result.output) + result.truncatedBytes,
    total,
    "kept plus dropped must equal every byte the command wrote",
  );
  // Tail-biased, so the LAST byte is the one that survived. A head-biased clip of a build log
  // is four kilobytes of dependency resolution.
  assert.equal(result.output.endsWith("Z"), true);
});

test("a multi-byte character straddling the cut costs its bytes, and is not mangled", async () => {
  // 1,000 x U+00E9 is 2,000 bytes. Retaining 1,001 lands the cut inside a character, so the
  // ring advances past the continuation byte - and counts it as dropped, which it is.
  const { result } = await run([NODE, "-e", `process.stdout.write("\\u00e9".repeat(1000))`], {
    maxOutputBytes: 1_001,
  });
  assert.equal(result.kind, "exited");
  if (result.kind !== "exited") return;
  assert.equal(result.output, "é".repeat(500));
  assert.equal(result.truncatedBytes, 1_000);
  assert.equal(Buffer.byteLength(result.output) + result.truncatedBytes, 2_000);
  assert.equal(result.output.includes("�"), false, "no replacement character at the cut");
});

test("truncation accounting stays exact when the output is not valid UTF-8", async () => {
  // A build emits invalid UTF-8 more often than it sounds: a binary fixture echoed to stdout, a
  // terminal escape sequence, a log line cut mid-character by another writer.

  // 1. A standalone invalid byte landing exactly at the retained front. It is dropped from the
  //    output - it could never decode to anything but a replacement character - and counted as
  //    dropped, so retained + truncated still equals every byte written.
  const wrote = 50 + 1 + 9;
  const { result: cut } = await run(
    [
      NODE,
      "-e",
      'process.stdout.write(Buffer.concat([Buffer.from("z".repeat(50)), Buffer.from([0x80]), Buffer.from("y".repeat(9))]))',
    ],
    { maxOutputBytes: 10 },
  );
  assert.equal(cut.kind, "exited");
  if (cut.kind !== "exited") return;
  assert.equal(cut.output, "y".repeat(9), "the ambiguous byte is not shown");
  assert.equal(Buffer.byteLength(cut.output) + cut.truncatedBytes, wrote, "and it is counted as dropped");
  assert.equal(cut.output.includes("�"), false);

  // 2. No truncation at all, one stray byte inside. NOTHING was dropped, and the count says so -
  //    but the DECODED string is longer than what was written, because U+FFFD is three bytes
  //    where one was. This is the case where `byteLength(output) + truncatedBytes` overshoots,
  //    and it is a property of decoding rather than of the accounting.
  const { result: whole } = await run([
    NODE,
    "-e",
    'process.stdout.write(Buffer.concat([Buffer.from("a".repeat(10)), Buffer.from([0x80])]))',
  ]);
  assert.equal(whole.kind, "exited");
  if (whole.kind !== "exited") return;
  assert.equal(whole.truncatedBytes, 0, "nothing was dropped, so nothing may be reported as dropped");
  assert.equal(whole.output, `${"a".repeat(10)}�`);
  assert.equal(Buffer.byteLength(whole.output), 13, "11 bytes written decode to 13 - the stated caveat");
});

test("a missing executable is `unavailable`, and nothing else here is", async () => {
  const { result } = await run(["mission-control-no-such-binary"]);
  assert.equal(result.kind, "unavailable");
  assert.match(result.kind === "unavailable" ? result.note : "", /was not found/);
});

test("a relative ./script in the working directory is found - the onPath trap", async () => {
  const dir = workspace();
  writeFileSync(join(dir, "check"), "#!/bin/sh\necho ran-relative\n");
  chmodSync(join(dir, "check"), 0o755);

  // The trap itself, asserted rather than described: `onPath` answers this question against
  // the DAEMON's cwd, so it calls a script that plainly exists "missing". Anything that
  // prechecked a check command with it would refuse to run `./scripts/check` and
  // `node_modules/.bin/tsc` in every repository on the machine.
  assert.equal(onPath("./check"), false, "onPath resolves relative names against the wrong directory");

  const { result } = await run(["./check"], { cwd: dir });
  assert.deepEqual(result, {
    kind: "exited",
    exitCode: 0,
    output: "ran-relative\n",
    truncatedBytes: 0,
  });
});

test("owner cancellation after the launch gate closes the running process group", async () => {
  const controller = new AbortController();
  const outcome = await spawnCheckProcess({
    attemptId: "cancel-live-provider", command: [NODE, "-e", 'console.log("started"); setInterval(() => {}, 1000)'],
    env: {}, cwd: workspace(), timeoutMs: 10_000, signal: controller.signal, interruptionReason: "Review cancelled",
    capture: { push: () => controller.abort() },
  });
  assert.ok(outcome.supervisor);
  supervisors.push(outcome.supervisor.pid);
  assert.deepEqual(outcome.result, { kind: "infrastructure", reason: "Review cancelled" });
  assert.equal(outcome.emptiness, "empty");
});

test("a timeout is infrastructure, never a non-zero exit", async () => {
  const { result, emptiness } = await run(["sh", "-c", "sleep 30"], { timeoutMs: 400 });
  assert.equal(result.kind, "infrastructure");
  const reason = result.kind === "infrastructure" ? result.reason : "";
  const [message, scheduling] = reason.split(". macOS ");
  if (process.platform === "darwin") assert.match(scheduling ?? "", /^(utility|direct) launch, supervisor priority .*load averages/);
  else assert.equal(scheduling, undefined);
  assert.ok(
    message ===
      "the check command did not finish within 400ms and its process group was terminated" ||
      message === "the check supervisor did not start within the command's 400ms timeout",
    `unexpected timeout reason: ${reason}`,
  );
  // And the tree is provably safe to hand back afterwards.
  assert.equal(emptiness, "empty");
});

/**
 * Script a host that slept for `sleptMs` while the check ran, with a timer clock that kept
 * counting through the sleep (the behavior #1734's wake-aligned timeouts suggest), for the
 * check's deadlines to read.
 */
function scriptSleep(sleptMs: number): () => void {
  // On `performance.now()`, not `Date.now()`: a deadline of a millisecond or two can come due
  // before the millisecond wall clock has moved at all, and a clock that reads zero elapsed
  // reports zero sleep, which would let the timer fire on the wall clock after all.
  // `setAwakeTimeout` reads the suspension and then the wall clock in two calls. While the sleep
  // runs it must report the whole interval as asleep, so a stall between those reads (a loaded
  // CI runner) cannot appear as awake time and trip a 1 ms deadline. The slack covers that gap;
  // once the sleep is spent the total is capped and the awake budget runs as before.
  const readSlackMs = 50;
  return configureHostSuspendClock({
    mark: () => ({ at: performance.now(), suspendedMs: 0 }),
    suspendedMsSince: (since) => Math.min(sleptMs, performance.now() - since.at + readSlackMs),
  });
}

test("a check the host slept through can still finish after its wall-clock deadline", async (t) => {
  // A 600 ms deadline, 1.5 s of it asleep: the command needs 1.2 s, which a wall-clock timer
  // would have killed at 600 ms and which fits easily in the awake time it was owed.
  t.after(scriptSleep(1_500));
  const started = Date.now();
  const { result, emptiness } = await run(["sh", "-c", "sleep 1.2; echo finished"], { timeoutMs: 600 });
  assert.ok(Date.now() - started >= 1_200, "the command ran its full length");
  assert.deepEqual(result, { kind: "exited", exitCode: 0, output: "finished\n", truncatedBytes: 0 });
  assert.equal(emptiness, "empty");
});

test("a check supervisor that becomes ready after a sleep is not abandoned at the wall-clock ready deadline", async (t) => {
  // A 1 ms ready deadline no supervisor can meet on the wall clock, with 2 s of it asleep: the
  // readiness that follows must be accepted, and the command must run to its end.
  t.after(scriptSleep(2_000));
  const outcome = await spawnCheckProcess({
    attemptId: `attempt-${supervisors.length}-ready-after-sleep`,
    command: ["sh", "-c", "echo ready-after-sleep"],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 20_000,
    readyMs: 1,
  });
  if (outcome.supervisor) supervisors.push(outcome.supervisor.pid);
  assert.deepEqual(outcome.result, { kind: "exited", exitCode: 0, output: "ready-after-sleep\n", truncatedBytes: 0 });
  assert.equal(outcome.emptiness, "empty");
});

test("a check the host slept through still times out once its awake time is spent", async (t) => {
  t.after(scriptSleep(1_500));
  const started = Date.now();
  const { result, emptiness } = await run(["sh", "-c", "sleep 30"], { timeoutMs: 600 });
  const elapsed = Date.now() - started;
  assert.equal(result.kind, "infrastructure");
  assert.match(result.kind === "infrastructure" ? result.reason : "", /did not finish within 600ms/);
  // Not at the 600 ms wall-clock deadline, but after the 600 ms of awake time the sleep left it.
  assert.ok(elapsed >= 600 + 1_500 - 50, `timed out after ${elapsed} ms, before its awake budget`);
  assert.equal(emptiness, "empty");
});

test("a command killed by a signal is infrastructure, never a fail", async () => {
  const { result } = await run([NODE, "-e", "process.kill(process.pid, 'SIGKILL')"]);
  assert.equal(result.kind, "infrastructure");
  assert.match(result.reason, /killed by SIGKILL/);
  if (process.platform === "darwin") {
    assert.match(result.reason, /macOS (utility|direct) launch, supervisor priority -?\d+, load averages/);
  }
});

test("shell: false - metacharacters are literal arguments, not syntax", async () => {
  const args = ["a;b", "$(id -u)", "x && y", "`whoami`", "*", "|", ">out.txt"];
  const { result } = await run([
    NODE,
    "-e",
    "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
    ...args,
  ]);
  assert.equal(result.kind, "exited");
  // If any shell were involved, `$(id -u)` would be a number and `*` would be a file listing.
  assert.deepEqual(JSON.parse(result.kind === "exited" ? result.output : "[]"), args);
});

test("the command inherits the handed environment and nothing of the daemon's", async () => {
  process.env.MISSION_CHECK_SPAWN_SENTINEL = "the daemon's own environment";
  try {
    const { result } = await run(
      [NODE, "-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"],
      { env: { PATH: process.env.PATH ?? "", KEPT: "1" } },
    );
    assert.equal(result.kind, "exited");
    const seen = JSON.parse(result.kind === "exited" ? result.output : "[]") as string[];
    // `__CF_USER_TEXT_ENCODING` is added by CoreFoundation to every process macOS starts, so
    // "exactly the handed set" is not a claim any spawn on this platform can make. Filtering
    // it names the platform quirk rather than weakening the assertion to a subset check.
    assert.deepEqual(seen.filter((name) => !name.startsWith("__CF")), ["KEPT", "PATH"]);
    assert.equal(
      seen.includes("MISSION_CHECK_SPAWN_SENTINEL"),
      false,
      "the child gets what it was handed, not what the daemon happens to be carrying",
    );
  } finally {
    delete process.env.MISSION_CHECK_SPAWN_SENTINEL;
  }
});

test("stdin is closed, so a command that reads it fails rather than hanging", async () => {
  const { result } = await run([
    NODE,
    "-e",
    "const b=require('node:fs').readFileSync(0,'utf8'); process.stdout.write('read:'+JSON.stringify(b))",
  ]);
  // The point is that it ANSWERS - quickly - instead of blocking until the timeout.
  assert.equal(result.kind, "exited");
  assert.equal(result.kind === "exited" && result.output, 'read:""');
});

/**
 * Every process whose command line carries this attempt id.
 *
 * The attempt id is in the supervisor's argv so that ITS identity is unique, and that makes it
 * the one reliable way a test can ask "is a supervisor of mine still out there" without being
 * handed a pid.
 *
 * Reads `/proc` directly on Linux rather than shelling out, because a slim container image has
 * no `ps` - the production code has the same split for the same reason, and a test helper that
 * needed a binary the code under test does not would fail on images where the subject works
 * perfectly. `-ww` on the macOS side because it otherwise clips the line, and the id sits after
 * the shim's own source in the argv.
 */
function processesCarrying(attemptId: string): string[] {
  if (process.platform === "linux") {
    const found: string[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replaceAll(NUL, " ");
        if (cmdline.includes(attemptId)) found.push(`${entry} ${cmdline}`);
      } catch {
        // the process exited between the listing and the read
      }
    }
    return found;
  }
  const out = execFileSync("ps", ["-ww", "-eo", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return out.split("\n").filter((line) => line.includes(attemptId));
}

test("a timeout before the supervisor is ready leaves no held shim behind", async () => {
  const dir = tempDir("mission-check-spawn-");
  dirs.push(dir);
  const marker = join(dir, "branch-ran");
  const attemptId = `attempt-early-timeout-${process.pid}`;

  // 1ms: the run timer fires long before `node` can start and report readiness, so the gate is
  // still HELD when the command's own timeout expires. That path has no process group to tear
  // down - nothing was released - so it has to abort the shim directly. Getting this wrong
  // returns a tidy-looking `empty` while leaving a detached supervisor waiting on its gate
  // forever, registered with nothing and owned by nobody.
  const outcome = await spawnCheckProcess({
    attemptId,
    command: ["sh", "-c", 'touch "$1"', "sh", marker],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 1,
  });

  assert.equal(outcome.result.kind, "infrastructure");
  assert.equal(outcome.result.supervisorTimedOut, true);
  if (process.platform === "darwin") {
    assert.match(outcome.result.reason, /macOS (utility|direct) launch, supervisor priority unavailable, load averages/);
  }
  assert.equal(outcome.supervisor, null, "the gate never opened, so there is no owner to report");
  assert.equal(existsSync(marker), false, "and no branch code may run");
  assert.deepEqual(
    processesCarrying(attemptId),
    [],
    "a supervisor was left holding its gate after the call returned",
  );
});

test("an unusable working directory is infrastructure, not a missing executable", async () => {
  // The distinction the shim buys: a bad cwd fails the SUPERVISOR's spawn, while a missing
  // command fails the shim's. Spawned directly, both arrive as ENOENT and a missing directory
  // would be reported to the operator as a command they never mistyped.
  const { result, supervisor } = await run(["sh", "-c", "echo hi"], {
    cwd: join(testTempRoot(), "mission-check-spawn-does-not-exist"),
  });
  assert.equal(result.kind, "infrastructure");
  assert.doesNotMatch(result.reason, /supervisor priority|load averages/);
  assert.equal(supervisor, null, "nothing ran, so there is no owner to record");
});

test('a killed owner cannot orphan the shim or its running command', async (t) => {
  const {spawn} = await import('node:child_process');
  const {writeFileSync, existsSync, readFileSync, rmSync} = await import('node:fs');
  const {join} = await import('node:path');
  const dir = tempDir('check-owner-loss-');
  const pidPath = join(dir, 'shim.pid');
  const childPath = join(dir, 'command.pid');
  const module = new URL('../src/server/workflows/check-spawn.ts', import.meta.url).href;
  const script = join(dir, 'owner.mjs');
  writeFileSync(script, `import {spawnCheckProcess} from ${JSON.stringify(module)};
    import {writeFileSync} from 'node:fs';
    await spawnCheckProcess({attemptId:'owner-loss',command:[process.execPath,'-e',
      ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(childPath)}, String(process.pid)); setInterval(()=>{},1000)`)}],
      cwd:${JSON.stringify(dir)},env:process.env,timeoutMs:60000,
      onSupervisorReady:({pid})=>writeFileSync(${JSON.stringify(pidPath)},String(pid))});`);
  const owner = spawn(process.execPath, ['--import', 'tsx', script], {stdio: 'ignore'});
  let pid = 0;
  t.after(() => {
    owner.kill('SIGKILL');
    if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    rmSync(dir, {recursive:true, force:true});
  });
  const wait = async (condition: () => boolean) => {
    const end = Date.now() + 10000;
    while (!condition()) { assert.ok(Date.now() < end, 'owned process did not settle'); await new Promise(r=>setTimeout(r,25)); }
  };
  await wait(() => existsSync(pidPath) && existsSync(childPath));
  pid = Number(readFileSync(pidPath, 'utf8'));
  const commandPid = Number(readFileSync(childPath, 'utf8'));
  owner.kill('SIGKILL');
  const {execFileSync} = await import('node:child_process');
  const alive = (p: number) => {
    try { return !execFileSync('/bin/ps', ['-o','stat=','-p',String(p)], {encoding:'utf8'}).trim().startsWith('Z'); }
    catch { return false; }
  };
  await wait(() => !alive(pid) && !alive(commandPid));
});

test('shutdown interrupts live checks with a reason and refuses checks arriving during the drain', async () => {
  const {killLiveCheckGroups} = await import('../src/server/workflows/check-group.ts');
  const shutdown = new AbortController();
  {
    const active = spawnCheckProcess({attemptId:'shutdown',command:[NODE,'-e','setInterval(()=>{},1000)'],
      cwd:process.cwd(),env:process.env,timeoutMs:60000,
      onSupervisorReady:()=> { setImmediate(() => {shutdown.abort(); killLiveCheckGroups();}); }});
    const result = await active;
    assert.equal(result.emptiness, 'empty');
    assert.deepEqual(result.result, {kind:'infrastructure',reason:'check interrupted because Mission Control is shutting down'});
    const late = await spawnCheckProcess({attemptId:'late', command:[NODE, '-e', 'throw new Error("must never run")'],
      cwd:process.cwd(), env:process.env, timeoutMs:10000, signal:shutdown.signal});
    assert.equal(late.supervisor, null);
    assert.deepEqual(late.result, result.result);
  }
});
