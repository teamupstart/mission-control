import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { copyFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  inspectAppLaunch, parseAppProcesses, parseLaunchServices, waitForBundleExit,
  prepareAppLaunch, verifyAppLaunch, launchConflictMessage,
  stopAttemptLaunch, jobLaunchesBundle, realMacAppOps, assertSafeAppLaunch,
  inspectAppLaunches, assertSafeAppLaunches, parseGuiJobs,
  COMMAND_TIMEOUT_MS, LAUNCH_TIMEOUT_MS, LAUNCH_INSPECTION_TIMEOUT_MS, BUNDLE_HOLDERS_NAMED, type MacAppOps,
} from "../scripts/mac-app-lifecycle.mjs";
import { CHECK_SUPERVISOR_MARKER } from "../src/shared/owned-runtime.mjs";
import { sanitizeDiagnostic } from "../scripts/update-diagnostic.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDirAsync } from "./temp-root.mjs";

// `realMacAppOps().processArguments` reads through the shipped state-lock addon.
const stateLockAddon = ensureNativeStateLockAddon();

const bundle = "/Users/test/Applications/Mission Control.app";
const binary = `${bundle}/Contents/MacOS/Mission Control`;
const registration = (pid = 42, type = "Foreground") => `1) "Mission Control" ASN:0x0-0x123:\n    bundleID="com.mission-control.app"\n    bundle path="${bundle}"\n    executable path="${binary}"\n    pid = ${pid} type="${type}"\n    checkin time = today\n`;
/**
 * A `launchctl dumpstate` in the real shape (tab-indented service blocks after the domain's own
 * summary), holding exactly the GUI jobs `launchctl print` would have answered for.
 */
function dumpOf(jobs: Map<string, string>, uid = 501) {
  const block = (name: string, text: string) =>
    `${name} = {\n${text.split("\n").filter((line, index, all) => line || index < all.length - 1).map((line) => `\t${line}`).join("\n")}\n}\n\n`;
  const listing = [...jobs.keys()].map((label) => `\t\t       0      - \t${label}`).join("\n");
  return `system = {\n\ttype = system\n\tservice count = 1\n}\n\nsystem/com.apple.fixture = {\n\tprogram = /usr/libexec/fixture\n}\n\n`
    + block(`gui/${uid}`, `type = login\nservice count = ${jobs.size}\n\nservices = {\n${listing}${listing ? "\n" : ""}}\n`)
    + [...jobs].map(([label, text]) => block(`gui/${uid}/${label}`, text)).join("")
    + `pid/1 = {\n\ttype = pid\n}\n`;
}

function fixture() {
  let now = 0;
  const calls: string[] = [];
  const outputs = new Map<string, string>([
    ["list", "PID\tStatus\tLabel\n"],
    ["apps", registration()],
    ["ps", `42 1 S ${binary}\n43 42 S ${bundle}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper\n`],
  ]);
  // The dump is built from the same `print` fixtures, so a test describes each job once and the
  // primary path and the per-label fallback answer about identical jobs.
  const state = {dump: true};
  const guiJobs = () => new Map([...outputs].flatMap(([key, text]) => {
    const label = /^print gui\/501\/(.+)$/.exec(key)?.[1];
    return label ? [[label, text] as const] : [];
  }));
  const ops: MacAppOps = {
    uid: 501, now: () => now, sleep: async (ms) => { now += ms; },
    run: async (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (args[0] === "dumpstate") return state.dump ? {code: 0, stdout: dumpOf(guiJobs())} : {code: 1, stdout: ""};
      const key = command.endsWith("lsappinfo") ? "apps" : command.endsWith("ps") ? "ps" : args[0] === "list" ? "list" : args.join(" ");
      return {code: 0, stdout: outputs.get(key) ?? ""};
    },
    identity: () => "start-42", kill: () => { throw new Error("must not kill"); },
    readAck: () => ({identity: "start-42", nonce: "a".repeat(32), pid: 42, bundle}),
  };
  return {ops, outputs, calls, state};
}

test("reads actual macOS process and LaunchServices field shapes including spaced paths", () => {
  assert.deepEqual(parseAppProcesses(`42 1 S ${binary}\n`), [{pid: 42, ppid: 1, state: "S", executable: binary}]);
  assert.equal(parseLaunchServices(registration())[0]?.bundle, bundle);
  assert.equal(parseLaunchServices(registration())[0]?.pid, 42);
});

test("preflight finds submitted shell respawners and gives an exact quoted bootout command", async () => {
  const f = fixture();
  f.outputs.set("list", "PID\tStatus\tLabel\n42\t0\tcom.mission-control.recovery-20260918\n");
  f.outputs.set("print gui/501/com.mission-control.recovery-20260918", `type = Submitted\nprogram = /bin/sh\narguments = {\n /bin/sh\n -c\n sleep 8; exec env MISSION_HOME=/private/state "${binary}" >>/tmp/log\n}\n`);
  const result = await inspectAppLaunch(bundle, f.ops);
  assert.deepEqual(result.jobs, ["com.mission-control.recovery-20260918"]);
  assert.match(launchConflictMessage(result, 501)!, /launchctl bootout 'gui\/501\/com.mission-control.recovery-20260918'/);
  assert.doesNotMatch(launchConflictMessage(result, 501)!, /MISSION_HOME|private\/state/);
  assert.ok(!f.calls.some((call) => call.includes("bootout")));
});

test("the background service's own jobs are not a launch conflict, but a lookalike or another job still is", async () => {
  for (const [label, env, expected] of [
    ["com.mission-control.daemon", "MISSION_BACKGROUND_SERVICE => 1", []],
    ["com.mission-control.foreman", "MISSION_BACKGROUND_SERVICE => 1", []],
    ["com.mission-control.daemon", "PATH => /usr/bin", ["com.mission-control.daemon"]],
    ["com.mission-control.recovery", "MISSION_BACKGROUND_SERVICE => 1", ["com.mission-control.recovery"]],
  ] as const) {
    const f = fixture();
    f.outputs.set("list", "PID\tStatus\tLabel\n42\t0\t" + label + "\n");
    f.outputs.set("print gui/501/" + label, "type = LaunchAgent\nprogram = " + binary + "\nenvironment = {\n " + env + "\n}\n");
    assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, expected, label + " with " + env);
  }
});

test("only a registered runningboard application job is exempt, not a lookalike label", async () => {
  const f = fixture();
  const label = "application.com.mission-control.app.1.2";
  f.outputs.set("list", `PID\tStatus\tLabel\n42\t0\t${label}\n`);
  f.outputs.set(`print gui/501/${label}`, `type = Submitted\nmanaged_by = com.apple.runningboard\npid = 42\nprogram = ${binary}\n`);
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, []);
  f.outputs.set(`print gui/501/${label}`, `type = Submitted\npid = 42\nprogram = ${binary}\n`);
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, [label]);
});

test("preflight finds dormant shell respawners after options that consume operands", async (t) => {
  const f = fixture();
  const label = "com.fixture.shell-options";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const options of [["-o", "posix"], ["+o", "posix"], ["-eo", "posix"], ["-O", "extglob"], ["--rcfile", "/tmp/fixture-rc"]]) {
    await t.test(options.join(" "), async () => {
      const job = (source: string) => `program = /bin/sh\narguments = {\n /bin/sh\n ${[...options, "-c", source].join("\n ")}\n}\n`;
      f.outputs.set(`print gui/501/${label}`, job(`exec "${binary}"`));
      assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, [label]);
      f.outputs.set(`print gui/501/${label}`, job(`printf '%s' "${binary}"`));
      assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, []);
    });
  }
});

test("preflight finds a dormant job whose program or executable argument is a symlink into the bundle", async (t) => {
  const root = await tempDirAsync("mission-launch-alias-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const app = join(root, "Mission Control.app");
  const executableDirectory = join(app, "Contents", "MacOS");
  await mkdir(executableDirectory, {recursive: true});
  await writeFile(join(executableDirectory, "Mission Control"), "fixture");
  const alias = join(root, "launch mission");
  await symlink("Mission Control.app/Contents/MacOS/Mission Control", alias);
  const f = fixture();
  const label = "com.fixture.dormant-respawner";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const instruction of [
    `program = ${alias}\n`,
    `program = "${alias}"\n`,
    `arguments = {\n ${alias}\n}\n`,
    `program = /usr/bin/env\narguments = {\n /usr/bin/env\n ${alias.replaceAll(" ", "\\ ")}\n}\n`,
  ]) {
    f.outputs.set(`print gui/501/${label}`, `type = Submitted\n${instruction}`);
    assert.deepEqual(await inspectAppLaunch(app, f.ops), {jobs: [label], unregistered: []}, instruction);
  }
  f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/true\nenvironment = {\n OLD_APP => ${alias}\n}\n`);
  assert.deepEqual(await inspectAppLaunch(app, f.ops), {jobs: [], unregistered: []});
  assert.ok(!f.calls.some((call) => call.includes("bootout")));
});

test("unregistered main processes block but their Electron children are not mistaken for apps", async () => {
  const f = fixture();
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, []);
  f.outputs.set("apps", "");
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, [42]);
});

test("preflight finds dormant shell jobs that exec a symlinked app through quoted or escaped words", async (t) => {
  const root = await tempDirAsync("mission-shell-alias-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const app = join(root, "Mission Control.app");
  const executableDirectory = join(app, "Contents", "MacOS");
  await mkdir(executableDirectory, {recursive: true});
  await writeFile(join(executableDirectory, "Mission Control"), "fixture");
  const alias = join(root, "launch mission");
  await symlink("Mission Control.app/Contents/MacOS/Mission Control", alias);
  const f = fixture();
  const label = "com.fixture.dormant-shell-respawner";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const shellCommand of [
    `exec "${alias}"`,
    `exec '${alias}'`,
    `exec ${alias.replaceAll(" ", "\\ ")}`,
    `sleep 8; exec env MISSION_HOME=/private/state "${alias}" >>/tmp/log`,
    `true && (exec '${root}/launch 'mission)`,
  ]) {
    await t.test(shellCommand, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n /bin/sh\n -c\n ${shellCommand}\n}\n`);
      const conflicts = await inspectAppLaunch(app, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      assert.match(launchConflictMessage(conflicts, 501)!, /launchctl bootout 'gui\/501\/com.fixture.dormant-shell-respawner'/);
      assert.doesNotMatch(launchConflictMessage(conflicts, 501)!, /MISSION_HOME|private\/state/);
    });
  }
  assert.ok(!f.calls.some((call) => call.includes("bootout")));
});

test("quit barrier waits for all bundle executables, including orphan utilities", async () => {
  const f = fixture();
  f.outputs.set("ps", `43 1 S ${bundle}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper\n`);
  await assert.rejects(waitForBundleExit(bundle, f.ops, 1000), /bundle processes.*43/);
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  await waitForBundleExit(bundle, f.ops, 1000);
});

