import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseLaunchServicesRows, selectAppCoalition, coalitionIdOf, processCoalition } from "../src/server/platform/app-coalition.ts";
import { LEFTOVER_TERM_GRACE_MS, protectedReason, reapSessionLeftovers, usableRoots, type LeftoverDeps } from "../src/server/sdk/session-leftovers.ts";
import type { ProcessRow, ProcessTable } from "../src/server/process-inspection/contract.ts";
import { processBirth } from "../src/server/util/process-birth.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: Quit used to leave every process an agent session started running, which held the
// quit app's LaunchServices row (`(exited-with-subordinates)`, the Dock's "Stop running in background"),
// the dev servers' ports, and the update that waited on that row. The sweep that ends them must
// signal nothing it cannot prove belongs to this app's sessions, so most of this file is what it
// refuses to touch.

const BUNDLE = "/Users/test/Applications/Agent Mission Control.app";
const DAEMON = `${BUNDLE}/Contents/Frameworks/Agent Mission Control Helper.app/Contents/MacOS/Agent Mission Control Helper`;

// The captured shape: a live app with its coalition, and the dead app of 2026-12-21 whose
// coalition was kept alive by what its sessions started.
const LIVE_APP = `100) "Agent Mission Control" ASN:0x0-0x1446d459:
    bundleID="com.mission-control.app"
    bundle path="${BUNDLE}"
    executable path="${BUNDLE}/Contents/MacOS/Mission Control"
    pid = 21002 token=[sess=100017 pid=21002 uid:502,502,502 g:20,20 pV:4602299] type="Foreground" flavor=3 Version="2.7.0" fileType="APPL" creator="????" Arch=ARM64
    coalition: 31974  { 21002 21028 21093 22842 23021 }
    launch time =  2026/12/21 22:08:28 ( 2 hours ago )
`;
const EXITED_APP = `101) "Agent Mission Control" ASN:0x0-0x51030fe:
    bundleID="com.mission-control.app"
    bundle path="${BUNDLE}"
    pid = 61815 token=[sess=100017 pid=61815 uid:502,502,502 g:20,20 pV:866597] type="Foreground" flavor=3 Version="2.7.0" fileType="APPL" creator="????" Arch=ARM64 (exited-with-subordinates)
    coalition: 8701 { 3230 3291 5546 82793 }
`;
const TERMINAL = `102) "Terminal" ASN:0x0-0x2:
    bundleID="com.apple.Terminal"
    bundle path="/System/Applications/Utilities/Terminal.app"
    pid = 900 token=[sess=100017 pid=900 uid:502,502,502 g:20,20 pV:1] type="Foreground" flavor=3 Version="2.0" fileType="APPL" creator="trmx" Arch=ARM64
    coalition: 777 { 900 31000 31001 }
`;

test("lsappinfo rows give each app's coalition id, listed members or not", () => {
  const rows = parseLaunchServicesRows(`${LIVE_APP}${EXITED_APP}${TERMINAL}`);
  assert.deepEqual(rows.map((row) => [row.bundleId, row.pid, row.coalition]), [
    ["com.mission-control.app", 21002, 31974],
    ["com.mission-control.app", 61815, 8701],
    ["com.apple.Terminal", 900, 777],
  ]);
  assert.equal(parseLaunchServicesRows(`103) "Probe" ASN:0x0-0x3:\n    bundleID="x"\n    pid = 5 token=[]\n    coalition: 35871\n`)[0]?.coalition, 35871);
});

test("a coalition is Mission Control's when its app row holds the daemon's coalition and the daemon runs from that bundle", () => {
  const rows = parseLaunchServicesRows(`${EXITED_APP}${TERMINAL}${LIVE_APP}`);
  assert.deepEqual(selectAppCoalition(rows, { coalition: 31974, executable: DAEMON }), { coalition: 31974, bundlePath: BUNDLE });
  // The member list lsappinfo prints stops at 80 and is not consulted: a daemon it does not name is still found.
  assert.deepEqual(selectAppCoalition(rows, { coalition: 31974, executable: DAEMON })?.coalition, 31974);
  // A daemon started from a terminal belongs to the TERMINAL's coalition: everything that person ever ran there.
  assert.equal(selectAppCoalition(rows, { coalition: 777, executable: "/usr/local/bin/node" }), null);
  assert.equal(selectAppCoalition(rows, { coalition: 777, executable: DAEMON }), null);
  // Mission Control's row, but a coalition that is not the daemon's: the dead app's.
  assert.equal(selectAppCoalition(rows, { coalition: 12345, executable: DAEMON }), null);
  // The daemon's coalition, but not running from that bundle.
  assert.equal(selectAppCoalition(rows, { coalition: 31974, executable: "/usr/local/bin/node" }), null);
  assert.equal(selectAppCoalition([], { coalition: 31974, executable: DAEMON }), null);
});

test("the kernel reports a process's coalition, for any pid, and none for one that is gone", { skip: process.platform !== "darwin" }, () => {
  ensureNativeStateLockAddon();
  const own = processCoalition(process.pid);
  assert.ok(own && own.jetsam > 0 && own.resource > 0, "this process has no coalition");
  assert.equal(coalitionIdOf(process.pid), own.jetsam);
  // launchd belongs to the system's own coalition, and a child of this process to this process's.
  assert.notEqual(coalitionIdOf(1), own.jetsam);
  assert.equal(processCoalition(2_147_483_000), null);
});

/** A command line and the real argument list it was flattened from. */
const launch = (...argv: string[]) => ({ command: argv.join(" "), argv });

