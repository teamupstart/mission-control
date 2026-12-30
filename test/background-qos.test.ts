import assert from "node:assert/strict";
import { ChildProcess, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  applyBackgroundQos,
  BACKGROUND_QOS_DISABLE_ENV,
  isBackgroundQosAvailable,
  isBackgroundQosDisabled,
  MACOS_TASKPOLICY_PATH,
  resetBackgroundQosProbeCache,
} from "../src/server/platform/background-qos.ts";
import { processLifetime } from "../src/server/platform/process-lifetime.ts";
import { spawnSdkChild } from "../src/server/sdk/spawn-child.ts";
import { spawnCheckProcess } from "../src/server/workflows/check-spawn.ts";
import { checkGroupAnswers } from "../src/server/workflows/check-group.ts";
import { tempDir } from "./temp-root.mjs";
import { withProcessEnv } from "./helpers/process-env.ts";

const MODULE_PATH = "src/server/platform/background-qos.ts";

// macOS `PRIO_DARWIN_PROCESS` = 4 (`getpriority(PRIO_DARWIN_PROCESS, 0)` returns 1 when in
// `PRIO_DARWIN_BG` and 0 otherwise).
const PYTHON_DARWIN_BG_SCRIPT =
  "import ctypes, os, sys; libc = ctypes.CDLL(None); print(f'{os.getpid()}:{libc.getpriority(4, 0)}'); sys.exit(int(sys.argv[1]))";

function collectOutput(child: ReturnType<typeof spawnSdkChild>): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = (spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();
  return state !== "" && !state.startsWith("Z");
}

test("background-qos stays a pure leaf importing only Node builtins", () => {
  const source = readFileSync(MODULE_PATH, "utf8");
  const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) assert.match(specifier, /^node:/);
});

test("applyBackgroundQos wraps with /usr/sbin/taskpolicy -b -- on darwin and preserves all arguments", () => {
  const args = ["-e", "console.log('ok')", "--", "-b", "--flag=val", "arg with spaces"];
  const launch = applyBackgroundQos("/opt/homebrew/bin/node", args, {
    platform: "darwin",
    env: {},
    taskpolicyAvailable: () => true,
    canExecuteCommand: () => true,
  });

  assert.equal(launch.wrapped, true);
  assert.equal(launch.command, MACOS_TASKPOLICY_PATH);
  assert.deepEqual(launch.args, ["-b", "--", "/opt/homebrew/bin/node", ...args]);
});

test("applyBackgroundQos is a no-op on non-darwin platforms", () => {
  for (const platform of ["linux", "win32", "freebsd"] as const) {
    let probed = false;
    const args = ["status", "--porcelain=v1"];
    const launch = applyBackgroundQos("/usr/bin/git", args, {
      platform,
      env: {},
      taskpolicyAvailable: () => {
        probed = true;
        return true;
      },
    });
    assert.equal(probed, false, `${platform} must not probe taskpolicy`);
    assert.equal(launch.wrapped, false);
    assert.equal(launch.command, "/usr/bin/git");
    assert.deepEqual(launch.args, args);
  }
});

test("applyBackgroundQos respects MISSION_DISABLE_BACKGROUND_QOS opt-out and ignores falsy values", () => {
  for (const value of ["1", "true", "TRUE", "yes", "on", " 1 "]) {
    assert.equal(isBackgroundQosDisabled({ [BACKGROUND_QOS_DISABLE_ENV]: value }), true);
    let probed = false;
    const launch = applyBackgroundQos("/usr/bin/git", ["status"], {
      platform: "darwin",
      env: { [BACKGROUND_QOS_DISABLE_ENV]: value },
      taskpolicyAvailable: () => {
        probed = true;
        return true;
      },
      canExecuteCommand: () => true,
    });
    assert.equal(probed, false);
    assert.equal(launch.wrapped, false);
    assert.equal(launch.command, "/usr/bin/git");
    assert.deepEqual(launch.args, ["status"]);
  }

  for (const value of [undefined, "", "0", "false", "no", "off"]) {
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { [BACKGROUND_QOS_DISABLE_ENV]: value };
    assert.equal(isBackgroundQosDisabled(env), false);
    const launch = applyBackgroundQos("/usr/bin/git", ["status"], {
      platform: "darwin",
      env,
      taskpolicyAvailable: () => true,
      canExecuteCommand: () => true,
    });
    assert.equal(launch.wrapped, true);
    assert.equal(launch.command, MACOS_TASKPOLICY_PATH);
  }

  assert.equal(isBackgroundQosDisabled({ FLEET_DISABLE_BACKGROUND_QOS: "1" }), true);
  assert.equal(isBackgroundQosDisabled({ HARNESS_DISABLE_BACKGROUND_QOS: "1" }), true);
});