test("quit barrier refuses a partial process snapshot even when parsed rows are outside the bundle", async () => {
  const f = fixture();
  f.outputs.set("ps", `1 0 S /sbin/launchd\ninvalid-pid 1 S ${binary}\n`);
  await assert.rejects(waitForBundleExit(bundle, f.ops, 1000), /incomplete process snapshot/);
});

test("a bundle-exit timeout names each blocking pid and its cause without printing a command line", async () => {
  const f = fixture();
  const helper = `${bundle}/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper`;
  f.outputs.set("ps", `42 1 S ${binary}\n43 1 S ${helper}\n44 42 S ${helper}\n`);
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => {
    if (command === "/bin/ps" && args.includes("args=")) {
      const pid = args[args.indexOf("-p") + 1];
      if (pid === "43") return {code: 0, stdout: `${helper} -e // ${CHECK_SUPERVISOR_MARKER}\nsecret-token=abc npm test\n`};
      if (pid === "44") return {code: 1, stdout: ""};
    }
    return run(command, args, timeout);
  };
  const error = await waitForBundleExit(bundle, f.ops, 1000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.match(error.message, /pid 42 \(the Mission Control app is still running\)/);
  assert.match(error.message, /pid 43 \(a workflow check whose parent already exited is still running\)/);
  assert.match(error.message, /pid 44 \(Mission Control Helper is still running\)/, "an unreadable command line still names the executable");
  assert.doesNotMatch(error.message, /secret-token|npm test|\/Users\//);
});

test("many blocking processes are summarized so every named pid and the advice survive the outcome's redaction bound", async () => {
  const f = fixture();
  const helper = `${bundle}/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper`;
  const pids = [99991, 99992, 99993, 99994, 99995, 99996];
  f.outputs.set("ps", pids.map((pid) => `${pid} 1 S ${helper}`).join("\n") + "\n");
  let inFlight = 0;
  let peak = 0;
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => {
    if (command === "/bin/ps" && args.includes("args=")) {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return {code: 0, stdout: `${helper} --type=renderer\n`};
    }
    return run(command, args, timeout);
  };
  const error = await waitForBundleExit(bundle, f.ops, 1000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.equal(BUNDLE_HOLDERS_NAMED, 3);
  for (const pid of pids.slice(0, 3)) assert.match(error.message, new RegExp(`pid ${pid} \\(Mission Control Helper whose parent already exited is still running\\)`));
  for (const pid of pids.slice(3)) assert.doesNotMatch(error.message, new RegExp(String(pid)));
  assert.match(error.message, /; and 3 more; work ownership could not be verified\. Mission Control will reopen the previous build automatically\.$/);
  // The rollback outcome redacts and bounds its cause at 500 characters; nothing may be cut.
  assert.equal(sanitizeDiagnostic(error.message), error.message);
  assert.equal(peak, 3, "holders were described one after another, so each added a command timeout");
});

test("a failed process probe is reported as itself, never blamed on an earlier tick's processes", async () => {
  const f = fixture();
  let reads = 0;
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => {
    if (command === "/bin/ps" && !args.includes("args=") && ++reads > 1) return {code: 1, stdout: ""};
    return run(command, args, timeout);
  };
  await assert.rejects(waitForBundleExit(bundle, f.ops, 1000), (error: Error) =>
    /Could not inspect macOS launch state/.test(error.message) && !/pid 43/.test(error.message));
});

test("a slow probe gets the rest of its caller's deadline, not a fixed two-second slice", async () => {
  // The regression: every probe was capped at 2s, and a probe that runs out of time rejects
  // rather than retrying, so one slow `ps` or `launchctl print` on a busy Mac failed an update
  // (and then its recovery) long before the caller's own deadline.
  const f = fixture();
  f.outputs.set("list", "PID\tStatus\tLabel\n-\t0\tcom.example.one\n");
  f.outputs.set("print gui/501/com.example.one", "type = Submitted\nprogram = /bin/true\n");
  const budgets = new Map<string, number[]>();
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => {
    const name = command.split("/").at(-1) ?? command;
    budgets.set(name, [...(budgets.get(name) ?? []), timeout ?? -1]);
    return run(command, args, timeout);
  };
  for (const [dump, launchctl, note] of [
    [true, [15_000, 15_000], "one dumpstate, then a print of the run's last job"],
    [false, [15_000, 15_000, 15_000], "dumpstate, then the fallback's list and one print"],
  ] as const) {
    budgets.clear();
    f.state.dump = dump;
    await inspectAppLaunch(bundle, f.ops, 15_000);
    // The fake clock does not advance during a probe, so each one is offered the whole budget.
    assert.deepEqual(budgets.get("lsappinfo"), [15_000]);
    assert.deepEqual(budgets.get("ps"), [15_000]);
    assert.deepEqual(budgets.get("launchctl"), launchctl, note);
  }

  budgets.clear();
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  await waitForBundleExit(bundle, f.ops, 120_000);
  assert.deepEqual(budgets.get("ps"), [120_000]);

  // Still bounded: an exhausted deadline refuses before running a probe at all.
  budgets.clear();
  await assert.rejects(inspectAppLaunch(bundle, f.ops, 0), /before the time limit/);
  assert.equal(budgets.size, 0);
});

test("the launch-conflict preflight takes its caller's deadline, not a fixed inspection cap", async () => {
  // The same regression one level out: capping each PROBE at the caller's remaining deadline
  // fixed nothing while the sweep itself was pinned to a fixed default, because
  // `assertSafeAppLaunch` took no timeout at all.
  const f = fixture();
  f.outputs.set("list", "PID\tStatus\tLabel\n-\t0\tcom.example.one\n");
  f.outputs.set("print gui/501/com.example.one", "type = Submitted\nprogram = /bin/true\n");
  const budgets: number[] = [];
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => {
    budgets.push(timeout ?? -1);
    return run(command, args, timeout);
  };
  await assertSafeAppLaunch(bundle, f.ops, 120_000);
  assert.deepEqual(budgets, [120_000, 120_000, 120_000, 120_000],
    "lsappinfo, ps, launchctl dumpstate and the last job's print each get the caller's deadline");
  budgets.length = 0;
  f.state.dump = false;
  await assertSafeAppLaunch(bundle, f.ops, 120_000);
  assert.deepEqual(budgets, [120_000, 120_000, 120_000, 120_000, 120_000],
    "and so do the fallback's launchctl list and launchctl print");
  f.state.dump = true;

  // A caller with no deadline of its own still gets a bound, and it is the named one.
  budgets.length = 0;
  await assertSafeAppLaunch(bundle, f.ops);
  assert.deepEqual(new Set(budgets), new Set([LAUNCH_INSPECTION_TIMEOUT_MS]));
  assert.ok(LAUNCH_INSPECTION_TIMEOUT_MS > 15_000,
    "the no-deadline fallback must clear the loaded-machine cost that made 15s a coin flip");

  // And it is still a refusal, never a pass, when the deadline really is gone.
  await assert.rejects(assertSafeAppLaunch(bundle, f.ops, 0), /before the time limit/);
});

test("one launchd sweep answers for several bundles, exactly as one sweep per bundle would", async () => {
  // The sweep is machine-wide and only its last step depends on the bundle, so one sweep must
  // answer for several bundles exactly as a sweep per bundle would - and cost one sweep.
  const other = "/Users/test/Applications/Other.app";
  const f = fixture();
  const respawner = "com.example.respawner";
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${respawner}\n-\t0\tcom.example.quiet\n`);
  f.outputs.set(`print gui/501/${respawner}`, `type = Submitted\nprogram = ${binary}\n`);
  f.outputs.set("print gui/501/com.example.quiet", "type = Submitted\nprogram = /bin/true\n");

  for (const dump of [true, false]) {
    f.state.dump = dump;
    const separately = [await inspectAppLaunch(bundle, f.ops), await inspectAppLaunch(other, f.ops)];
    f.calls.length = 0;
    const together = await inspectAppLaunches([bundle, other], f.ops);

    assert.deepEqual(together, separately, "the same answer for every bundle as a sweep of its own");
    assert.deepEqual(together[0]?.jobs, [respawner], "the respawn job is still found for its bundle");
    assert.deepEqual(together[1]?.jobs, [], "and is not misattributed to the other bundle");
    assert.equal(f.calls.filter((call) => call === "/bin/launchctl dumpstate").length, 1, "ONE sweep");
    if (dump) {
      assert.ok(!f.calls.includes("/bin/launchctl list"), "the dump replaces the job list");
      assert.deepEqual(f.calls.filter((call) => call.startsWith("/bin/launchctl print")), ["/bin/launchctl print gui/501/com.example.quiet"],
        "and one print, of the run's last job only");
    } else {
      assert.equal(f.calls.filter((call) => call === "/bin/launchctl list").length, 1, "ONE fallback sweep");
      assert.equal(f.calls.filter((call) => call.startsWith("/bin/launchctl print")).length, 2,
        "one print per label, not one per label per bundle");
    }
  }
});

test("one dumpstate reads every GUI job in the shape launchctl print gives it", () => {
  const spaced = "com.example.Google Chrome H.14142";
  const jobs = parseGuiJobs(dumpOf(new Map([
    ["com.example.one", `type = Submitted\nprogram = ${binary}\n`],
    [spaced, "type = Submitted\nprogram = /bin/true\n"],
  ])), 501);
  assert.deepEqual([...(jobs?.keys() ?? [])], ["com.example.one", spaced]);
  assert.ok(jobLaunchesBundle(jobs!.get("com.example.one")!, bundle), "a dumped block is what jobLaunchesBundle reads");
  assert.ok(!jobLaunchesBundle(jobs!.get(spaced)!, bundle));
  assert.equal(parseGuiJobs(dumpOf(new Map()), 501)?.size, 0, "an empty GUI domain is a complete answer");
  assert.equal(parseGuiJobs(dumpOf(new Map([["com.example.one", "program = /bin/true\n"]]), 502), 501), null,
    "another user's GUI domain is not this one");
});

test("a job block runs to the next header, so an argument's own closing brace cannot truncate it", () => {
  // launchctl prints an argument's embedded newline verbatim, so a `}` can land at column 0 in
  // the middle of a job. Ending the block there would hand the rest of the job to nobody.
  const label = "com.fixture.brace-launcher";
  const dump = dumpOf(new Map([[label, "type = Submitted\nprogram = /bin/sh\narguments = {\n/bin/sh\n-c\nx\n"], ["com.example.after", "program = /bin/true\n"]]))
    .replace("\t-c\n\tx\n", `\t-c\n\tf() {\n}\n\texec "${binary}"\n`);
  const jobs = parseGuiJobs(dump, 501);
  assert.ok(jobs?.get(label)?.includes(`exec "${binary}"`), "the text after the brace stays with its job");
  assert.ok(!jobs?.get(label)?.includes("com.example.after"), "and the next job's block is its own");
});

test("an argument that prints a header-shaped line sends the sweep to per-job prints, which still find the launch", async (t) => {
  // An embedded newline followed by `fixture = {` would end the job's block there and hand the
  // `exec` after it to a section nobody reads - while the GUI count and listing still match.
  const label = "com.fixture.header-launcher";
  // Only the forged header sits at column 0: the source's first line is an argv entry launchd
  // indents, and the lines after the header keep a tab so they pass as section contents.
  const source = (header: string) => `sleep 1\n${header}\n\texec "${binary}"`;
  // `pid/1/...` names a service beneath a domain the dump really prints (and does not count).
  for (const header of ["fixture = {", "config = {", "pid/1/com.example.forged = {", "pid/99999/com.example.forged = {",
    "system/com.example.forged = {", "user/501/com.example.forged = {"]) {
    await t.test(header, async () => {
      const f = fixture();
      f.outputs.set("apps", "");
      f.outputs.set("ps", "1 0 S /sbin/launchd\n");
      f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
      const printed = `type = Submitted\nprogram = /bin/sh\narguments = {\n/bin/sh\n-c\n${source(header)}\n}\n`;
      f.outputs.set(`print gui/501/${label}`, printed);
      // launchctl prints the embedded newline verbatim, so the forged header lands at column 0.
      const dump = dumpOf(new Map([[label, printed]])).replace(`\n\t${header}\n`, `\n${header}\n`);
      assert.ok(dump.includes(`\n${header}\n\t\texec "${binary}"\n`), "the fixture prints the forged header at column 0");
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => {
        if (args[0] !== "dumpstate") return run(command, args, timeout);
        f.calls.push(`${command} ${args.join(" ")}`);
        return {code: 0, stdout: dump};
      };
      assert.equal(parseGuiJobs(dump, 501), null, "the dump is refused, not read with the job cut short");
      const result = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(result.jobs, [label], "the per-job print reports the conflict");
      assert.match(launchConflictMessage(result, 501)!, /launchctl bootout 'gui\/501\/com\.fixture\.header-launcher'/);
      assert.ok(f.calls.includes(`/bin/launchctl print gui/501/${label}`), "through the fallback");
    });
  }
});

test("a forged domain header cannot hide a launch in any GUI job, the last one included", async (t) => {
  // A domain header is the one forgery a service-count rule cannot see. Inside any GUI job but
  // the run's last it interrupts the run, so the dump is refused; after the last job it reads like
  // the next domain, so that job alone is re-read with `launchctl print`.
  const label = "com.fixture.domain-launcher";
  const forged = "pid/99999 = {";
  const source = `sleep 1\n${forged}\n\texec "${binary}"`;
  const printed = `type = Submitted\nprogram = /bin/sh\narguments = {\n/bin/sh\n-c\n${source}\n}\n`;
  for (const position of ["last", "not last"] as const) {
    await t.test(position, async () => {
      const f = fixture();
      f.outputs.set("apps", "");
      f.outputs.set("ps", "1 0 S /sbin/launchd\n");
      const others = position === "last" ? [] : ["com.example.after"];
      f.outputs.set("list", `PID\tStatus\tLabel\n${[label, ...others].map((name) => `-\t0\t${name}`).join("\n")}\n`);
      f.outputs.set(`print gui/501/${label}`, printed);
      for (const other of others) f.outputs.set(`print gui/501/${other}`, "type = Submitted\nprogram = /bin/true\n");
      const dump = dumpOf(new Map([[label, printed], ...others.map((other) => [other, "type = Submitted\nprogram = /bin/true\n"] as const)]))
        .replace(`\n\t${forged}\n`, `\n${forged}\n`);
      assert.ok(dump.includes(`\n${forged}\n\t\texec "${binary}"\n`), "the fixture prints the forged header at column 0");
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => {
        if (args[0] !== "dumpstate") return run(command, args, timeout);
        f.calls.push(`${command} ${args.join(" ")}`);
        return {code: 0, stdout: dump};
      };
      const parsed = parseGuiJobs(dump, 501);
      if (position === "last") {
        assert.ok(parsed, "a forged domain after the run's last job is indistinguishable in the dump");
        assert.ok(!parsed.get(label)!.includes("exec"), "and the dump's block for that job really is cut short");
      } else assert.equal(parsed, null, "inside the run it interrupts the run and the dump is refused");
      const result = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(result.jobs, [label], "the launch is reported either way");
      assert.ok(f.calls.includes(`/bin/launchctl print gui/501/${label}`), "from that job's own print");
      assert.equal(f.calls.includes("/bin/launchctl list"), position !== "last",
        position === "last" ? "while the dump still answers for every other job" : "through the per-job fallback");
    });
  }
});

test("a dump that does not match its own service listing is refused, never read in part", async (t) => {
  const jobs = new Map([["com.example.one", "program = /bin/true\n"], ["com.example.two", "program = /bin/true\n"]]);
  const complete = dumpOf(jobs);
  assert.ok(parseGuiJobs(complete, 501));
  for (const [name, dump] of [
    ["a listed job with no block", complete.replace(/^gui\/501\/com\.example\.two = \{\n[\s\S]*?^\}\n/m, "")],
    ["a block that was never listed", complete.replace("pid/1 = {", "gui/501/com.example.forged = {\n\tprogram = /bin/true\n}\n\npid/1 = {")],
    ["a duplicated block", complete.replace("pid/1 = {", "gui/501/com.example.one = {\n\tprogram = /bin/true\n}\n\npid/1 = {")],
    ["a service count that disagrees", complete.replace("service count = 2", "service count = 3")],
    ["no service count", complete.replace("\tservice count = 2\n", "")],
    ["no service listing", complete.replace(/\tservices = \{\n[\s\S]*?\t\}\n/, "")],
    ["a listing line with no label", complete.replace("\t\t       0      - \tcom.example.two", "\t\tgarbage")],
    ["no GUI domain at all", "system = {\n}\n"],
    ["nothing", ""],
    ["an unindented line that is not a header", complete.replace("\tprogram = /bin/true\n", "\tprogram = /bin/true\nconfig = {\n")],
    ["a service in a counted domain beyond its count", complete.replace("pid/1 = {", "system/com.example.forged = {\n}\n\npid/1 = {")],
    ["a service whose domain was never printed", complete.replace("pid/1 = {", "user/501/com.example.forged = {\n}\n\npid/1 = {")],
  ] as const) {
    await t.test(name, () => assert.equal(parseGuiJobs(dump, 501), null));
  }
});

test("an unreadable or incomplete dump falls back to printing each job, which still finds respawners", async (t) => {
  for (const [name, answer] of [
    ["dumpstate exits non-zero", async () => ({code: 1, stdout: ""})],
    ["dumpstate rejects", async () => { throw new Error("macOS launch state was larger than this inspection reads (launchctl)."); }],
    ["dumpstate is incomplete", async () => ({code: 0, stdout: "system = {\n}\n"})],
  ] as const) {
    await t.test(name, async () => {
      const f = fixture();
      const label = "com.example.respawner";
      f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
      f.outputs.set(`print gui/501/${label}`, `type = Submitted\nprogram = ${binary}\n`);
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => {
        if (args[0] !== "dumpstate") return run(command, args, timeout);
        f.calls.push(`${command} ${args.join(" ")}`);
        return answer();
      };
      assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).jobs, [label]);
      assert.deepEqual(f.calls.slice(2), ["/bin/launchctl dumpstate", "/bin/launchctl list", `/bin/launchctl print gui/501/${label}`]);
    });
  }
});

test("a dump that spends the whole deadline refuses rather than starting the fallback", async () => {
  const f = fixture();
  const run = f.ops.run;
  let now = 0;
  f.ops.now = () => now;
  f.ops.run = async (command, args, timeout) => {
    if (args[0] === "dumpstate") { now += timeout ?? 0; throw new Error("Could not inspect macOS launch state within the time limit (launchctl)."); }
    return run(command, args, timeout);
  };
  await assert.rejects(inspectAppLaunch(bundle, f.ops, 10_000), /before the time limit/);
  assert.ok(!f.calls.includes("/bin/launchctl list"));
});

test("this Mac's own launchctl dumpstate proves itself complete", {skip: process.platform !== "darwin"}, () => {
  // The fixture's dump is modeled on a real one; this pins that the real one still parses, so a
  // macOS that changed the format shows up here rather than as every sweep quietly falling back.
  // A login item starting or exiting mid-dump could make one read disagree with itself; that is
  // the refusal working, not a format change, so only a mismatch on every one of three reads fails.
  let jobs: ReturnType<typeof parseGuiJobs> = null;
  for (let attempt = 0; attempt < 3 && !jobs; attempt++) {
    jobs = parseGuiJobs(execFileSync("/bin/launchctl", ["dumpstate"], {encoding: "utf8", maxBuffer: 128 * 1024 * 1024}), process.getuid!());
  }
  assert.ok(jobs, "the GUI domain's job blocks match its service count and listing on at least one of three reads");
  assert.ok(jobs.size > 0);
});

test("several bundles refuse on the first conflict in order, from one sweep", async () => {
  const other = "/Users/test/Applications/Other.app";
  const otherBinary = `${other}/Contents/MacOS/Other`;
  // A DIFFERENT respawn job for each bundle, so the refusal names which bundle it came from. With
  // only one bundle conflicting this test could not tell "first conflict in order" from "last".
  const conflicting = () => {
    const f = fixture();
    f.outputs.set("list", "PID\tStatus\tLabel\n-\t0\tcom.example.respawn-main\n-\t0\tcom.example.respawn-other\n");
    f.outputs.set("print gui/501/com.example.respawn-main", `type = Submitted\nprogram = ${binary}\n`);
    f.outputs.set("print gui/501/com.example.respawn-other", `type = Submitted\nprogram = ${otherBinary}\n`);
    return f;
  };
  for (const [order, reported, withheld] of [
    [[bundle, other], /com\.example\.respawn-main/, /com\.example\.respawn-other/],
    [[other, bundle], /com\.example\.respawn-other/, /com\.example\.respawn-main/],
  ] as const) {
    const f = conflicting();
    await assert.rejects(assertSafeAppLaunches([...order], f.ops), (error: unknown) => {
      const message = (error as Error).message;
      assert.match(message, reported, `the first bundle's conflict is the one reported: ${order.join(" then ")}`);
      assert.doesNotMatch(message, withheld, "and the later bundle's is not folded into it");
      return true;
    });
    assert.equal(f.calls.filter((call) => call === "/bin/launchctl dumpstate").length, 1, "one sweep for both");
  }

  // A clean first bundle does not mask a later one's conflict.
  const later = fixture();
  later.outputs.set("list", "PID\tStatus\tLabel\n-\t0\tcom.example.respawn-main\n");
  later.outputs.set("print gui/501/com.example.respawn-main", `type = Submitted\nprogram = ${binary}\n`);
  await assert.rejects(assertSafeAppLaunches([other, bundle], later.ops), /com\.example\.respawn-main/);
  // And a launch with no conflict for any bundle proceeds.
  await assertSafeAppLaunches([other, bundle], fixture().ops);
});