test("what an app means to outlive Quit is never an agent's tool", () => {
  const bundles = [BUNDLE];
  assert.equal(protectedReason("/usr/local/bin/tmux new-session -d -s mission"), "terminal multiplexer");
  assert.equal(protectedReason("tmux: server (/private/tmp/tmux-501/default) (tmux)"), "terminal multiplexer");
  assert.equal(protectedReason("/opt/homebrew/bin/herdr server"), "terminal multiplexer");
  assert.equal(protectedReason(`${DAEMON} --type=utility`, bundles), "application");
  assert.equal(protectedReason(`${BUNDLE}/Contents/MacOS/Mission Control --mission-update-launch x`, bundles), "application");
  // The update helper in the shapes `update-helper-runtime.mjs` launches it in, read from the real argument list.
  const attempt = `/Users/u/.mission-control/update-runtimes/attempt-${"a".repeat(64)}`;
  const helper = (...argv: string[]) => { const { command, argv: args } = launch(...argv); return protectedReason(command, bundles, args); };
  assert.equal(helper(`${attempt}/Runtime.app/Contents/MacOS/Mission Control`, `${attempt}/scripts/apply-update.mjs`, "--target-app", BUNDLE, "--attempt-directory", attempt), "update helper");
  assert.equal(helper(`${attempt}/Runtime.app/Contents/MacOS/Mission Control`), "update helper", "the runtime copy is the helper even before its script argument");
  // Any state home: spaces, a hyphen set off by spaces, a parenthesis. The executable is one argument whatever it contains.
  for (const state of ["/Users/me/Library/Application Support/Mission Control", "/Users/me/QA - Builds/state", "/Volumes/Work (old)/state"]) {
    assert.equal(helper(`${state}/update-runtimes/attempt-1/Runtime.app/Contents/MacOS/Mission Control`, `${state}/update-runtimes/attempt-1/scripts/apply-update.mjs`), "update helper", state);
  }
  assert.equal(helper("node", "/runtime/scripts/apply-update.mjs", "--attempt-directory", "d"), "update helper");
  assert.equal(helper("node", "scripts/apply-update.mjs", "--attempt-directory", "d"), "update helper");
  assert.equal(helper("/usr/local/bin/node", "/Users/u/work/app/scripts/start-service.mjs"), "service starter");
  // Paths with spaces are one argument, on either side of the runtime.
  assert.equal(helper("/usr/local/bin/node", "/Users/u/Work Trees/app/scripts/apply-update.mjs", "--attempt-directory", "d"), "update helper");
  assert.equal(helper("/Users/me/My Tools/bin/node", "--enable-source-maps", "/Users/u/Work Trees/app/scripts/start-service.mjs"), "service starter");
  // A command that mentions a helper and whose arguments cannot be read is unverified, and is never signalled.
  assert.equal(protectedReason("node /w/tools/watch.mjs scripts/apply-update.mjs", bundles, null), "unverified helper");
  assert.equal(protectedReason("node /w/tools/watch.mjs scripts/apply-update.mjs", bundles), "unverified helper");
  for (const tool of ["node /w/node_modules/.bin/next dev --webpack -p 3126", "/bin/zsh -c yarn test:ci", "git push origin main", "ssh git@github.com git-receive-pack x.git",
    "/w/.cache/ms-playwright/chromium_headless_shell-1181/chrome-linux/headless_shell --headless",
    // A headed browser or an Electron app under test runs from an `.app` that is not Mission Control's: the sweep's to stop.
    "/w/.cache/ms-playwright/chromium-1181/chrome-mac/Chromium.app/Contents/MacOS/Chromium --remote-debugging-pipe",
    // Naming the app's bundle in an argument is not running from it.
    `/bin/zsh -c open "${BUNDLE}/Contents/MacOS/Mission Control"`]) {
    assert.equal(protectedReason(tool, bundles), null, tool);
  }
  // Nor is naming the update helper's or the service starter's files: these are an agent's own tools, whatever
  // the next argument looks like.
  for (const tool of [
    launch("node", "/w/tools/watch.mjs", "scripts/apply-update.mjs"),
    launch("node", "/w/tools/watch.mjs", "repo/scripts/start-service.mjs"),
    launch("node", "/w/tools/watch.mjs", "./scripts/apply-update.mjs"),
    launch("node", "/w/tools/watch.mjs", "../app/scripts/start-service.mjs"),
    launch("node", "--watch", "/w/tools/restart.mjs", "/w/scripts/start-service.mjs"),
    launch("eslint", "scripts/apply-update.mjs", "scripts/start-service.mjs"),
    launch("/usr/bin/tail", "-f", `${attempt}/update.log`),
    launch("/bin/zsh", "-c", `${attempt}/Runtime.app/Contents/MacOS/Mission Control --version`),
    launch("git", "log", "-p", "--", "scripts/apply-update.mjs"),
    launch("node", "/Users/u/Work Trees/tools/watch.mjs", "~/work/app/scripts/apply-update.mjs"),
    launch("/Users/me/My Tools/bin/node", "/Users/u/Work Trees/tools/restart.mjs", "/Users/u/Work Trees/app/scripts/start-service.mjs"),
    launch("/Users/me/My Tools/bin/eslint", "/Users/u/Work Trees/app/scripts/apply-update.mjs"),
  ]) {
    assert.equal(protectedReason(tool.command, bundles, tool.argv), null, tool.command);
  }
});

test("a checkout root that would match the operator's own work is not a checkout", () => {
  const real = (path: string) => path;
  assert.deepEqual(usableRoots(["/", "/Users/u", "/Users/u/.mission-control", "/Users", "/Users/u/work/app/", "relative/path", "/Users/u/.mission-control/worktree-pools/x/3/app"],
    { home: "/Users/u", stateDirectory: "/Users/u/.mission-control", realpath: real }).sort(),
  ["/Users/u/.mission-control/worktree-pools/x/3/app", "/Users/u/work/app"]);
});

