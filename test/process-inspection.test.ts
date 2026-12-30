import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { processInspectorFor } from "../src/server/process-inspection/index.ts";
import {
  createPosixProcessInspector,
  defaultCommandRunner,
  posixProcessInspector,
  type CommandRunner,
} from "../src/server/process-inspection/posix.ts";
import { stubRun, type RunResult } from "../src/server/util/exec.ts";
import { listProcessesSnapshot } from "../src/server/discovery/processes.ts";
import { readProcCwdsSnapshot } from "../src/server/discovery/proc-cwd.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";

interface Call {
  sync: boolean;
  bin: string;
  args: string[];
  opts: { timeoutMs: number; maxBuffer?: number };
}

/** A runner that records every command and answers from a script keyed by argv. */
function recordingRunner(answers: Record<string, RunResult | string | null> = {}) {
  const calls: Call[] = [];
  const key = (bin: string, args: string[]) => [bin, ...args].join(" ");
  const runner: CommandRunner = {
    async run(bin, args, opts) {
      calls.push({ sync: false, bin, args, opts });
      const answer = answers[key(bin, args)];
      return typeof answer === "object" && answer !== null ? answer : stubRun({ stdout: "", stderr: "", code: 0 });
    },
    runSync(bin, args, opts) {
      calls.push({ sync: true, bin, args, opts });
      const answer = answers[key(bin, args)];
      return typeof answer === "string" ? answer : null;
    },
  };
  return { runner, calls };
}

test("the POSIX inspector issues exactly the commands its call sites issued before", async () => {
  const { runner, calls } = recordingRunner();
  const inspector = createPosixProcessInspector(runner);
  await inspector.listProcesses();
  await inspector.readCwds([11, 12]);
  await inspector.readOpenFiles([21, 22]);
  inspector.readStartAndCommandSync(31);
  inspector.readStartTimeSync(41);

  assert.deepEqual(calls, [
    // discovery/processes.ts: two system-wide passes, joined on pid.
    { sync: false, bin: "ps", args: ["-Ao", "uid=,pid=,ppid=,state=,tty=,lstart="], opts: { timeoutMs: 30_000, env: undefined } },
    { sync: false, bin: "ps", args: ["-ww", "-A", "-o", "pid=,command="], opts: { timeoutMs: 30_000 } },
    // discovery/proc-cwd.ts
    { sync: false, bin: "lsof", args: ["-a", "-d", "cwd", "-p", "11,12", "-Fpn"], opts: { timeoutMs: 30_000 } },
    // discovery/codex-rollouts.ts
    { sync: false, bin: "lsof", args: ["-a", "-p", "21,22", "-Fn"], opts: { timeoutMs: 3000, maxBuffer: 2 * 1024 * 1024 } },
    // workflows/check-identity.ts
    { sync: true, bin: "ps", args: ["-ww", "-o", "lstart=,command=", "-p", "31"], opts: { timeoutMs: 5_000, maxBuffer: 1024 * 1024 } },
    // pi/generation-lease.ts
    { sync: true, bin: "ps", args: ["-o", "lstart=", "-p", "41"], opts: { timeoutMs: 1000, maxBuffer: 4096 } },
  ]);
});

test("the process listing joins both ps passes on pid and reports the first incomplete read", async () => {
  const failed = { ...stubRun({ stdout: "", stderr: "", code: null }), outcomeUnknown: true, childPid: 902 };
  const { runner } = recordingRunner({
    "ps -Ao uid=,pid=,ppid=,state=,tty=,lstart=": {
      ...stubRun({
        stdout: "  501   100     1 Ss   ttys001  Fri Jul  3 15:15:37 2026\n  501   200   100 Z    ??       Fri Jul 31 09:00:00 2026\n",
        stderr: "",
        code: 0,
      }),
      childPid: 901,
    },
    "ps -ww -A -o pid=,command=": { ...failed, stdout: "  100 /bin/zsh -l\n" },
  });
  const table = await createPosixProcessInspector(runner).listProcesses();
  assert.deepEqual(table.rows, [
    { uid: 501, pid: 100, ppid: 1, state: "Ss", tty: "ttys001", start: "Fri Jul  3 15:15:37 2026", command: "/bin/zsh -l" },
    { uid: 501, pid: 200, ppid: 100, state: "Z", tty: "??", start: "Fri Jul 31 09:00:00 2026", command: "" },
  ]);
  assert.equal(table.failure?.childPid, 902);
  assert.deepEqual(table.collectorPids, [901, 902]);
});