test("an unregistered process is attributed to its own bundle in a combined inspection", async () => {
  // The other conflict kind. `unregistered` is computed per bundle from the same `ps` and
  // LaunchServices reads, so a combined sweep could drop or misattribute it while every
  // launchd-job assertion above still passed.
  const other = "/Users/test/Applications/Other.app";
  const f = fixture();
  // `bundle`'s pid 42 stays a registered Foreground app; `other` gains a running main process
  // that LaunchServices knows nothing about.
  f.outputs.set("ps", `42 1 S ${binary}\n43 42 S ${bundle}/Contents/Frameworks/Helper.app/Contents/MacOS/Helper\n77 1 S ${other}/Contents/MacOS/Other\n`);

  const separately = [await inspectAppLaunch(bundle, f.ops), await inspectAppLaunch(other, f.ops)];
  const together = await inspectAppLaunches([bundle, other], f.ops);
  assert.deepEqual(together, separately, "the same answer as a sweep per bundle");
  assert.deepEqual(together[0], {jobs: [], unregistered: []}, "the registered bundle stays clean");
  assert.deepEqual(together[1], {jobs: [], unregistered: [77]}, "the unregistered process is the other bundle's");

  // And it is a refusal from the combined check, in either order, naming that process.
  for (const order of [[bundle, other], [other, bundle]]) {
    await assert.rejects(assertSafeAppLaunches(order, f.ops), /Mission Control process 77 is not registered/);
  }
});