// A real process table, a real `lsof`, real signals. Only what macOS reports about coalitions is faked:
// a test process belongs to no app, which is exactly why the real reader would refuse it.
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(condition: () => boolean, ms = 20_000): Promise<boolean> {
  for (let waited = 0; !condition() && waited < ms; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
  return condition();
}
const appCoalition = async () => ({ kind: "app" as const, coalition: 1, bundlePath: BUNDLE });

test("a session's orphaned server is stopped; an orphaned multiplexer pane, a process elsewhere and a still-attached child are not", { timeout: 90_000 }, async (t) => {
  ensureNativeStateLockAddon();
  const root = tempDir("mission-leftovers-");
  const checkout = join(root, "checkout");
  const elsewhere = join(root, "elsewhere");
  const bin = join(root, "bin");
  for (const directory of [checkout, elsewhere, bin]) mkdirSync(directory, { recursive: true });
  // A shell whose name is `tmux`, so its command line is a multiplexer server's.
  symlinkSync("/bin/sh", join(bin, "tmux"));
  const pids: number[] = [];
  t.after(() => {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  /** Starts `command` in the background of a shell that then exits, so it is reparented to launchd as `next dev &` is. */
  const orphan = async (cwd: string, name: string, command: string): Promise<number> => {
    const file = join(root, `${name}.pid`);
    const shell = spawn("/bin/sh", ["-c", `( ${command} & echo $! > '${file}' )`], { cwd, detached: true, stdio: "ignore" });
    shell.unref();
    assert.ok(await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== ""), `${name} never started`);
    const pid = Number(readFileSync(file, "utf8").trim());
    pids.push(pid);
    return pid;
  };
  const server = await orphan(checkout, "server", "sleep 600");
  const outside = await orphan(elsewhere, "outside", "sleep 602");
  const tmuxServer = await orphan(checkout, "tmux", `'${join(bin, "tmux")}' -c "sleep 601 & echo \\$! > '${join(root, "pane.pid")}'; wait"`);
  assert.ok(await until(() => existsSync(join(root, "pane.pid")) && readFileSync(join(root, "pane.pid"), "utf8").trim() !== ""), "the pane never started");
  const pane = Number(readFileSync(join(root, "pane.pid"), "utf8").trim());
  pids.push(pane);
  // Still a child of this process: the daemon's own work, which its own teardown handles.
  const attached = spawn("/bin/sh", ["-c", "exec sleep 603"], { cwd: checkout, stdio: "ignore" });
  pids.push(attached.pid!);
  // Orphaned and in the checkout, but in no app's coalition: something the machine's user started on their own.
  const stranger = await orphan(checkout, "stranger", "sleep 604");
  assert.ok(await until(() => [server, outside, tmuxServer, pane, attached.pid!, stranger].every(alive)));

  const members = new Set([server, outside, tmuxServer, pane, attached.pid!, process.pid]);
  const signalled: number[] = [];
  const report = await reapSessionLeftovers([checkout], { stateDirectory: join(root, "state") }, {
    platform: "darwin", appOwned: () => true, pid: process.pid, parentPid: process.ppid, home: join(root, "home"), log: () => {},
    readCoalition: appCoalition, coalitionOf: (pid) => (members.has(pid) ? 1 : null),
    kill: (pid, signal) => { signalled.push(pid); process.kill(pid, signal); },
    deadlineMs: 60_000,
  });
  assert.equal(report.skipped, null, `the sweep did not run: ${report.skipped}`);
  assert.ok(await until(() => !alive(server)), "the dev server the agent left running is still alive");
  assert.deepEqual(signalled.filter((pid, index) => signalled.indexOf(pid) === index), [server], "the sweep signalled more than the one server");
  for (const [name, pid] of [["a process outside every checkout", outside], ["a multiplexer's server", tmuxServer], ["its pane", pane], ["a child still attached to the daemon", attached.pid!], ["a process in no app's coalition", stranger]] as const) {
    assert.equal(alive(pid), true, `${name} was stopped`);
  }
});

test("an agent that did not finish stopping is swept with what runs beneath it, though both are still attached", { timeout: 90_000 }, async (t) => {
  ensureNativeStateLockAddon();
  const root = tempDir("mission-leftovers-stuck-");
  const checkout = join(root, "checkout");
  mkdirSync(checkout, { recursive: true });
  const spawned: number[] = [];
  t.after(() => {
    for (const pid of spawned) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, "tool.pid");
  // A wedged agent, still our child, and the tool shell beneath it: neither is an orphan.
  const driver = spawn("/bin/sh", ["-c", `sleep 610 & echo $! > '${file}'; wait`], { cwd: checkout, stdio: "ignore" });
  spawned.push(driver.pid!);
  assert.ok(await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== ""));
  const tool = Number(readFileSync(file, "utf8").trim());
  spawned.push(tool);
  const other = spawn("/bin/sh", ["-c", "exec sleep 611"], { cwd: checkout, stdio: "ignore" });
  spawned.push(other.pid!);
  assert.ok(await until(() => [driver.pid!, tool, other.pid!].every(alive)));
  const members = new Set([driver.pid!, tool, other.pid!]);
  const base: Partial<LeftoverDeps> = { platform: "darwin", appOwned: () => true, pid: process.pid, parentPid: process.ppid, home: join(root, "home"), log: () => {},
    readCoalition: appCoalition, coalitionOf: (pid) => (members.has(pid) ? 1 : null), deadlineMs: 60_000 };

  // Without the agent named as stuck, everything beneath this process is the daemon's own work.
  assert.equal((await reapSessionLeftovers([checkout], {}, base)).signalled, 0);
  assert.deepEqual([driver.pid!, tool, other.pid!].map(alive), [true, true, true]);
  const report = await reapSessionLeftovers([checkout], { stuckDrivers: [{ pid: driver.pid!, birth: processBirth(driver.pid!) }] }, base);
  assert.equal(report.skipped, null, `the sweep did not run: ${report.skipped}`);
  assert.ok(await until(() => !alive(driver.pid!) && !alive(tool)), "the stuck agent and its tool were left running");
  assert.equal(alive(other.pid!), true, "an unrelated attached child was stopped");
});

// The fixtures below fake the machine; the real-process tests above are what check the sweep against one.
const STARTED = "Mon Dec 21 22:00:00 2026";
const row = (pid: number, ppid: number, command: string, state = "S"): ProcessRow => ({ uid: 501, pid, ppid, state, tty: "??", start: STARTED, command });
/** The kernel's identity of a process that started when `row` says it did. */
const bornAtStart = () => `boot/${Date.parse(STARTED) / 1000}/0`;
/** What `ps` says right now about each pid of a table that does not change. */
const identityOf = (rows: ProcessRow[]) => (pid: number) => { const found = rows.find((candidate) => candidate.pid === pid); return found ? { start: found.start, command: found.command } : null; };
const table = (rows: ProcessRow[], overrides: Partial<ProcessTable> = {}): ProcessTable => ({ rows, failure: null, collectorPids: [], ...overrides });
/** A clock that moves only when the sweep sleeps, so grace periods and deadlines cost no wall time. */
function clock() {
  let now = 1_000_000;
  return { now: () => now, sleep: async (ms: number) => { now += ms; } };
}

test("an unreadable machine is never evidence: nothing is signalled, and an app's daemon says why", async () => {
  const kills: number[] = [];
  const logs: string[] = [];
  const rows = [row(2, 1, "node next dev")];
  const base = (overrides: Partial<LeftoverDeps> = {}): Partial<LeftoverDeps> => ({
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u",
    readCoalition: appCoalition, coalitionOf: (pid) => (pid === 2 ? 1 : null), listProcesses: async () => table(rows),
    readCwds: async () => new Map([[2, "/Users/u/work/app"]]), birth: bornAtStart, readIdentity: identityOf(rows), realpath: (path) => path,
    kill: (pid) => { kills.push(pid); }, log: (message) => logs.push(message), ...clock(), ...overrides,
  });
  const roots = ["/Users/u/work/app"];
  // The control: the same machine, fully read, is swept.
  const clean = await reapSessionLeftovers(roots, {}, base());
  assert.equal(clean.skipped, null);
  assert.ok(kills.includes(2));
  kills.length = 0; logs.length = 0;
  for (const broken of [{ failure: { stdout: "", stderr: "", code: 1, outcomeUnknown: false, overflowed: false } }, { incompleteRows: true }, { overflowed: true }] as Partial<ProcessTable>[]) {
    const report = await reapSessionLeftovers(roots, {}, base({ listProcesses: async () => table(rows, broken) }));
    assert.deepEqual([report.signalled, report.skipped], [0, "the process table could not be read completely"]);
  }
  const unreadable = await reapSessionLeftovers(roots, {}, base({ readCoalition: async () => ({ kind: "unreadable", reason: "lsappinfo did not answer" }) }));
  assert.match(unreadable.skipped ?? "", /coalition could not be read \(lsappinfo did not answer\)/);
  assert.match(logs.at(-1) ?? "", /did not stop what session agents left running: the daemon's coalition could not be read/);
  // A process that never reported where it works is unverified; so is one the machine will not give an identity.
  assert.equal((await reapSessionLeftovers(roots, {}, base({ readCwds: async () => new Map() }))).signalled, 0);
  assert.equal((await reapSessionLeftovers(roots, {}, base({ birth: () => null }))).signalled, 0);
  assert.equal((await reapSessionLeftovers(roots, {}, base({ readIdentity: () => null }))).signalled, 0);
  // A read that outlasts the sweep's deadline is abandoned, not waited for.
  const slow = await reapSessionLeftovers(roots, {}, base({ listProcesses: () => new Promise(() => {}), now: ((tick = 0) => () => (tick += 3_000))() }));
  assert.match(slow.skipped ?? "", /ran out of time/);
  logs.length = 0;
  // Not an app's daemon, or not on macOS: nothing to say.
  assert.match((await reapSessionLeftovers(roots, {}, base({ readCoalition: async () => ({ kind: "not-an-app" }) }))).skipped ?? "", /not in a Mission Control app's coalition/);
  assert.match((await reapSessionLeftovers(roots, {}, base({ appOwned: () => false }))).skipped ?? "", /does not belong to an app/);
  assert.match((await reapSessionLeftovers(roots, {}, base({ platform: "linux" }))).skipped ?? "", /no coalition on this platform/);
  assert.deepEqual(logs, [], "a daemon that is not an app's reported a failure");
  assert.deepEqual(kills, [], "something was signalled without proof");
});

test("a pid handed to another process is never signalled, whenever in the sweep it happens, even in the same second; and the sweep never throws", async () => {
  const kills: number[] = [];
  const logs: string[] = [];
  const rows = [row(2, 1, "node next dev")];
  const base: Partial<LeftoverDeps> = {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: (pid) => (pid === 2 ? 1 : null),
    listProcesses: async () => table(rows),
    readCwds: async () => new Map([[2, "/Users/u/work/app"]]), kill: (pid) => { kills.push(pid); }, log: (message) => logs.push(message), ...clock(),
  };
  const roots = ["/Users/u/work/app"];
  const other = "boot/1/0";
  // The control: an identity that is stable and still describes its row is swept.
  assert.equal((await reapSessionLeftovers(roots, {}, { ...base, birth: bornAtStart, readIdentity: identityOf(rows) })).signalled, 1);
  kills.length = 0;
  // Between the snapshot and the identity read, by a process that should never be swept and started in the
  // SAME SECOND the old process did: its birth and start time are consistent and match the row's second, but
  // it is not running the row's command, so the row's command, parentage and eligibility are not its.
  const sameSecond = await reapSessionLeftovers(roots, {}, { ...base, birth: bornAtStart,
    readIdentity: () => ({ start: STARTED, command: "tmux: server (/private/tmp/tmux-501/default) (tmux)" }) });
  assert.equal(sameSecond.signalled, 0);
  // The same command started later is not the process the row was read from either.
  const later = await reapSessionLeftovers(roots, {}, { ...base, birth: bornAtStart, readIdentity: () => ({ start: "Tue Dec 22 01:00:00 2026", command: "node next dev" }) });
  assert.equal(later.signalled, 0);
  // The pid is handed to a different process after `reads` identity reads, and keeps it: whichever observation
  // comes next finds a process that is not the row's. 1: during the identity read. 2: during the
  // working-directory read, after the coalition check. 3: after every observation, just before the signal.
  const reusedAfter = (reads: number): Partial<LeftoverDeps> => {
    let count = 0;
    const replaced = () => count >= reads;
    return {
      birth: () => { const identity = replaced() ? other : bornAtStart(); count += 1; return identity; },
      readIdentity: () => (replaced() ? { start: "Tue Dec 22 01:00:00 2026", command: "tmux: server" } : { start: STARTED, command: "node next dev" }),
    };
  };
  for (const reads of [1, 2, 3]) {
    const report = await reapSessionLeftovers(roots, {}, { ...base, ...reusedAfter(reads) });
    assert.deepEqual([reads, report.signalled, kills], [reads, 0, []]);
  }
  // The pid is handed to a process in ANOTHER coalition that runs the same command, started in the same second
  // and works in the same checkout, so nothing the snapshot or the working-directory read says tells them apart.
  // Only its coalition does, and that has to be read inside the identity check, not before it.
  //   The first coalition read narrows the candidates; the second is the one inside the check.
  let coalitionReads = 0;
  const handedAfterNarrowing = await reapSessionLeftovers(roots, {}, { ...base, readIdentity: identityOf(rows),
    coalitionOf: () => (++coalitionReads === 1 ? 1 : 2), birth: () => (coalitionReads >= 1 ? other : bornAtStart()) });
  assert.equal(handedAfterNarrowing.signalled, 0);
  //   Handed on immediately after the coalition read inside the check: the process that was a member is gone, and
  //   its replacement is not one. The identity read after the check is the replacement's, so it differs from the first.
  coalitionReads = 0;
  const handedAfterCheck = await reapSessionLeftovers(roots, {}, { ...base, readIdentity: identityOf(rows),
    coalitionOf: () => (++coalitionReads <= 2 ? 1 : 2), birth: () => (coalitionReads >= 2 ? other : bornAtStart()) });
  assert.deepEqual([handedAfterCheck.signalled, kills], [0, []]);
  const broken = await reapSessionLeftovers(roots, {}, { ...base, listProcesses: async () => { throw new Error("ps vanished"); } });
  assert.equal(broken.skipped, "failed");
  assert.match(logs.join("\n"), /could not stop what session agents left running: ps vanished/);
});

test("what is still attached to the app, or protected, or an ancestor of the daemon, is not an orphan to sweep", async () => {
  const kills: number[] = [];
  const rows = [
    row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`),      // the app's main process
    row(10, 5, DAEMON),                                          // this daemon
    row(11, 10, "git worktree add /w/x"),                         // attached: the daemon's own work, in a checkout
    row(12, 1, "node /w/node_modules/.bin/next dev"),            // orphaned server: swept
    row(13, 12, "node next-server"),                             // beneath an orphan: swept
    row(14, 1, "tmux: server (/private/tmp/tmux-501/default)"),  // multiplexer server
    row(15, 14, "zsh"),                                          // its pane
    row(16, 1, "node /w/jest", "Z"),                             // a zombie has exited
    row(17, 1, "node /w/other-user-process"),                    // not in the coalition
    row(18, 1, ""),                                              // command could not be read
    row(19, 1, `${BUNDLE}/Contents/Frameworks/Foreman Helper.app/Contents/MacOS/Foreman Helper`), // the app's own helper
    row(20, 1, "/w/.cache/chrome-headless-shell --headless"),    // a headless browser an agent started
  ];
  await reapSessionLeftovers(["/Users/u/work/app"], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: (pid) => (pid === 17 ? null : 1),
    listProcesses: async () => table(rows),
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, "/Users/u/work/app/packages/ui"])),
    birth: bornAtStart, readIdentity: identityOf(rows), kill: (pid) => { kills.push(pid); }, log: () => {}, ...clock(),
  });
  assert.deepEqual([...new Set(kills)].sort((a, b) => a - b), [12, 13, 20]);
});

test("a stuck agent beneath the real app and daemon is swept with its tools; the app, the daemon, the update helper and the service starter, wherever they work, are not", async () => {
  const kills: number[] = [];
  const checkout = "/Users/u/work/app";
  const attempt = `/Users/u/.mission-control/update-runtimes/attempt-${"b".repeat(64)}`;
  const rows = [
    row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`),                // the app's main process
    row(10, 5, `${DAEMON} --type=utility --utility-sub-type=node.mojom.NodeService`), // this daemon
    row(11, 10, "git worktree add /w/x"),                                 // the daemon's own work, in a checkout
    row(30, 10, "/Users/u/.local/bin/claude --output-format stream-json --verbose"), // an agent that missed the drain
    row(31, 30, "/bin/zsh -c yarn test:ci"),                               // its Bash-tool shell
    row(32, 31, "node /w/node_modules/.bin/jest --runInBand"),            // and what the shell started
    row(40, 1, `${attempt}/Runtime.app/Contents/MacOS/Mission Control ${attempt}/scripts/apply-update.mjs --attempt-directory ${attempt}`), // the detached update helper
    row(41, 1, "/usr/local/bin/node /Users/u/work/app/scripts/start-service.mjs"), // the service starter, run from a checkout
    row(42, 41, "/usr/local/bin/node /Users/u/work/app/scripts/build-native.mjs"), // what it started
  ];
  const run = (stuckDrivers: { pid: number; birth: string | null }[]) => reapSessionLeftovers([checkout], { stuckDrivers }, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
    // Every one of them works in the checkout, the update helper and the service starter included:
    // their survival rests on being recognized, not on where they happen to be.
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, `${checkout}/packages/ui`])),
    birth: bornAtStart, readIdentity: identityOf(rows), kill: (pid) => { kills.push(pid); }, log: () => {}, ...clock(),
    // What the kernel says these two were launched with.
    readArguments: (pid) => ({
      40: [`${attempt}/Runtime.app/Contents/MacOS/Mission Control`, `${attempt}/scripts/apply-update.mjs`, "--attempt-directory", attempt],
      41: ["/usr/local/bin/node", "/Users/u/work/app/scripts/start-service.mjs"],
    } as Record<number, string[]>)[pid] ?? null,
  });
  // Nothing has been named stuck: everything beneath the app is the daemon's own.
  assert.equal((await run([])).signalled, 0);
  assert.deepEqual(kills, []);
  // The drain gave up on the agent, as it was when recorded.
  await run([{ pid: 30, birth: bornAtStart() }]);
  assert.deepEqual([...new Set(kills)].sort((a, b) => a - b), [30, 31, 32]);
  // A recorded identity that no longer matches names no agent, and nothing beneath the daemon is swept.
  kills.length = 0;
  await run([{ pid: 30, birth: "boot/1/0" }, { pid: 31, birth: null }]);
  assert.deepEqual(kills, []);
});