test("applyBackgroundQos falls back cleanly when taskpolicy is absent, already wrapped, or target is not executable", () => {
  resetBackgroundQosProbeCache();
  const missingTool = applyBackgroundQos("/usr/bin/git", ["status"], {
    platform: "darwin",
    env: {},
    taskpolicyPath: "/nonexistent/mission-control-missing-taskpolicy",
    canExecuteCommand: () => true,
  });
  assert.equal(missingTool.wrapped, false);
  assert.equal(missingTool.command, "/usr/bin/git");

  const alreadyWrapped = applyBackgroundQos(MACOS_TASKPOLICY_PATH, ["-b", "--", "/usr/bin/git"], {
    platform: "darwin",
    env: {},
    taskpolicyAvailable: () => true,
    canExecuteCommand: () => true,
  });
  assert.equal(alreadyWrapped.wrapped, false);
  assert.equal(alreadyWrapped.command, MACOS_TASKPOLICY_PATH);

  const missingBinary = applyBackgroundQos("/no/such/binary", ["arg"], {
    platform: "darwin",
    env: {},
    taskpolicyAvailable: () => true,
    canExecuteCommand: () => false,
  });
  assert.equal(missingBinary.wrapped, false);
  assert.equal(missingBinary.command, "/no/such/binary");
});

test("applyBackgroundQos leaves missing bare command names unwrapped and wraps bare names found on searchPath", (t) => {
  const dir = tempDir("mission-qos-path-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const present = join(dir, "fake-git");
  writeFileSync(present, "#!/bin/sh\nexit 0\n");
  chmodSync(present, 0o755);

  const missing = applyBackgroundQos("mission-control-missing-bare-git", ["status"], {
    platform: "darwin",
    env: {},
    searchPath: dir,
    taskpolicyAvailable: () => true,
  });
  assert.equal(missing.wrapped, false);
  assert.equal(missing.command, "mission-control-missing-bare-git");
  assert.deepEqual(missing.args, ["status"]);

  const found = applyBackgroundQos("fake-git", ["status"], {
    platform: "darwin",
    env: {},
    searchPath: dir,
    taskpolicyAvailable: () => true,
  });
  assert.equal(found.wrapped, true);
  assert.equal(found.command, MACOS_TASKPOLICY_PATH);
  assert.deepEqual(found.args, ["-b", "--", "fake-git", "status"]);
});

test(
  "applyBackgroundQos caches a failed taskpolicy probe and falls back cleanly",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = tempDir("mission-qos-probe-");
    t.after(() => {
      resetBackgroundQosProbeCache();
      rmSync(dir, { recursive: true, force: true });
    });

    const fakePolicy = join(dir, "fake-taskpolicy");
    writeFileSync(fakePolicy, "#!/bin/sh\nexit 1\n");
    chmodSync(fakePolicy, 0o755);
    resetBackgroundQosProbeCache();

    const first = applyBackgroundQos("/usr/bin/git", ["status"], {
      platform: "darwin",
      env: {},
      taskpolicyPath: fakePolicy,
      canExecuteCommand: () => true,
    });
    assert.equal(first.wrapped, false);
    assert.equal(first.command, "/usr/bin/git");
    assert.deepEqual(first.args, ["status"]);

    // Rewrite to exit 0: the cached failure must still keep the call unwrapped until cache reset.
    writeFileSync(fakePolicy, "#!/bin/sh\nexit 0\n");
    chmodSync(fakePolicy, 0o755);

    const cached = applyBackgroundQos("/usr/bin/git", ["status"], {
      platform: "darwin",
      env: {},
      taskpolicyPath: fakePolicy,
      canExecuteCommand: () => true,
    });
    assert.equal(cached.wrapped, false);
    assert.equal(cached.command, "/usr/bin/git");
    assert.deepEqual(cached.args, ["status"]);

    // After resetting the cache, the now-passing probe enables wrapping.
    resetBackgroundQosProbeCache();
    const afterReset = applyBackgroundQos("/usr/bin/git", ["status"], {
      platform: "darwin",
      env: {},
      taskpolicyPath: fakePolicy,
      canExecuteCommand: () => true,
    });
    assert.equal(afterReset.wrapped, true);
    assert.equal(afterReset.command, fakePolicy);
    assert.deepEqual(afterReset.args, ["-b", "--", "/usr/bin/git", "status"]);
  },
);