test("a timed-out probe names which macOS command ran out, and never its arguments", async () => {
  // update.log carried one sentence for six different probes, so a loaded-machine failure could
  // not be attributed. The executable is safe to name; its arguments carry a launchd job label
  // and a bundle path, which this module never prints.
  await assert.rejects(realMacAppOps().run("/bin/sh", ["-c", "sleep 5; echo /Users/secret.app"], 200), (error: unknown) => {
    assert.match((error as Error).message, /within the time limit \(sh\)\./);
    assert.doesNotMatch((error as Error).message, /secret|-c|sleep/);
    return true;
  });
});

test("a real command with no caller deadline is not killed at the old two-second default", async () => {
  // A command slower than the old 2s cap, run through the real ops. Before, this rejected with
  // "within the time limit"; a loaded Mac's `ps` looked exactly like it.
  assert.ok(COMMAND_TIMEOUT_MS > 2_500);
  const result = await realMacAppOps().run("/bin/sh", ["-c", "sleep 2.5; echo done"]);
  assert.deepEqual(result, {code: 0, stdout: "done\n"});
  // Still a bound: a caller's own budget is honored and a hung command is refused.
  await assert.rejects(realMacAppOps().run("/bin/sh", ["-c", "sleep 5"], 200), /within the time limit/);
});

test("a real command reads output past the old 8MB cap, and refuses past its own with a named error", async () => {
  // `launchctl dumpstate` is 6.5MB on a developer Mac and grows with its job count; the old 8MB
  // cap would have made a larger host's dump fail as a "time limit" it never hit.
  const nineMegabytes = 9 * 1024 * 1024;
  const read = await realMacAppOps().run("/bin/sh", ["-c", `head -c ${nineMegabytes} /dev/zero | tr '\\0' x`]);
  assert.equal(read.code, 0);
  assert.equal(read.stdout.length, nineMegabytes);
  // A generous timeout, because the subject is the buffer cap: streaming 129MB through a pipe
  // on a loaded machine can outlast the default budget and report a time limit instead.
  await assert.rejects(
    realMacAppOps().run("/bin/sh", ["-c", `head -c ${129 * 1024 * 1024} /dev/zero | tr '\\0' x`], 120_000),
    {message: "macOS launch state was larger than this inspection reads (sh)."},
  );
});

test("lsregister gets the whole launch budget, not the former five-second cap", async () => {
  // Modeled on the real ops: a command slower than the budget it was handed is killed and
  // rejects; otherwise it answers. Only lsregister is slow here.
  for (const [duration, outcome] of [[7_000, "answers"], [LAUNCH_TIMEOUT_MS + 1, "rejects"]] as const) {
    const f = fixture();
    f.outputs.set("apps", "");
    const budgets: number[] = [];
    const run = f.ops.run;
    f.ops.run = async (command, args, timeout) => {
      if (!command.endsWith("/lsregister")) return run(command, args, timeout);
      budgets.push(timeout ?? -1);
      if (duration > (timeout ?? 0)) throw new Error("Could not inspect macOS launch state within the time limit.");
      return run(command, args, timeout);
    };
    const launched = prepareAppLaunch(bundle, f.ops);
    if (outcome === "answers") await launched;
    else await assert.rejects(launched, /within the time limit/);
    assert.deepEqual(budgets, [LAUNCH_TIMEOUT_MS], `a ${duration}ms lsregister ${outcome}`);
  }
});

test("dormant shell jobs with expanded executables fail closed without disclosing their environment", async (t) => {
  const f = fixture();
  const label = "com.fixture.environment-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, command] of [
    ["environment variable", 'exec "$MISSION_APP"'],
    ["braced variable", 'exec "${MISSION_APP}"'],
    ["direct expanded command", '"$MISSION_APP"'],
    ["environment wrapper", 'sleep 8; exec env MISSION_HOME=/private/state "$MISSION_APP"'],
    ["exec argument zero", 'exec -a "Mission Control" "$MISSION_APP"'],
    ["redirected executable", 'exec 2>/tmp/log "$MISSION_APP"'],
    ["unresolved variable", 'exec "$UNKNOWN_APP"'],
    ["command substitution", 'exec "$(printf %s "$MISSION_APP")"'],
  ]) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n /bin/sh\n -c\n ${command}\n}\nenvironment = {\n MISSION_APP => ${binary}\n TOKEN => private-fixture-secret\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.environment-launcher'/);
      assert.doesNotMatch(message, /MISSION_APP|UNKNOWN_APP|MISSION_HOME|TOKEN|private-fixture-secret|Contents\/MacOS|private\/state/);
      assert.ok(!f.calls.some((call) => call.includes("bootout")));
    });
  }
  for (const command of ['exec /usr/bin/true "$MISSION_APP"', 'exec /usr/bin/true 2>&1 "$MISSION_APP"', "exec '$MISSION_APP'", 'exec \\$MISSION_APP', 'exec -a "$DISPLAY_NAME" /usr/bin/true', '/usr/bin/true # exec "$MISSION_APP"']) {
    f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n /bin/sh\n -c\n ${command}\n}\nenvironment = {\n MISSION_APP => ${binary}\n}\n`);
    assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []}, command);
  }
  f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/node\narguments = {\n /usr/bin/node\n script.mjs\n $MISSION_APP\n}\nenvironment = {\n MISSION_APP => ${binary}\n}\n`);
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []});
});

test("registers the replacement then waits for stale LaunchServices entries to disappear", async () => {
  const f = fixture();
  await assert.rejects(prepareAppLaunch(bundle, f.ops, 1000), /LaunchServices.*old instance/);
  assert.ok(f.calls[0]?.includes("lsregister -f"));
  f.outputs.set("apps", "");
  await prepareAppLaunch(bundle, f.ops, 1000);
});

test("preflight rejects a dormant nested shell launcher without exposing its environment", async (t) => {
  const f = fixture();
  const label = "com.fixture.nested-shell";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const command of ["sh -c 'exec \"$MISSION_APP\"'", "exec /bin/sh -c 'exec \"$MISSION_APP\"'", "env FLAG=1 /bin/zsh -c 'exec \"$MISSION_APP\"'"]) {
    await t.test(command, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n /bin/sh\n -c\n ${command}\n}\nenvironment = {\n MISSION_APP => ${binary}\n TOKEN => private-fixture-secret\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.nested-shell'/);
      assert.doesNotMatch(message, /MISSION_APP|TOKEN|private-fixture-secret|Contents\/MacOS/);
    });
  }
});

test("preflight rejects dormant shell eval without exposing its environment", async (t) => {
  const f = fixture();
  const label = "com.fixture.eval-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const command of [
    "eval 'exec \"$MISSION_APP\"'",
    "command eval 'exec \"$MISSION_APP\"'",
    "builtin eval 'exec \"$MISSION_APP\"'",
  ]) {
    await t.test(command, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n /bin/sh\n -c\n ${command}\n}\nenvironment = {\n MISSION_APP => ${binary}\n TOKEN => private-fixture-secret\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.eval-launcher'/);
      assert.doesNotMatch(message, /MISSION_APP|TOKEN|private-fixture-secret|Contents\/MacOS/);
      assert.ok(!f.calls.some((call) => call.includes("bootout")));
    });
  }
});

test("preflight refuses ambiguous multiline shell source from a dormant job", async (t) => {
  const f = fixture();
  const label = "com.fixture.multiline-shell";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, source] of [
    ["later executable", `/usr/bin/true\nexec "${binary}"`],
    ["later expanded executable", '/usr/bin/true\nexec "$MISSION_APP"'],
    ["comment before executable", `# fixture comment\nexec "${binary}"`],
    ["indented continuation", `/usr/bin/true\n  exec "${binary}"`],
    ["ambiguous positional argument", `/usr/bin/true\n${binary}`],
  ]) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n ${source}\n}\nenvironment = {\n MISSION_APP => ${binary}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.multiline-shell'/);
      assert.doesNotMatch(message, /MISSION_APP|Contents\/MacOS/);
    });
  }
});

test("preflight refuses dormant command substitutions even outside executable positions", async (t) => {
  const f = fixture();
  const label = "com.fixture.command-substitution";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  const substitution = `$("${binary}")`;
  const backticks = '`"$MISSION_APP"`';
  for (const [name, command] of [
    ["quoted argument", `printf %s "${substitution}"`],
    ["unquoted argument", `printf %s ${substitution}`],
    ["assignment", `OUTPUT="${substitution}" /usr/bin/true`],
    ["assignment only", `OUTPUT="${backticks}"`],
    ["backtick argument", `printf %s "${backticks}"`],
    ["unquoted backticks", `printf %s ${backticks}`],
    ["redirect target", `/usr/bin/true >"${substitution}"`],
    ["wrapper option operand", `env -u "${substitution}" /usr/bin/true`],
    ["open app data", `open /Applications/Other.app --args "${substitution}"`],
  ]) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n ${command}\n}\nenvironment = {\n MISSION_APP => ${binary}\n TOKEN => private-fixture-secret\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.command-substitution'/);
      assert.doesNotMatch(message, /MISSION_APP|TOKEN|private-fixture-secret|Contents\/MacOS/);
    });
  }
  for (const command of [
    `printf %s '${substitution}' '${backticks}'`,
    'printf %s "\\$(literal)" "\\`literal\\`"',
    `printf %s "$MISSION_APP" # ${substitution}`,
  ]) {
    f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n ${command}\n}\n`);
    assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []}, "literal text and variable data do not execute commands");
  }
  f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/true\narguments = {\n true\n ${substitution}\n ${backticks}\n}\n`);
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []}, "launchd argv is not shell source");
});