test("an ordinary tool that merely names the update helper's or the service starter's files is swept, and so is what runs beneath it", async () => {
  const kills: number[] = [];
  const checkout = "/Users/u/work/app";
  const attempt = `/Users/u/.mission-control/update-runtimes/attempt-${"c".repeat(64)}`;
  const qa = "/Users/me/QA - Builds/state/update-runtimes/attempt-d";
  const launches: Record<number, string[]> = {
    50: ["node", "/Users/u/work/app/tools/watch.mjs", "scripts/apply-update.mjs"],                                  // a watcher of the helper's script
    52: ["node", "--watch", "/Users/u/work/app/tools/restart.mjs", "/Users/u/work/app/scripts/start-service.mjs"],  // a restarter of the service starter
    53: ["/usr/bin/tail", "-f", `${attempt}/update.log`],                                                           // follows the helper's log
    54: ["node", "/w/tools/watch.mjs", "repo/scripts/start-service.mjs"],                                           // a bare relative argument after the watcher
    40: [`${attempt}/Runtime.app/Contents/MacOS/Mission Control`, `${attempt}/scripts/apply-update.mjs`, "--attempt-directory", attempt], // the helper itself
    44: [`${qa}/Runtime.app/Contents/MacOS/Mission Control`, `${qa}/scripts/apply-update.mjs`, "--attempt-directory", qa],               // a helper under a state home with " - " in its name
  };
  const rows = [
    row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    ...Object.entries(launches).map(([pid, argv]) => row(Number(pid), 1, argv.join(" "))),
    row(51, 50, "/bin/zsh -c yarn test"),   // what the watcher started
    row(41, 40, "git status"),              // beneath the helper: spared with it
    row(45, 44, "git status"),              // beneath the other helper
    row(46, 1, "node /w/tools/watch.mjs scripts/apply-update.mjs"), // names the helper, and its arguments cannot be read: unverified
  ];
  await reapSessionLeftovers([checkout], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    birth: bornAtStart, readIdentity: identityOf(rows), readArguments: (pid) => launches[pid] ?? null,
    kill: (pid) => { kills.push(pid); }, log: () => {}, ...clock(),
  });
  assert.deepEqual([...new Set(kills)].sort((a, b) => a - b), [50, 51, 52, 53, 54]);
});