test("lsof field records pair each path with the pid before it", async () => {
  const { runner } = recordingRunner({
    "lsof -a -d cwd -p 7,8 -Fpn": stubRun({ stdout: "p7\nfcwd\nn/work/a\np8\nfcwd\nn/work/b\n", stderr: "", code: 0 }),
    "lsof -a -p 7 -Fn": stubRun({ stdout: "p7\nn/dev/null\nn/tmp/x.jsonl\n", stderr: "", code: 0 }),
  });
  const inspector = createPosixProcessInspector(runner);
  assert.deepEqual((await inspector.readCwds([7, 8])).cwds, new Map([[7, "/work/a"], [8, "/work/b"]]));
  assert.deepEqual((await inspector.readOpenFiles([7])).files, new Map([[7, ["/dev/null", "/tmp/x.jsonl"]]]));
});

test("a utcStart listing prints the identity pass in UTC and the C locale, as the listing did before", async () => {
  const { runner, calls } = recordingRunner();
  await createPosixProcessInspector(runner).listProcesses({ utcStart: true });
  const [identityCall, commandCall] = calls;
  assert.ok(identityCall && commandCall);
  const identity = identityCall.opts as { env?: NodeJS.ProcessEnv };
  assert.equal(identity.env?.TZ, "UTC0");
  assert.equal(identity.env?.LC_ALL, "C");
  assert.equal(identity.env?.PATH, process.env.PATH, "the rest of the daemon's environment is kept");
  assert.equal((commandCall.opts as { env?: unknown }).env, undefined, "the command pass is unchanged");
});

test("a start-and-command read splits the five lstart tokens from a flattened command", () => {
  const { runner } = recordingRunner({
    "ps -ww -o lstart=,command= -p 5": "Fri Jul  3 15:15:37 2026     node  -e\tshim\n",
    "ps -ww -o pri=,lstart=,command= -p 5": " 20 Fri Jul  3 15:15:37 2026     node  -e\tshim\n",
    "ps -ww -o pri=,lstart=,command= -p 6": "Fri Jul  3 15:15:37 2026     node  -e\tshim\n",
    "ps -ww -o lstart=,command= -p 6": "Fri Jul  3 15:15:37 2026\n",
  });
  const inspector = createPosixProcessInspector(runner);
  assert.deepEqual(inspector.readStartAndCommandSync(5), { start: "Fri Jul 3 15:15:37 2026", command: "node -e shim" });
  assert.deepEqual(inspector.readStartAndCommandSync(5, { includePriority: true }), {
    priority: 20, start: "Fri Jul 3 15:15:37 2026", command: "node -e shim",
  });
  assert.equal(inspector.readStartAndCommandSync(6, { includePriority: true }), null);
  assert.equal(inspector.readStartAndCommandSync(6), null, "a row with no command is not half an identity");
  assert.equal(inspector.readStartAndCommandSync(7), null, "an unreadable pid has no identity");
});

test("no platform registers an inspector, so every platform, win32 included, gets the POSIX one", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    assert.equal(processInspectorFor(platform), posixProcessInspector, platform);
  }
});

test("the default runner reads through the catalog's ps, and answers null when it cannot", () => {
  const live = defaultCommandRunner.runSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { timeoutMs: 5000, maxBuffer: 4096 });
  assert.match(live ?? "", /\d{4}\s*$/, "a live pid prints its start time");

  const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 5000 });
  assert.equal(dead.status, 0);
  assert.equal(
    defaultCommandRunner.runSync("ps", ["-o", "lstart=", "-p", String(dead.pid)], { timeoutMs: 5000, maxBuffer: 4096 }),
    null,
    "ps exits non-zero for a pid that is gone",
  );

  const previous = process.env.MISSION_PS_BIN;
  process.env.MISSION_PS_BIN = join(testTempRoot(), "mission-no-such-ps", "ps");
  try {
    assert.equal(
      defaultCommandRunner.runSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { timeoutMs: 5000, maxBuffer: 4096 }),
      null,
      "a configured ps that does not exist is unreadable, not an error",
    );
  } finally {
    if (previous === undefined) delete process.env.MISSION_PS_BIN; else process.env.MISSION_PS_BIN = previous;
  }
});