test("preflight refuses dormant jobs that source shell scripts", async (t) => {
  const f = fixture();
  const label = "com.fixture.sourced-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const builtin of [".", "source", "command .", "builtin source"]) {
    await t.test(builtin, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n ${builtin} '/private/fixture-launcher.sh'\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.sourced-launcher'/);
      assert.doesNotMatch(message, /private|fixture-launcher/);
    });
  }
  f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n /usr/bin/true source . '/private/fixture-launcher.sh'\n}\n`);
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []});
});

test("preflight refuses dormant shells with opaque script or stdin sources", async (t) => {
  const f = fixture();
  const label = "com.fixture.shell-script-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, argv] of [
    ["script operand", ["sh", "/private/fixture-respawner.sh"]],
    ["script after flags", ["sh", "-e", "/private/fixture-respawner.sh"]],
    ["script after terminator", ["sh", "--", "/private/fixture-respawner.sh"]],
    ["explicit stdin source", ["sh", "-s"]],
    ["implicit stdin source", ["sh"]],
  ] as const) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n ${argv.join("\n ")}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.shell-script-launcher'/);
      assert.doesNotMatch(message, /private|fixture-respawner/);
    });
  }
  f.outputs.set(`print gui/501/${label}`, `program = /bin/sh\narguments = {\n sh\n -c\n /usr/bin/true\n /private/fixture-respawner.sh\n}\n`);
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [label], unregistered: []}, "printed positional arguments cannot be distinguished from multiline source");
});

test("preflight finds dormant nice jobs that execute the bundle", async (t) => {
  const f = fixture();
  const label = "com.fixture.nice-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, program, argv] of [
    ["default priority", "/usr/bin/nice", ["/usr/bin/nice", binary]],
    ["explicit priority", "/usr/bin/nice", ["/usr/bin/nice", "-n", "5", binary]],
    ["negative priority", "/usr/bin/nice", ["/usr/bin/nice", "-n", "-5", binary]],
    ["attached priority", "/usr/bin/nice", ["/usr/bin/nice", "-n5", binary]],
    ["traditional priority", "/usr/bin/nice", ["/usr/bin/nice", "-5", binary]],
    ["option terminator", "/usr/bin/nice", ["/usr/bin/nice", "--", binary]],
    ["nested wrapper", "/usr/bin/nice", ["/usr/bin/nice", "-n", "5", "/usr/bin/env", "FLAG=1", binary]],
    ["shell command", "/bin/sh", ["/bin/sh", "-c", `exec /usr/bin/nice -n 5 "${binary}"`]],
  ] as const) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = ${program}\narguments = {\n ${argv.join("\n ")}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.nice-launcher'/);
      assert.doesNotMatch(message, /FLAG|Contents\/MacOS/);
      assert.ok(!f.calls.some((call) => call.includes("bootout")));
    });
  }
});

test("preflight refuses dormant env split-string launchers without exposing their source", async (t) => {
  const f = fixture();
  const label = "com.fixture.env-split-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const argv of [
    ["env", "-S", `"${binary}" --private-fixture-secret`],
    ["env", `-S"${binary}" --private-fixture-secret`],
    ["env", "-iS", `"${binary}"`],
    ["env", "-i", "-S", '"${MISSION_APP}"'],
    ["env", "--split-string", `"${binary}"`],
    ["env", `--split-string="${binary}"`],
  ]) {
    await t.test(argv[1]!, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/env\narguments = {\n ${argv.join("\n ")}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.env-split-launcher'/);
      assert.doesNotMatch(message, /MISSION_APP|private-fixture-secret|Contents\/MacOS/);
    });
  }
  f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/env\narguments = {\n env\n -uMISSION_APP\n /usr/bin/true\n -S\n "${binary}"\n}\n`);
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []}, "split flags passed as data to a fixed utility are not executable source");
});

test("preflight finds dormant arch jobs that execute the bundle", async (t) => {
  const f = fixture();
  const label = "com.fixture.arch-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, program, argv] of [
    ["architecture flag", "/usr/bin/arch", ["arch", "-arm64", binary]],
    ["architecture operand", "/usr/bin/arch", ["arch", "-arch", "arm64", binary]],
    ["environment options", "/usr/bin/arch", ["arch", "-c", "-d", "MISSION_HOME", "-e", "FLAG=private-fixture-secret", "-arm64", binary]],
    ["wrapped utility", "/usr/bin/arch", ["arch", "-arm64", "/usr/bin/nice", "-n", "5", binary]],
    ["shell command", "/bin/sh", ["sh", "-c", `exec /usr/bin/arch -arm64 "${binary}"`]],
  ] as const) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = ${program}\narguments = {\n ${argv.join("\n ")}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.arch-launcher'/);
      assert.doesNotMatch(message, /MISSION_HOME|FLAG|private-fixture-secret|Contents\/MacOS/);
      assert.ok(!f.calls.some((call) => call.includes("bootout")));
    });
  }
  for (const argv of [
    ["arch", "-arm64", "/usr/bin/true", binary],
    ["arch", "-e", `MISSION_APP=${binary}`, "-arm64", "/usr/bin/true"],
  ]) {
    f.outputs.set(`print gui/501/${label}`, `program = /usr/bin/arch\narguments = {\n ${argv.join("\n ")}\n}\n`);
    assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []}, "data operands do not execute the app");
  }
});

test("preflight finds dormant open jobs that launch the bundle through LaunchServices", async (t) => {
  const root = await tempDirAsync("mission-open-launcher-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const app = join(root, "Mission Control.app");
  const alias = join(root, "app alias");
  await mkdir(app);
  await symlink(app, alias);
  const f = fixture();
  const label = "com.fixture.open-launcher";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, program, argv] of [
    ["bundle target", "/usr/bin/open", ["/usr/bin/open", app]],
    ["hidden background launch", "/usr/bin/open", ["/usr/bin/open", "-g", "-j", app]],
    ["new instance with arguments", "/usr/bin/open", ["/usr/bin/open", "-n", app, "--args", "--fixture"]],
    ["application path", "/usr/bin/open", ["/usr/bin/open", "-a", app]],
    ["application name", "/usr/bin/open", ["/usr/bin/open", "-a", "Mission Control"]],
    ["bundle identifier", "/usr/bin/open", ["/usr/bin/open", "-b", "com.mission-control.app"]],
    ["combined options", "/usr/bin/open", ["/usr/bin/open", "-gja", app]],
    ["option terminator", "/usr/bin/open", ["/usr/bin/open", "--", app]],
    ["bundle symlink", "/usr/bin/open", ["/usr/bin/open", alias]],
    ["file URL", "/usr/bin/open", ["/usr/bin/open", pathToFileURL(app).href]],
    ["shell command", "/bin/sh", ["/bin/sh", "-c", `exec open "${app}"`]],
    ["expanded shell target", "/bin/sh", ["/bin/sh", "-c", 'open "$MISSION_APP"']],
    ["redirected shell command", "/bin/sh", ["/bin/sh", "-c", `open 2>/tmp/fixture-log "${app}"`]],
    ["wrapped open", "/usr/bin/nice", ["/usr/bin/nice", "-n", "5", "/usr/bin/open", app]],
  ] as const) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = ${program}\narguments = {\n ${argv.join("\n ")}\n}\nenvironment = {\n MISSION_APP => ${app}\n TOKEN => private-fixture-secret\n}\n`);
      const conflicts = await inspectAppLaunch(app, f.ops);
      assert.deepEqual(conflicts, {jobs: [label], unregistered: []});
      const message = launchConflictMessage(conflicts, 501)!;
      assert.match(message, /launchctl bootout 'gui\/501\/com.fixture.open-launcher'/);
      assert.doesNotMatch(message, /MISSION_APP|TOKEN|private-fixture-secret/);
      assert.ok(!f.calls.some((call) => call.includes("bootout")));
    });
  }
});

test("preflight allows a fixed executable whose arguments only contain app paths as data", async (t) => {
  const f = fixture();
  const label = "com.fixture.literal-data";
  f.outputs.set("apps", "");
  f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${label}\n`);
  for (const [name, program, argv] of [
    ["direct data", "/usr/bin/true", ["/usr/bin/true", binary]],
    ["argv zero is data when Program is specified", "/usr/bin/true", [binary]],
    ["shell names are data", "/usr/bin/true", ["/usr/bin/true", "/bin/sh", "-c", `exec "${binary}"`]],
    ["wrapper arguments", "/usr/bin/env", ["/usr/bin/env", "FLAG=1", "/usr/bin/true", binary]],
    ["shell data", "/bin/sh", ["/bin/sh", "-c", `/usr/bin/true "${binary}"`]],
    ["eval is data", "/usr/bin/true", ["/usr/bin/true", "eval", `exec "${binary}"`]],
    ["eval is shell data", "/bin/sh", ["/bin/sh", "-c", "/usr/bin/true eval 'exec \"$MISSION_APP\"'"]],
    ["eval is a display name", "/bin/sh", ["/bin/sh", "-c", "exec -a eval /usr/bin/true"]],
    ["eval is a comment", "/bin/sh", ["/bin/sh", "-c", "/usr/bin/true # eval 'exec \"$MISSION_APP\"'"]],
    ["nice is data", "/usr/bin/true", ["/usr/bin/true", "/usr/bin/nice", binary]],
    ["nice utility receives data", "/usr/bin/nice", ["/usr/bin/nice", "-n", "5", "/usr/bin/true", binary]],
    ["open is data", "/usr/bin/true", ["/usr/bin/true", "/usr/bin/open", bundle]],
    ["open another app", "/usr/bin/open", ["/usr/bin/open", "/Applications/Other.app"]],
    ["reveal in Finder", "/usr/bin/open", ["/usr/bin/open", "-R", bundle]],
    ["selected app receives data", "/usr/bin/open", ["/usr/bin/open", "-a", "/Applications/Other.app", bundle]],
    ["selected identifier receives data", "/usr/bin/open", ["/usr/bin/open", "-b", "com.fixture.other", bundle]],
    ["app arguments are data", "/usr/bin/open", ["/usr/bin/open", "-a", "/Applications/Other.app", "--args", bundle, "-b", "com.mission-control.app"]],
    ["open environment and I/O paths are data", "/usr/bin/open", ["/usr/bin/open", "--env", `MISSION_APP=${bundle}`, "--stdout", bundle, "--stderr", bundle, "--stdin", bundle, "/Applications/Other.app"]],
    ["open with editor", "/usr/bin/open", ["/usr/bin/open", "-e", bundle]],
    ["later shell data", "/bin/sh", ["/bin/sh", "-c", `open /Applications/Other.app; /usr/bin/true "${bundle}"`]],
    ["shell redirect is data", "/bin/sh", ["/bin/sh", "-c", `open /Applications/Other.app 2>"${bundle}"`]],
  ] as const) {
    await t.test(name, async () => {
      f.outputs.set(`print gui/501/${label}`, `program = ${program}\narguments = {\n ${argv.join("\n ")}\n}\n`);
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [], unregistered: []});
      assert.equal(launchConflictMessage(conflicts, 501), null);
    });
  }
});