test("a candidate that ignores SIGTERM is killed after the grace period, one that exits is not, and what an agent leaves behind as it stops is found on the next round; the daemon's own work stays alone", async () => {
  const checkout = "/Users/u/work/app";
  const clk = clock();
  const t0 = clk.now();
  type Process = { pid: number; ppid: number; command: string; ignoresTerm?: boolean; exitsAtMs?: number; leaves?: Process };
  let processes: Process[] = [
    { pid: 5, ppid: 1, command: `${BUNDLE}/Contents/MacOS/Mission Control` },
    { pid: 10, ppid: 5, command: DAEMON },
    // The daemon's own `git push`, which finishes while the first round waits, and the hook beneath it. Once its
    // parent is gone the hook is an orphan in the checkout, but it is the daemon's work and was seen to be.
    { pid: 11, ppid: 10, command: "git push origin work", exitsAtMs: 1_000 },
    { pid: 21, ppid: 11, command: ".git/hooks/pre-push lefthook run pre-push" },
    // An agent's `git push` stuck on the network, which ignores SIGTERM, and its jest run, which stops when asked
    // but starts a cleanup helper on the way out.
    { pid: 12, ppid: 1, command: "git push origin stuck", ignoresTerm: true },
    { pid: 13, ppid: 1, command: "node /w/node_modules/.bin/jest --runInBand", leaves: { pid: 23, ppid: 1, command: "node /w/tools/cleanup.mjs" } },
    // A multiplexer's server that exits while the first round waits, and the pane agent beneath it. The pane is an
    // orphan in the checkout once its server is gone, but it was seen to be protected and stays the operator's.
    { pid: 14, ppid: 1, command: "tmux: server (/private/tmp/tmux-501/default) (tmux)", exitsAtMs: 1_000 },
    { pid: 15, ppid: 14, command: "claude --resume" },
  ];
  const alive = (pid: number) => processes.some((candidate) => candidate.pid === pid && !(candidate.exitsAtMs !== undefined && clk.now() - t0 >= candidate.exitsAtMs));
  const settle = () => {
    processes = processes.filter((candidate) => alive(candidate.pid));
    // What a process's parent leaves behind is adopted by launchd.
    processes = processes.map((candidate) => (processes.some((parent) => parent.pid === candidate.ppid) ? candidate : { ...candidate, ppid: 1 }));
  };
  const signals: { pid: number; signal: string; after: number }[] = [];
  const report = await reapSessionLeftovers([checkout], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1,
    listProcesses: async () => { settle(); return table(processes.map((candidate) => row(candidate.pid, candidate.ppid, candidate.command))); },
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    birth: (pid) => { settle(); return processes.some((candidate) => candidate.pid === pid) ? `boot/${pid}/0` : null; },
    readIdentity: (pid) => { const found = processes.find((candidate) => candidate.pid === pid); return found ? { start: STARTED, command: found.command } : null; },
    kill: (pid, signal) => {
      signals.push({ pid, signal, after: clk.now() - t0 });
      const target = processes.find((candidate) => candidate.pid === pid);
      if (!target || (signal === "SIGTERM" && target.ignoresTerm)) return;
      processes = processes.filter((candidate) => candidate.pid !== pid);
      if (target.leaves) processes.push(target.leaves);
    },
    log: () => {}, now: clk.now, sleep: clk.sleep, deadlineMs: 60_000,
  });
  const order = signals.map(({ signal, pid }) => `${signal}:${pid}`);
  // The stuck push is asked to stop, then killed; the jest run that stopped when asked is not killed; its helper,
  // which only exists after the first round's signals, is asked in the next round. The daemon's own hook is never touched.
  assert.deepEqual(order, ["SIGTERM:12", "SIGTERM:13", "SIGKILL:12", "SIGTERM:23"]);
  const term = signals.find(({ signal, pid }) => signal === "SIGTERM" && pid === 12)!;
  const kill = signals.find(({ signal, pid }) => signal === "SIGKILL" && pid === 12)!;
  assert.ok(kill.after - term.after >= LEFTOVER_TERM_GRACE_MS, `killed ${kill.after - term.after}ms after SIGTERM, inside the ${LEFTOVER_TERM_GRACE_MS}ms grace period`);
  assert.ok(signals.find(({ pid }) => pid === 23)!.after > kill.after);
  assert.ok(!signals.some(({ pid }) => pid === 11 || pid === 21), "the daemon's own git push and its hook were signalled");
  assert.ok(!signals.some(({ pid }) => pid === 14 || pid === 15), "the multiplexer's server or the pane agent left running beneath it was signalled");
  assert.deepEqual([report.skipped, report.signalled, report.remaining], [null, 3, 0]);
});