/** Points the catalog's ps at a script that prints the locale it was started with. */
function withLocaleEchoingPs(t: test.TestContext): void {
  const root = tempDir("mission-locale-ps-");
  const ps = join(root, "ps");
  writeFileSync(ps, "#!/bin/sh\nprintf '%s' \"$LC_ALL\"\n");
  chmodSync(ps, 0o755);
  const previous = { bin: process.env.MISSION_PS_BIN, locale: process.env.LC_ALL };
  process.env.MISSION_PS_BIN = ps;
  process.env.LC_ALL = "de_DE.UTF-8";
  t.after(() => {
    if (previous.bin === undefined) delete process.env.MISSION_PS_BIN; else process.env.MISSION_PS_BIN = previous.bin;
    if (previous.locale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = previous.locale;
    rmSync(root, { recursive: true, force: true });
  });
}

test("the default runner keeps the daemon's own locale, as the call sites did before the seam", async (t) => {
  withLocaleEchoingPs(t);
  assert.equal(defaultCommandRunner.runSync("ps", [], { timeoutMs: 5000, maxBuffer: 4096 }), "de_DE.UTF-8");
  const result = await defaultCommandRunner.run("ps", [], { timeoutMs: 5000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "de_DE.UTF-8");
});

// An observation read's one retry runs with double the timeout. The multiplication lives here,
// so a fake dependency receiving `timeoutScale: 2` proves nothing about the `ps` and `lsof` runs.
test("a timeout scale multiplies the ps and cwd lsof timeouts, and no scale keeps the defaults", async () => {
  const { runner, calls } = recordingRunner();
  const inspector = createPosixProcessInspector(runner);
  await inspector.listProcesses();
  await inspector.readCwds([11]);
  await inspector.listProcesses({ timeoutScale: 2 });
  await inspector.readCwds([11], { timeoutScale: 2 });
  assert.deepEqual(
    calls.map((call) => [call.bin, call.opts.timeoutMs]),
    [["ps", 30_000], ["ps", 30_000], ["lsof", 30_000], ["ps", 60_000], ["ps", 60_000], ["lsof", 60_000]],
  );
});

test("the discovery snapshots forward the timeout scale to the platform inspector", async (t) => {
  const listed: unknown[] = [];
  const cwdRead: unknown[] = [];
  t.mock.method(posixProcessInspector, "listProcesses", async (options?: unknown) => {
    listed.push(options);
    return { rows: [], failure: null, collectorPids: [] };
  });
  t.mock.method(posixProcessInspector, "readCwds", async (_pids: readonly number[], options?: unknown) => {
    cwdRead.push(options);
    return { cwds: new Map(), result: stubRun({ stdout: "", stderr: "", code: 0 }) };
  });
  await listProcessesSnapshot(undefined, { timeoutScale: 2 });
  await readProcCwdsSnapshot([11], { timeoutScale: 2 });
  assert.deepEqual(listed, [{ timeoutScale: 2 }]);
  assert.deepEqual(cwdRead, [{ timeoutScale: 2 }]);
});

test("a cwd listing killed at its timeout names the timeout, never `exit 1`", async (t) => {
  t.mock.method(posixProcessInspector, "readCwds", async () => ({
    cwds: new Map(),
    result: {
      ...stubRun({ stdout: "", stderr: "", code: 1 }),
      outcomeUnknown: true,
      timedOut: true,
      signal: "SIGTERM",
      timeoutMs: 60_000,
    },
  }));
  const snapshot = await readProcCwdsSnapshot([11]);
  assert.equal(snapshot.unknownReason, "cwd listing failed: the cwd listing timed out after 60 s");
});

test("the discovery snapshots mark an overflowed listing so a caller does not retry it", async (t) => {
  const overflow = { ...stubRun({ stdout: "", stderr: "stdout maxBuffer length exceeded", code: 1 }), overflowed: true };
  t.mock.method(posixProcessInspector, "listProcesses", async () => ({ rows: [], failure: overflow, collectorPids: [] }));
  t.mock.method(posixProcessInspector, "readCwds", async () => ({ cwds: new Map(), result: overflow }));
  assert.equal((await listProcessesSnapshot()).overflowed, true);
  assert.equal((await readProcCwdsSnapshot([11])).overflowed, true);
});