test("launch proof needs matching bundle, Foreground registration, running pid and renderer acknowledgment", async () => {
  const f = fixture();
  const nonce = "a".repeat(32);
  await verifyAppLaunch(bundle, nonce, f.ops, 1000);
  for (const apps of ["", registration(99), registration(42, "BackgroundOnly"), registration().replace(bundle, "/other.app")]) {
    f.outputs.set("apps", apps);
    await assert.rejects(verifyAppLaunch(bundle, nonce, f.ops, 1000), /LaunchServices.*verified/);
  }
  f.outputs.set("apps", registration());
  f.outputs.set("ps", `42 1 T ${binary}\n`);
  await assert.rejects(verifyAppLaunch(bundle, nonce, f.ops, 1000), /verified/);
  f.outputs.set("ps", `42 1 S ${binary}\n`);
  f.ops.readAck = () => null;
  await assert.rejects(verifyAppLaunch(bundle, nonce, f.ops, 1000), /verified/);
});

test("launch verification times out for stuck and exited process states despite valid registration and acknowledgment", async (t) => {
  for (const state of ["U", "Z", "X", "U+"]) {
    await t.test(`process state ${state}`, async () => {
      const f = fixture();
      const nonce = "a".repeat(32);
      f.outputs.set("ps", `42 1 ${state} ${binary}\n`);
      await assert.rejects(verifyAppLaunch(bundle, nonce, f.ops, 1000), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(`LaunchServices launch could not be verified (registered=true; process=${state}; renderer=true)`));
        return true;
      });
      assert.equal(f.ops.now(), 1000, "unhealthy process must remain unverified through the bounded wait");
      f.outputs.set("ps", `42 1 S ${binary}\n`);
      await verifyAppLaunch(bundle, nonce, f.ops, 1000);
      assert.equal(f.ops.now(), 1000, "the same launch proof succeeds immediately when the process is healthy");
    });
  }
});

test("unreadable host inventory fails closed without echoing command output", async () => {
  const f = fixture();
  f.ops.run = async () => ({code: 1, stdout: "secret"});
  await assert.rejects(inspectAppLaunch(bundle, f.ops), /Could not inspect/);
});

test("on the dump path, the last job's own print skips a vanished job and refuses any other failure", async (t) => {
  // The dump path re-reads the run's last GUI job with `launchctl print`; that read keeps the
  // fallback's rules - 113 is a job that left mid-read, anything else refuses - and neither
  // outcome discards or re-sweeps what the dump already answered for the other jobs.
  for (const code of [113, 1]) {
    await t.test(`launchctl print exit ${code}`, async () => {
      const f = fixture();
      const respawner = "com.example.respawner";
      const last = "com.fixture.vanishing";
      f.outputs.set("list", `PID\tStatus\tLabel\n-\t0\t${respawner}\n-\t0\t${last}\n`);
      f.outputs.set(`print gui/501/${respawner}`, `type = Submitted\nprogram = ${binary}\n`);
      f.outputs.set(`print gui/501/${last}`, "type = Submitted\nprogram = /bin/true\n");
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => {
        const result = await run(command, args, timeout);
        return args[0] === "print" ? {code, stdout: "private-fixture-secret"} : result;
      };
      assert.deepEqual([...parseGuiJobs(dumpOf(new Map([[respawner, ""], [last, ""]])), 501)!.keys()].at(-1), last,
        "the fixture's last job in dump order is the one re-printed");
      if (code === 113) {
        assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [respawner], unregistered: []},
          "the vanished job is skipped, and the dump's own answer for the other job stands");
      } else {
        await assert.rejects(inspectAppLaunch(bundle, f.ops), {
          message: "Could not inspect a GUI launchd job. Check launchctl before retrying.",
        });
      }
      assert.deepEqual(f.calls, [
        "/usr/bin/lsappinfo list", "/bin/ps -axww -o pid=,ppid=,stat=,comm=", "/bin/launchctl dumpstate",
        `/bin/launchctl print gui/501/${last}`,
      ], "one print, of the last job only, and no fallback sweep");
    });
  }
});

test("preflight skips a vanished GUI job but refuses other launchctl print failures", async (t) => {
  for (const code of [113, 1]) {
    await t.test(`launchctl print exit ${code}`, async () => {
      const f = fixture();
      f.state.dump = false;
      f.outputs.set("list", "PID\tStatus\tLabel\n-\t0\tcom.fixture.unreadable\n");
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => {
        const result = await run(command, args, timeout);
        return args[0] === "print" ? {code, stdout: "private-fixture-secret"} : result;
      };
      if (code === 113) assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []});
      else await assert.rejects(inspectAppLaunch(bundle, f.ops), {
        message: "Could not inspect a GUI launchd job. Check launchctl before retrying.",
      });
      assert.deepEqual(f.calls, [
        "/usr/bin/lsappinfo list", "/bin/ps -axww -o pid=,ppid=,stat=,comm=", "/bin/launchctl dumpstate",
        "/bin/launchctl list", "/bin/launchctl print gui/501/com.fixture.unreadable",
      ]);
    });
  }
});

test("launch proof rejects stale or mismatched acknowledgment fields", async (t) => {
  const nonce = "a".repeat(32);
  const ack = {nonce, bundle, pid: 42, identity: "start-42"};
  for (const changed of [{nonce: "b".repeat(32)}, {bundle: "/other.app"}, {pid: 99}, {identity: "previous-start-42"}, {identity: ""}]) {
    await t.test(JSON.stringify(changed), async () => {
      const f = fixture();
      f.ops.readAck = () => ({...ack, ...changed});
      await assert.rejects(verifyAppLaunch(bundle, nonce, f.ops, 1000), /LaunchServices launch could not be verified/);
      f.ops.readAck = () => ack;
      await verifyAppLaunch(bundle, nonce, f.ops, 1000);
    });
  }
});