test("a candidate is never killed before its whole grace period, even when the sweep's budget runs out first", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON), row(12, 1, "node /w/node_modules/.bin/next dev")];
  const clk = clock();
  const signals: string[] = [];
  const report = await reapSessionLeftovers([checkout], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    // It never stops, so only the grace period decides whether it is killed.
    birth: bornAtStart, readIdentity: identityOf(rows), kill: (pid, signal) => { signals.push(`${signal}:${pid}`); }, log: () => {},
    now: clk.now, sleep: clk.sleep,
    // Less than the grace period is left when the candidate is found.
    deadlineMs: LEFTOVER_TERM_GRACE_MS - 500,
  });
  assert.deepEqual(signals, ["SIGTERM:12"], "a process was killed before its grace period was over");
  assert.deepEqual([report.signalled, report.remaining], [1, 1]);
});

test("each candidate gets its own whole grace period from its own SIGTERM, whatever time signalling the ones before it took, and one asked too late to fit the budget is left alone", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    row(12, 1, "node /w/node_modules/.bin/next dev"), row(13, 1, "node /w/node_modules/.bin/storybook dev")];
  const run = async (deadlineMs: number) => {
    const clk = clock();
    const t0 = clk.now();
    const dead = new Set<number>();
    const signals: { pid: number; signal: string; after: number }[] = [];
    const report = await reapSessionLeftovers([checkout], {}, {
      platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
      readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
      readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
      birth: (pid) => (dead.has(pid) ? null : bornAtStart()), readIdentity: identityOf(rows),
      // Both ignore SIGTERM, and delivering a signal takes time: 600ms each.
      kill: (pid, signal) => { signals.push({ pid, signal, after: clk.now() - t0 }); if (signal === "SIGKILL") dead.add(pid); else void clk.sleep(600); },
      log: () => {}, now: clk.now, sleep: clk.sleep, deadlineMs,
    });
    return { signals, report };
  };
  // With time to spare, every process waits out a whole grace period from its own SIGTERM. A grace period measured
  // from before the first SIGTERM would kill the second 600ms early.
  const roomy = await run(60_000);
  for (const pid of [12, 13]) {
    const term = roomy.signals.find((signal) => signal.signal === "SIGTERM" && signal.pid === pid)!;
    const kill = roomy.signals.find((signal) => signal.signal === "SIGKILL" && signal.pid === pid)!;
    assert.ok(kill.after - term.after >= LEFTOVER_TERM_GRACE_MS, `${pid} was killed ${kill.after - term.after}ms after its SIGTERM, inside the ${LEFTOVER_TERM_GRACE_MS}ms grace period`);
  }
  // Delivering a signal takes 600ms, so the first process's grace ends 600 + 1500ms in and the second's 1200 + 1500ms in. A
  // budget of 1500 + 900ms covers the first and not the second: the first is killed, the second is left as SIGTERM left it.
  const tight = await run(LEFTOVER_TERM_GRACE_MS + 900);
  assert.deepEqual(tight.signals.map(({ signal, pid }) => `${signal}:${pid}`), ["SIGTERM:12", "SIGTERM:13", "SIGKILL:12"]);
  assert.deepEqual([tight.report.signalled, tight.report.remaining], [2, 1]);
});