test("taskpolicy probes and caches utility and background independently", { skip: process.platform === "win32" }, (t) => {
  const dir = tempDir("mission-qos-tiers-");
  t.after(() => {
    resetBackgroundQosProbeCache();
    rmSync(dir, { recursive: true, force: true });
  });
  const taskpolicyPath = join(dir, "taskpolicy");
  const options = { platform: "darwin", taskpolicyPath, env: {} } as const;
  const utility = { ...options, tier: "utility" } as const;
  const args = ["-e", "arg with spaces", "--", "-b"];
  writeFileSync(taskpolicyPath, '#!/bin/sh\n[ "$*" = "-c utility -- /usr/bin/true" ]\n', { mode: 0o755 });
  assert.equal(applyBackgroundQos(process.execPath, args, options).wrapped, false);
  assert.deepEqual(applyBackgroundQos(process.execPath, args, utility), {
    command: taskpolicyPath, args: ["-c", "utility", "--", process.execPath, ...args], wrapped: true,
  });

  writeFileSync(taskpolicyPath, '#!/bin/sh\n[ "$*" = "-b -- /usr/bin/true" ]\n');
  assert.equal(applyBackgroundQos(process.execPath, args, utility).wrapped, true);
  resetBackgroundQosProbeCache();
  assert.equal(applyBackgroundQos(process.execPath, args, options).wrapped, true);
  assert.deepEqual(applyBackgroundQos(process.execPath, args, utility), {
    command: process.execPath, args, wrapped: false,
  });
});