test("launch proof accepts an acknowledgment of the same bundle through a symlink", async (t) => {
  const root = await tempDirAsync("mission-launch-ack-alias-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const app = join(root, "Mission Control.app");
  const alias = join(root, "Alias.app");
  await mkdir(join(app, "Contents", "MacOS"), {recursive: true});
  await writeFile(join(app, "Contents", "MacOS", "Mission Control"), "fixture");
  await symlink(app, alias);
  const f = fixture();
  f.outputs.set("apps", registration().replaceAll(bundle, app));
  f.outputs.set("ps", `42 1 S ${app}/Contents/MacOS/Mission Control\n`);
  f.ops.readAck = () => ({nonce: "a".repeat(32), bundle: alias, pid: 42, identity: "start-42"});
  await verifyAppLaunch(app, "a".repeat(32), f.ops, 1000);
  f.ops.readAck = () => ({nonce: "a".repeat(32), bundle: `${root}/Other.app`, pid: 42, identity: "start-42"});
  await assert.rejects(verifyAppLaunch(app, "a".repeat(32), f.ops, 1000), /could not be verified/);
});


test("job argument matching accepts shell-escaped bundle paths but ignores mere environment mentions", () => {
  assert.equal(jobLaunchesBundle(`program = /bin/sh\narguments = {\n /bin/sh\n -c\n exec ${binary.replaceAll(" ", "\\ ")}\n}\n`, bundle), true);
  assert.equal(jobLaunchesBundle(`program = /usr/bin/node\nenvironment = {\n OLD_APP => ${binary}\n}\n`, bundle), false);
});

test("retry cleanup refuses an unowned main process and rechecks identity before signalling", async () => {
  const f = fixture();
  const nonce = "a".repeat(32);
  const originalRun = f.ops.run;
  f.ops.run = async (command, args, timeout) => args.includes("args=")
    ? {code: 0, stdout: `${binary} --unrelated`} : originalRun(command, args, timeout);
  await assert.rejects(stopAttemptLaunch(bundle, nonce, f.ops), /outside this update attempt/);
  f.ops.run = async (command, args, timeout) => args.includes("args=")
    ? {code: 0, stdout: `${binary} --mission-update-launch ${nonce}`} : originalRun(command, args, timeout);
  const signals: string[] = [];
  f.ops.kill = (pid, signal) => {
    signals.push(`${pid}:${signal}`);
    f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  };
  await stopAttemptLaunch(bundle, nonce, f.ops);
  assert.deepEqual(signals, ["42:SIGTERM"]);
  f.outputs.set("ps", `42 1 S ${binary}\n`);
  let reads = 0;
  f.ops.identity = () => {
    if (++reads === 1) return "original";
    f.outputs.set("ps", "1 0 S /sbin/launchd\n");
    return "reused";
  };
  await stopAttemptLaunch(bundle, nonce, f.ops);
  assert.deepEqual(signals, ["42:SIGTERM"]);
});

test("retry cleanup escalates after its bounded TERM wait only for the same process identity", async (t) => {
  for (const reused of [false, true]) {
    await t.test(reused ? "PID reused after SIGTERM" : "owned process ignores SIGTERM", async () => {
      const f = fixture();
      const nonce = "a".repeat(32);
      f.outputs.set("ps", `42 1 S ${binary}\n`);
      const run = f.ops.run;
      f.ops.run = async (command, args, timeout) => args.includes("args=")
        ? {code: 0, stdout: `${binary} --mission-update-launch ${nonce}`} : run(command, args, timeout);
      const signals: Array<{pid: number; signal: string; at: number}> = [];
      const identityChecks: number[] = [];
      f.ops.identity = () => {
        identityChecks.push(f.ops.now());
        return reused && f.ops.now() >= 5000 ? "new-process" : "start-42";
      };
      f.ops.kill = (pid, signal) => {
        signals.push({pid, signal, at: f.ops.now()});
        if (signal === "SIGKILL") {
          assert.equal(identityChecks.at(-1), f.ops.now(), "recheck identity at escalation");
          f.outputs.set("ps", "1 0 S /sbin/launchd\n");
        }
      };
      if (reused) {
        await assert.rejects(stopAttemptLaunch(bundle, nonce, f.ops), /bundle processes did not exit: pid 42 \(the Mission Control app is still running\)/);
        assert.deepEqual(signals, [{pid: 42, signal: "SIGTERM", at: 0}]);
        assert.equal(f.ops.now(), 10_000);
      } else {
        await stopAttemptLaunch(bundle, nonce, f.ops);
        assert.deepEqual(signals, [{pid: 42, signal: "SIGTERM", at: 0}, {pid: 42, signal: "SIGKILL", at: 5000}]);
      }
      assert.equal(identityChecks.at(-1), 5000);
    });
  }
});

test('bundle-exit diagnostics identify the executable and parent without exposing argv', async () => {
  const bundle = '/fixture/Mission Control.app';
  const executable = `${bundle}/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper`;
  const ops = {
    now: () => 0, sleep: async () => {},
    run: async () => ({code: 0, stdout: `39896 1 S ${executable}\n`}),
  } as unknown as MacAppOps;
  const waiting: string[] = [];
  await assert.rejects(waitForBundleExit(bundle, ops, 0, (message) => waiting.push(message)), (error: Error) => {
    assert.match(error.message, /39896/);
    assert.match(error.message, /Mission Control Helper whose parent already exited/);
    const message = waiting[0];
    assert.ok(message);
    assert.ok(message.includes(executable));
    assert.match(message, /39896.*parent 1/);
    return true;
  });
});


type ArgumentRecord = {argv: string[]; env: string[]} | null;
/**
 * Answers `ops.processArguments` from per-pid kernel records, entry by entry as the addon
 * returns them: a pid absent from the table has exited, and a null record is unreadable.
 * Returns the pids read, in order.
 */
function argumentRecords(f: ReturnType<typeof fixture>, processes: Map<number, ArgumentRecord>) {
  const reads: number[] = [];
  f.ops.processArguments = (pid) => {
    reads.push(pid);
    return processes.has(pid) ? processes.get(pid)! : undefined;
  };
  return reads;
}
/** Answers the bundle-exit and retry paths' own one-pid `ps -o args=` reads from the same table. */
function argsReads(f: ReturnType<typeof fixture>, processes: Map<number, ArgumentRecord>) {
  const run = f.ops.run;
  f.ops.run = async (command, args, timeout) => command === "/bin/ps" && args.includes("args=")
    ? {code: 0, stdout: `${processes.get(Number(args[args.indexOf("-p") + 1]))?.argv.join(" ") ?? ""}\n`}
    : run(command, args, timeout);
}

const mcpServer = `${bundle}/Contents/Resources/app/dist/mcp/server.mjs`;
const hookScript = `${bundle}/Contents/Resources/app/dist/satellites/hook.mjs`;
const helperBinary = `${bundle}/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper`;
/** The `ps` snapshot when a terminal `claude` (pid 24941) runs our MCP server and a hook on the main binary. */
const terminalSatellites = `42 1 S ${binary}\n24941 24900 S /opt/homebrew/bin/claude\n25186 24941 S ${binary}\n25190 24941 S ${binary}\n`;
const satelliteRecords = () => new Map<number, ArgumentRecord>([
  [42, {argv: [binary], env: ["HOME=/Users/test"]}],
  [25186, {argv: [binary, mcpServer], env: ["HOME=/Users/test", "MISSION_TOKEN=secret-bearer", "ELECTRON_RUN_AS_NODE=1"]}],
  [25190, {argv: [binary, hookScript, "PreToolUse"], env: ["ELECTRON_RUN_AS_NODE=1", "HOME=/Users/test"]}],
]);

test("an MCP server or hook a terminal session runs on the main binary as Node is not a launch conflict", async () => {
  const f = fixture();
  f.outputs.set("ps", terminalSatellites);
  argumentRecords(f, satelliteRecords());
  // The reported refusal named pid 25186, the MCP server, as an unregistered Foreground instance.
  assert.deepEqual(await inspectAppLaunch(bundle, f.ops), {jobs: [], unregistered: []});
  await assertSafeAppLaunch(bundle, f.ops);
});

test("a second GUI instance LaunchServices has not registered is still refused beside Node-mode satellites", async (t) => {
  for (const [name, argv, env] of [
    ["a plain second instance", [binary], ["HOME=/Users/test"]],
    ["an instance whose arguments merely name the flag", [binary, "ELECTRON_RUN_AS_NODE=1"], ["HOME=/Users/test"]],
    ["an instance whose arguments name a satellite script", [binary, mcpServer], ["HOME=/Users/test"]],
    ["an instance whose flag is empty", [binary], ["ELECTRON_RUN_AS_NODE=", "HOME=/Users/test"]],
    // `ps -E` prints this exactly like a real flag: "... NOTE=x ELECTRON_RUN_AS_NODE=1 HOME=...".
    ["an instance with another variable whose value contains the flag", [binary], ["NOTE=x ELECTRON_RUN_AS_NODE=1", "HOME=/Users/test"]],
    ["an instance whose variable name merely starts with the flag", [binary], ["ELECTRON_RUN_AS_NODE_EXTRA=1"]],
    // Electron reads the flag with getenv, which answers with the first entry of that name.
    ["an instance whose first flag entry is empty", [binary], ["ELECTRON_RUN_AS_NODE=", "ELECTRON_RUN_AS_NODE=1"]],
  ] as const) {
    await t.test(name, async () => {
      const f = fixture();
      f.outputs.set("ps", `${terminalSatellites}77 1 S ${binary}\n`);
      argumentRecords(f, new Map([...satelliteRecords(), [77, {argv: [...argv], env: [...env]}]]));
      const conflicts = await inspectAppLaunch(bundle, f.ops);
      assert.deepEqual(conflicts, {jobs: [], unregistered: [77]});
      assert.equal(launchConflictMessage(conflicts, 501), "Mission Control process 77 is not registered as a Foreground app in LaunchServices. Quit that instance after removing any respawn job, then open Mission Control from Finder or the Dock.\nNo launchd job was removed. Retry the update after resolving this launch conflict.");
      await assert.rejects(assertSafeAppLaunch(bundle, f.ops), /process 77 is not registered as a Foreground app/);
    });
  }
});

test("a Node-mode process that LaunchServices registered in any role is still treated as an app", async () => {
  const f = fixture();
  f.outputs.set("ps", terminalSatellites);
  f.outputs.set("apps", registration() + registration(25186, "BackgroundOnly").replace("1)", "2)"));
  const reads = argumentRecords(f, satelliteRecords());
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, [25186]);
  assert.ok(!reads.includes(25186), "a registered process's arguments are never read");
});

test("an unreadable argument record fails closed", async (t) => {
  await t.test("the kernel will not describe the process", async () => {
    const f = fixture();
    f.outputs.set("ps", terminalSatellites);
    argumentRecords(f, new Map([...satelliteRecords(), [25186, null]]));
    assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, [25186]);
  });
  await t.test("the read fails outright", async () => {
    const f = fixture();
    f.outputs.set("ps", terminalSatellites);
    f.ops.processArguments = () => { throw new Error("the kernel returned a truncated argument record"); };
    await assert.rejects(inspectAppLaunch(bundle, f.ops), /truncated argument record/);
  });
  await t.test("ops that cannot read arguments at all", async () => {
    const f = fixture();
    f.outputs.set("ps", terminalSatellites);
    delete f.ops.processArguments;
    assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, [25186, 25190]);
  });
});

test("a hook that exits between the snapshot and its argument read is not a conflict", async () => {
  const f = fixture();
  f.outputs.set("ps", terminalSatellites);
  const records = satelliteRecords();
  records.delete(25190);
  argumentRecords(f, records);
  assert.deepEqual((await inspectAppLaunch(bundle, f.ops)).unregistered, []);
});

test("arguments are read once per pid per inspection, only for unregistered main processes, and spawn nothing", async () => {
  const f = fixture();
  f.outputs.set("ps", terminalSatellites);
  const reads = argumentRecords(f, satelliteRecords());
  await inspectAppLaunches([bundle, bundle], f.ops);
  assert.deepEqual(reads, [25186, 25190], "one read per candidate, shared by every bundle");
  assert.ok(!f.calls.some((call) => call.includes(" -p ")), "no per-process ps probe");
  const clean = fixture();
  const none = argumentRecords(clean, satelliteRecords());
  await inspectAppLaunch(bundle, clean.ops);
  assert.deepEqual(none, [], "a Mac running only the registered app pays no extra read");
});

test("the bundle swap does not wait on a terminal session's Node-mode satellites, on either binary", async () => {
  const f = fixture();
  f.outputs.set("ps", `24941 24900 S /opt/homebrew/bin/claude\n25186 24941 S ${binary}\n25187 24941 S ${helperBinary}\n25190 24941 S ${binary}\n`);
  const records = satelliteRecords();
  records.set(25187, {argv: [helperBinary, mcpServer], env: ["ELECTRON_RUN_AS_NODE=1"]});
  argumentRecords(f, records);
  const waiting: string[] = [];
  await waitForBundleExit(bundle, f.ops, 1000, (message) => waiting.push(message));
  assert.deepEqual(waiting, [], "nothing was waited on");
});

test("an owned Node-mode satellite is still waited on and signalled through its ownership record", async () => {
  // A dispatched session's own MCP server: Mission Control owns it, so the operator exemption
  // does not apply and it is cleaned up exactly like any other owned work.
  const f = fixture();
  let running = `25186 24941 S ${binary}\n`;
  f.outputs.set("ps", running);
  argumentRecords(f, satelliteRecords());
  const owners = [{pid: 25186, fingerprint: createHash("sha256").update("start-42").digest("hex"), group: false, work: "Mission Control session s-1"}];
  const signals: string[] = [];
  f.ops.kill = (pid, signal) => {
    signals.push(`${pid}:${signal}`);
    running = "";
    f.outputs.set("ps", "1 0 S /sbin/launchd\n");
  };
  const waiting: string[] = [];
  await waitForBundleExit(bundle, f.ops, 30_000, (message) => waiting.push(message), owners);
  assert.match(waiting[0] ?? "", /25186 .*Mission Control session s-1/, "the owned satellite was waited on");
  assert.deepEqual(signals, ["25186:SIGTERM"], "and stopped through its ownership record");
  assert.equal(running, "");
});