test("the sweep stops inspecting when its budget runs out, and signals nothing after it", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    row(41, 1, "node /w/node_modules/.bin/next dev"), row(42, 1, "node /w/node_modules/.bin/storybook dev"), row(43, 1, "node /w/node_modules/.bin/jest")];
  const clk = clock();
  const kills: number[] = [];
  let identityReads = 0;
  const report = await reapSessionLeftovers([checkout], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    // On a loaded Mac each synchronous identity read costs seconds; the budget is 5.
    birth: bornAtStart, readIdentity: (pid) => { identityReads += 1; void clk.sleep(3_000); return identityOf(rows)(pid); },
    kill: (pid) => { kills.push(pid); }, log: () => {}, now: clk.now, sleep: clk.sleep, deadlineMs: 5_000,
  });
  assert.match(report.skipped ?? "", /ran out of time inspecting processes/);
  assert.equal(identityReads, 2, "the sweep went on inspecting after its budget ran out");
  assert.deepEqual(kills, [], "something was signalled after the budget ran out");
});

test("an agent that exits while the process table is being read still has its children swept: they are not the daemon's work", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [
    row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    row(30, 10, "/Users/u/.local/bin/claude --output-format stream-json --verbose"), // the agent the drain gave up on
    row(31, 30, "/bin/zsh -c yarn test:ci"),                                          // its tool shell, still beneath it in the table
  ];
  const clk = clock();
  const signals: string[] = [];
  let tableRead = false;
  await reapSessionLeftovers([checkout], { stuckDrivers: [{ pid: 30, birth: bornAtStart() }] }, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1,
    // The agent was stuck when the sweep began and is gone right after the table was read, which still shows its tool beneath it.
    listProcesses: async () => { tableRead = true; return table(rows); },
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    birth: (pid) => (pid === 30 && tableRead ? null : bornAtStart()), readIdentity: identityOf(rows),
    kill: (pid, signal) => { signals.push(`${signal}:${pid}`); }, log: () => {}, now: clk.now, sleep: clk.sleep, deadlineMs: 60_000,
  });
  // Judged against the stale table after the agent left, the tool shell would look like the daemon's own work and
  // be spared for good. It was known to be beneath a stuck agent, so it is swept.
  assert.ok(signals.includes("SIGTERM:31"), `the tool shell beneath the agent was spared: ${signals.join(" ")}`);
  assert.ok(!signals.some((signal) => signal.endsWith(":30")), "the agent that was already gone was signalled");
});