test("spawnSdkChild preserves fd 3 handshake, exact PID recording, exit code, and process-group teardown", async (t) => {
  const dir = tempDir("mission-qos-sdk-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Tracked launch: owner.record(pid) matches the executed child's exact PID and close callback runs.
  let recordedPid = 0;
  let closeNotified = false;
  const child = spawnSdkChild(
    process.execPath,
    ["-e", "process.stdout.write(String(process.pid)); process.exit(7)"],
    { cwd: dir },
    {
      driverInstance: "qos-test-driver",
      record(pid) {
        recordedPid = pid;
        return () => { closeNotified = true; };
      },
    },
  );
  const done = await collectOutput(child);
  assert.equal(done.code, 7, done.stderr);
  assert.equal(recordedPid, child.pid);
  assert.equal(Number(done.stdout.trim()), recordedPid, "exec through taskpolicy must keep the exact recorded PID");
  assert.equal(closeNotified, true);

  // 2. Process-group termination via processLifetime.treeRootOptions kills child and grandchild together.
  const pidFile = join(dir, "pids.json");
  let groupPid = 0;
  const grouped = spawnSdkChild(
    process.execPath,
    [
      "-e",
      `
        const { spawn } = require("node:child_process");
        const { renameSync, writeFileSync } = require("node:fs");
        const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        const target = ${JSON.stringify(pidFile)};
        writeFileSync(target + ".tmp", JSON.stringify({ child: process.pid, grand: grand.pid }));
        renameSync(target + ".tmp", target);
        setInterval(() => {}, 1000);
      `,
    ],
    { ...processLifetime.treeRootOptions, cwd: dir },
    {
      driverInstance: "qos-group-driver",
      record(pid) {
        groupPid = pid;
        return () => {};
      },
    },
  );
  const groupClosed = new Promise<void>((resolve) => grouped.once("close", () => resolve()));
  let pids: { child: number; grand: number } | null = null;
  t.after(() => {
    processLifetime.killTree(grouped);
    if (pids) {
      try { process.kill(pids.grand, "SIGKILL"); } catch { /* already gone */ }
    }
  });
  const deadline = Date.now() + 10_000;
  while (!existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(existsSync(pidFile), "grouped child did not write its PID file");
  pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grand: number };
  assert.equal(pids.child, groupPid, "process-group leader PID matches recorded PID");
  assert.ok(isProcessAlive(pids.grand));

  processLifetime.killTree(grouped);
  await groupClosed;
  const waitStop = Date.now() + 10_000;
  while ((isProcessAlive(pids.child) || isProcessAlive(pids.grand)) && Date.now() < waitStop) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(isProcessAlive(pids.child), false);
  assert.equal(isProcessAlive(pids.grand), false);

  // 3. Untracked launch preserves native ENOENT diagnostic for a missing absolute executable.
  const missing = join(dir, "missing-sdk-binary");
  const missingChild = spawnSdkChild(missing, [], { cwd: dir });
  await assert.rejects(
    () => collectOutput(missingChild),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT" && err.message.includes("missing-sdk-binary"),
  );
});

test("spawnCheckProcess executes, propagates exit codes, and cleans up its process group", async (t) => {
  const dir = tempDir("mission-qos-check-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ok = await spawnCheckProcess({
    attemptId: `qos-check-ok-${process.pid}`,
    command: [process.execPath, "-e", "process.stdout.write('check-ok'); process.exit(3)"],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 20_000,
  });
  assert.equal(ok.result.kind, "exited");
  const { scheduling, ...result } = ok.result;
  assert.deepEqual(result, { kind: "exited", exitCode: 3, output: "check-ok", truncatedBytes: 0 });
  if (process.platform === "darwin") {
    const policy = isBackgroundQosAvailable({ tier: "utility" }) ? "utility" : "direct";
    assert.ok(scheduling?.startsWith(`macOS ${policy} launch, supervisor priority `));
  } else assert.equal(scheduling, undefined);
  assert.equal(ok.emptiness, "empty");
  assert.ok(ok.supervisor);
  assert.equal(checkGroupAnswers(ok.supervisor.pid), false);
});