test("the bundle swap still waits on Node-mode work it cannot vouch for, and names it as Node, not as the app", async () => {
  const f = fixture();
  f.outputs.set("ps", `24941 24900 S /opt/homebrew/bin/claude\n25186 24941 S ${binary}\n25188 24941 S ${binary}\n25189 1 S ${helperBinary}\n25191 24941 S ${binary}\n`);
  const records = satelliteRecords();
  records.set(25188, {argv: [binary, "/Users/test/tools/other-script.mjs"], env: ["ELECTRON_RUN_AS_NODE=1", "TOKEN=secret"]});
  records.set(25189, {argv: [helperBinary, "-e", `// ${CHECK_SUPERVISOR_MARKER}`], env: ["ELECTRON_RUN_AS_NODE=1"]});
  // A satellite path that is only a later argument is data to another script, not the satellite.
  records.set(25191, {argv: [binary, "/Users/test/tools/wrap.mjs", mcpServer], env: ["ELECTRON_RUN_AS_NODE=1"]});
  argumentRecords(f, records);
  argsReads(f, records);
  const error = await waitForBundleExit(bundle, f.ops, 1000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.doesNotMatch(error.message, /25186/, "the MCP server is not waited on");
  assert.match(error.message, /pid 25188 \(a script claude runs on Mission Control's bundled Node is still running\)/);
  assert.match(error.message, /pid 25189 \(a workflow check whose parent already exited is still running\)/);
  assert.match(error.message, /pid 25191 \(a script claude runs on Mission Control's bundled Node is still running\)/);
  assert.doesNotMatch(error.message, /the Mission Control app is still running|other-script|wrap\.mjs|server\.mjs|secret|\/Users\//);
});

test("a retried launch is not blocked by a terminal session's MCP server on the main binary", async () => {
  const f = fixture();
  const nonce = "a".repeat(32);
  let running = `42 1 S ${binary}\n24941 24900 S /opt/homebrew/bin/claude\n25186 24941 S ${binary}\n`;
  f.outputs.set("ps", running);
  const records = satelliteRecords();
  records.set(42, {argv: [binary, "--mission-update-launch", nonce], env: ["HOME=/Users/test"]});
  argumentRecords(f, records);
  argsReads(f, records);
  const signals: number[] = [];
  f.ops.kill = (pid) => {
    signals.push(pid);
    running = running.replace(`42 1 S ${binary}\n`, "");
    f.outputs.set("ps", running);
  };
  await stopAttemptLaunch(bundle, nonce, f.ops);
  assert.deepEqual(signals, [42], "only this attempt's launch was signalled; the MCP server was left alone");
});

test("retry cleanup skips a main process that exited after the snapshot, but not one it cannot read", async (t) => {
  const nonce = "a".repeat(32);
  const setup = (gone: ArgumentRecord | undefined) => {
    const f = fixture();
    let running = `42 1 S ${binary}\n77 1 S ${binary}\n`;
    f.outputs.set("ps", running);
    const records = new Map<number, ArgumentRecord>([[42, {argv: [binary, "--mission-update-launch", nonce], env: []}]]);
    if (gone !== undefined) records.set(77, gone);
    argumentRecords(f, records);
    const run = f.ops.run;
    // `ps -p 77` finds nothing once 77 has exited, which `read` reports as an inspection failure.
    f.ops.run = async (command, args, timeout) => command === "/bin/ps" && args.includes("args=")
      ? (args.includes("77") ? {code: 1, stdout: ""} : {code: 0, stdout: `${binary} --mission-update-launch ${nonce}\n`})
      : run(command, args, timeout);
    const signals: number[] = [];
    f.ops.kill = (pid) => {
      signals.push(pid);
      running = "";
      f.outputs.set("ps", "1 0 S /sbin/launchd\n");
    };
    return {f, signals};
  };
  await t.test("exited: the kernel no longer has its record", async () => {
    const {f, signals} = setup(undefined);
    await stopAttemptLaunch(bundle, nonce, f.ops);
    assert.deepEqual(signals, [42], "the retry proceeds and signals only this attempt's launch");
  });
  await t.test("alive but unreadable: still refused, nothing signalled", async () => {
    const {f, signals} = setup(null);
    await assert.rejects(stopAttemptLaunch(bundle, nonce, f.ops), /Could not inspect macOS launch state/);
    assert.deepEqual(signals, []);
  });
});

test("on this Mac, the real kernel record tells a Node-mode satellite from unregistered instances of the same binary", {skip: process.platform !== "darwin"}, async (t) => {
  // A disposable bundle whose main binary is this Node: it runs a script whether or not the flag
  // is set, which is exactly what makes the environment, not the arguments, the only evidence.
  const root = await tempDirAsync("mission-node-mode-");
  const app = join(root, "Mission Control.app");
  const executable = join(app, "Contents", "MacOS", "Mission Control");
  const server = join(app, "Contents", "Resources", "app", "dist", "mcp", "server.mjs");
  await mkdir(join(app, "Contents", "MacOS"), {recursive: true});
  await mkdir(join(app, "Contents", "Resources", "app", "dist", "mcp"), {recursive: true});
  // Give the fixture its own executable inode and preserve Node's relative library lookup.
  // Homebrew Node 26 loads ../lib/libnode.*.dylib; relocating only its executable aborts
  // before the script runs, leaving ps to report a zombie rather than a live bundle path.
  await copyFile(process.execPath, executable);
  await symlink(join(dirname(process.execPath), "..", "lib"), join(app, "Contents", "lib"), "dir");
  await writeFile(server, 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);\n');
  const start = (env: NodeJS.ProcessEnv) => spawn(executable, [server], {env, stdio: ["ignore", "pipe", "ignore"]});
  const base = {...process.env};
  delete base.ELECTRON_RUN_AS_NODE;
  const satellite = start({...base, ELECTRON_RUN_AS_NODE: "1"});
  const instance = start(base);
  // What `ps -E` prints exactly like a real flag. The kernel record keeps it inside NOTE.
  const disguised = start({...base, NOTE: "x ELECTRON_RUN_AS_NODE=1"});
  t.after(async () => {
    satellite.kill("SIGKILL");
    instance.kill("SIGKILL");
    disguised.kill("SIGKILL");
    await rm(root, {recursive: true, force: true});
  });
  // A pid in ps alone can still be a child that failed during exec. Inspect only after
  // every fixture reaches the script, and fail promptly if the relocated runtime cannot start.
  await Promise.all([instance, satellite, disguised].map((child) => new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`fixture runtime exited before ready: ${code ?? signal}`)));
    child.stdout!.once("data", () => resolve());
  })));
  const ops = realMacAppOps();
  const running = async () => parseAppProcesses((await ops.run("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,comm="])).stdout).map((row) => row.pid);
  for (let tries = 0; ; tries++) {
    const pids = await running();
    if ([instance, satellite, disguised].every((child) => pids.includes(child.pid!))) break;
    assert.ok(tries < 100, "every fixture process started");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual((await inspectAppLaunch(app, ops)).unregistered.sort(), [instance.pid, disguised.pid].sort(),
    "both instances without a real flag are refused, the disguised one included");
  for (const child of [instance, disguised]) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  }
  assert.deepEqual(await inspectAppLaunch(app, ops), {jobs: [], unregistered: []});
  await waitForBundleExit(app, ops, 2000);
  assert.equal(satellite.exitCode, null, "the satellite was neither waited on nor signalled");
});

test("the state-lock addon reads a process's argv and environment as separate entries", async (t) => {
  const binding = createRequire(import.meta.url)(stateLockAddon) as {processArguments(pid: number): {argv: string[]; env: string[]} | null | undefined};
  assert.throws(() => binding.processArguments(0), TypeError);
  if (process.platform !== "darwin") {
    assert.throws(() => binding.processArguments(process.pid), {code: "ENOTSUP"});
    return;
  }
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", "two words"], {env: {NOTE: "x ELECTRON_RUN_AS_NODE=1", EMPTY: ""}, stdio: "ignore"});
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => child.once("spawn", resolve));
  const record = binding.processArguments(child.pid!);
  assert.ok(record, "the running child has a readable kernel argument record");
  assert.deepEqual(record.argv, [process.execPath, "-e", "setTimeout(() => {}, 10000)", "two words"]);
  // KERN_PROCARGS2's string area can include Apple's startup metadata after the supplied
  // environment (kern_exec.c's exec_add_apple_strings). It provides argc, not an env count,
  // so assert our exact entries without assuming nothing follows them in the kernel record.
  assert.deepEqual(record.env.slice(0, 2), ["NOTE=x ELECTRON_RUN_AS_NODE=1", "EMPTY="]);
  assert.equal(record.env.find((entry) => entry.startsWith("ELECTRON_RUN_AS_NODE=")), undefined,
    "flag-looking text inside NOTE must not become a standalone environment entry");
  assert.equal(binding.processArguments(1), null, "launchd exists but is not described to this user");
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  assert.equal(binding.processArguments(child.pid!), undefined, "a reaped pid reads as gone");
});

test("a bundle wait held by the background service names its two launchd jobs and how to clear them", async () => {
  const f = fixture();
  // The reported failure: launchd (pid 1) runs both service jobs on the main binary as Node.
  f.outputs.set("ps", `67225 1 S ${binary}\n75939 1 R ${binary}\n`);
  const marker = ["ELECTRON_RUN_AS_NODE=1", "MISSION_BACKGROUND_SERVICE=1", "MISSION_TOKEN=secret-bearer"];
  const records = new Map<number, ArgumentRecord>([
    [67225, {argv: [binary, `${bundle}/Contents/Resources/app/dist/server/foreman-worker.mjs`], env: marker}],
    [75939, {argv: [binary, `${bundle}/Contents/Resources/app/dist/server/index.mjs`], env: marker}],
  ]);
  argumentRecords(f, records);
  argsReads(f, records);
  const waiting: string[] = [];
  const error = await waitForBundleExit(bundle, f.ops, 1000, (message) => waiting.push(message)).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.match(error.message, /pid 67225 \(the background service Foreman worker is still running under launchd\)/);
  assert.match(error.message, /pid 75939 \(the background service daemon is still running under launchd\)/);
  assert.match(error.message, /turn it off in Settings or with mctl service uninstall, retry the update, then turn it back on\./);
  assert.doesNotMatch(error.message, /parent already exited|ownership could not be verified|secret/);
  assert.match(waiting[0] ?? "", /67225 \(.*; the background service Foreman worker; parent 1\)/);
  // The scheduler state flipped between polls and used to redraw the dialog each time.
  assert.doesNotMatch(waiting.join("\n"), /state [A-Z]/);
  assert.equal(new Set(waiting).size, 1, "a wait whose blockers do not change reports one message");
});

test("a bundled-Node script that launchd parents is not described as orphaned", async () => {
  const f = fixture();
  f.outputs.set("ps", `30001 1 S ${binary}\n`);
  const records = new Map<number, ArgumentRecord>([[30001, {argv: [binary, "/Users/test/tools/job.mjs"], env: ["ELECTRON_RUN_AS_NODE=1"]}]]);
  argumentRecords(f, records);
  argsReads(f, records);
  const error = await waitForBundleExit(bundle, f.ops, 1000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.match(error.message, /pid 30001 \(a script on Mission Control's bundled Node whose parent is launchd is still running\)/);
  assert.match(error.message, /work ownership could not be verified/);
  assert.doesNotMatch(error.message, /background service/, "the ownership marker, not the parent, identifies the service");
});