test("the budget is checked at every signal: a SIGTERM batch that crosses it stops mid-way, and a late wake sends no SIGKILL", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    row(61, 1, "node /w/node_modules/.bin/next dev"), row(62, 1, "node /w/node_modules/.bin/storybook dev"), row(63, 1, "node /w/node_modules/.bin/jest")];
  const base = (clk: ReturnType<typeof clock>, signals: string[], extra: Partial<LeftoverDeps>): Partial<LeftoverDeps> => ({
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows),
    readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
    birth: bornAtStart, readIdentity: identityOf(rows), log: () => {}, now: clk.now, ...extra,
    kill: (pid, signal) => { signals.push(`${signal}:${pid}`); void clk.sleep(600); },
  });
  // Delivering a signal takes 600ms and the budget is 1000ms: the first two are sent before it runs out and the
  // third is not, although it was found in time.
  const batch: string[] = [];
  const batchClock = clock();
  await reapSessionLeftovers([checkout], {}, { ...base(batchClock, batch, { sleep: batchClock.sleep }), deadlineMs: 1_000 });
  assert.deepEqual(batch, ["SIGTERM:61", "SIGTERM:62"], "a signal went out after the budget ran out");
  // One candidate that ignores SIGTERM, whose grace period ends inside the budget; the wake that follows resumes after
  // the budget (a loaded Mac, or the process's own sleep overrunning): nothing is signalled after it.
  const wake: string[] = [];
  const wakeClock = clock();
  const lateWake = async (ms: number) => { await wakeClock.sleep(ms + 4_000); };
  const single = [rows[0]!, rows[1]!, rows[2]!];
  await reapSessionLeftovers([checkout], {}, { ...base(wakeClock, wake, { sleep: lateWake }), listProcesses: async () => table(single), readIdentity: identityOf(single), deadlineMs: 3_000 });
  assert.deepEqual(wake, ["SIGTERM:61"], "SIGKILL went out after the budget ran out");
});

test("a later look that fails is logged with what the sweep had already stopped, and the report counts what is still running", async () => {
  const checkout = "/Users/u/work/app";
  const rows = [row(5, 1, `${BUNDLE}/Contents/MacOS/Mission Control`), row(10, 5, DAEMON),
    row(71, 1, "node /w/node_modules/.bin/next dev"), row(72, 1, "node /w/node_modules/.bin/storybook dev")];
  const clk = clock();
  const dead = new Set<number>();
  const logs: string[] = [];
  let looks = 0;
  const run = (second: Partial<ProcessTable>) => {
    looks = 0; dead.clear(); logs.length = 0;
    return reapSessionLeftovers([checkout], {}, {
      platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
      readCoalition: appCoalition, coalitionOf: () => 1,
      // The first look finds both; the next one cannot read the process table.
      listProcesses: async () => { looks += 1; return looks === 1 ? table(rows) : table(rows, second); },
      readCwds: async (pids) => new Map(pids.map((pid) => [pid, checkout])),
      // 71 stops when asked; 72 ignores both signals, as a process stuck in the kernel does.
      birth: (pid) => (dead.has(pid) ? null : bornAtStart()), readIdentity: identityOf(rows),
      kill: (pid) => { if (pid === 71) dead.add(pid); }, log: (message) => logs.push(message), now: clk.now, sleep: clk.sleep, deadlineMs: 60_000,
    });
  };
  const report = await run({ incompleteRows: true });
  // The sweep ran and signalled, so it says so and says why it stopped looking, rather than returning without a word.
  assert.deepEqual([report.skipped, report.signalled, report.remaining], [null, 2, 1]);
  assert.deepEqual(logs, ["[sdk] stopped 2 processes that session agents left running (1 still running); the next look failed: the process table could not be read completely"]);
  // A failing look that came before anything was signalled is the sweep skipped, as before.
  const skippedFirst = await reapSessionLeftovers([checkout], {}, {
    platform: "darwin", appOwned: () => true, uid: 501, pid: 10, parentPid: 5, home: "/Users/u", realpath: (path) => path,
    readCoalition: appCoalition, coalitionOf: () => 1, listProcesses: async () => table(rows, { incompleteRows: true }),
    birth: bornAtStart, readIdentity: identityOf(rows), kill: () => {}, log: () => {}, now: clk.now, sleep: clk.sleep, deadlineMs: 60_000,
  });
  assert.equal(skippedFirst.skipped, "the process table could not be read completely");
});