test(
  "on macOS tracked and untracked SDK children use utility without setting PRIO_DARWIN_BG",
  { skip: process.platform !== "darwin" || !existsSync("/usr/bin/python3") },
  async (t) => {
    resetBackgroundQosProbeCache();
    if (spawnSync(MACOS_TASKPOLICY_PATH, ["-c", "utility", "--", "/usr/bin/true"]).status !== 0) {
      t.skip("taskpolicy -c utility is unavailable");
      return;
    }

    const dir = tempDir("mission-qos-darwin-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // A test runner launched by a background agent can already carry the flag.
    const direct = spawnSync("/usr/bin/python3", ["-c", PYTHON_DARWIN_BG_SCRIPT, "0"], { encoding: "utf8" });
    assert.equal(direct.status, 0, direct.stderr);
    const inherited = direct.stdout.trim().split(":")[1];
    const prefix = [MACOS_TASKPOLICY_PATH, "-c", "utility", "--", "/usr/bin/python3"];

    await withProcessEnv({ [BACKGROUND_QOS_DISABLE_ENV]: "0" }, async () => {
      let recordedPid = 0;
      const trackedArgs = ["-c", PYTHON_DARWIN_BG_SCRIPT, "9"];
      const tracked = spawnSdkChild("/usr/bin/python3", trackedArgs, { cwd: dir }, {
        driverInstance: "darwin-qos-tracked",
        record(pid) {
          recordedPid = pid;
          return () => {};
        },
      });
      const trackedDone = await collectOutput(tracked);
      assert.equal(trackedDone.code, 9, trackedDone.stderr);
      const expected = [...prefix, ...trackedArgs];
      assert.deepEqual(tracked.spawnargs.slice(-expected.length), expected);
      assert.equal(trackedDone.stdout.trim(), `${recordedPid}:${inherited}`);

      const untrackedArgs = ["-c", PYTHON_DARWIN_BG_SCRIPT, "5"];
      const untracked = spawnSdkChild("/usr/bin/python3", untrackedArgs, { cwd: dir });
      const untrackedDone = await collectOutput(untracked);
      assert.equal(untrackedDone.code, 5, untrackedDone.stderr);
      assert.deepEqual(untracked.spawnargs, [...prefix, ...untrackedArgs]);
      assert.equal(untrackedDone.stdout.trim(), `${untracked.pid}:${inherited}`);
    });

    await withProcessEnv({ [BACKGROUND_QOS_DISABLE_ENV]: "1" }, async () => {
      const normal = spawnSdkChild("/usr/bin/python3", ["-c", PYTHON_DARWIN_BG_SCRIPT, "0"], { cwd: dir });
      const normalDone = await collectOutput(normal);
      assert.equal(normalDone.code, 0, normalDone.stderr);
      assert.equal(normal.spawnfile, "/usr/bin/python3");
      assert.equal(normalDone.stdout.trim(), `${normal.pid}:${inherited}`);
    });
  },
);

test(
  "on macOS workflow checks launch the supervisor at utility priority without backgrounding the command",
  { skip: process.platform !== "darwin" || !existsSync("/usr/bin/python3") },
  async (t) => {
    if (!isBackgroundQosAvailable({ tier: "utility" })) return t.skip("utility is unavailable or disabled");
    const direct = spawnSync("/usr/bin/python3", ["-c", PYTHON_DARWIN_BG_SCRIPT, "0"], { encoding: "utf8" });
    assert.equal(direct.status, 0, direct.stderr);
    const inherited = direct.stdout.trim().split(":")[1];
    // Observe the actual launch before taskpolicy replaces itself with the shim.
    const launches: ChildProcess[] = [];
    const children = channel("child_process");
    const observe = (message: unknown) => {
      const { process: child } = message as { process: ChildProcess };
      launches.push(child);
    };
    children.subscribe(observe);
    t.after(() => { children.unsubscribe(observe); });
    const dir = tempDir("mission-qos-check-darwin-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const check = await spawnCheckProcess({
      attemptId: `darwin-qos-check-${process.pid}`,
      command: ["/usr/bin/python3", "-c", PYTHON_DARWIN_BG_SCRIPT, "0"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
    });
    assert.equal(check.emptiness, "empty");
    assert.equal(check.result.kind, "exited");
    assert.ok(check.supervisor);
    const supervisor = launches.find(child => child.pid === check.supervisor?.pid);
    assert.deepEqual(supervisor?.spawnargs.slice(0, 6),
      [MACOS_TASKPOLICY_PATH, "-c", "utility", "--", process.execPath, "-e"]);
    assert.equal(check.result.exitCode, 0);
    assert.equal(check.result.output.trim().split(":")[1], inherited);
  },
);

test(
  "macOS repository providers stay background and command checks honor the scheduling opt-out",
  { skip: process.platform !== "darwin" || !existsSync("/usr/bin/python3") },
  async (t) => {
    const dir = tempDir("mission-qos-check-darwin-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const direct = spawnSync("/usr/bin/python3", ["-c", PYTHON_DARWIN_BG_SCRIPT, "0"], { encoding: "utf8" });
    assert.equal(direct.status, 0, direct.stderr);
    const inherited = direct.stdout.trim().split(":")[1];

    async function probe(purpose: "command" | "repository-provider", disabled: boolean) {
      return withProcessEnv({ [BACKGROUND_QOS_DISABLE_ENV]: disabled ? "1" : "0" }, async () => {
        const check = await spawnCheckProcess({
          attemptId: `darwin-qos-${purpose}-${disabled}-${process.pid}`,
          purpose,
          command: ["/usr/bin/python3", "-c", PYTHON_DARWIN_BG_SCRIPT, "3"],
          cwd: dir,
          env: { PATH: process.env.PATH ?? "" },
          timeoutMs: 20_000,
        });
        assert.equal(check.emptiness, "empty");
        assert.equal(check.result.kind, "exited");
        assert.equal(check.result.exitCode, 3);
        const expected = purpose === "repository-provider" && isBackgroundQosAvailable() ? "1" : inherited;
        assert.equal(check.result.output.trim().split(":")[1], expected);
        return check.result.scheduling;
      });
    }

    assert.match(await probe("command", true) ?? "", /macOS direct launch/);
    assert.equal(await probe("repository-provider", false), undefined);
  },
);
