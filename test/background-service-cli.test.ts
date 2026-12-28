import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";
import { realApplyOperations } from "../scripts/apply-update.mjs";
import {
  DAEMON_LABEL, FOREMAN_LABEL, installService, launchd, plistExecutable, plistPathFor, removalMarker, restartService,
} from "../scripts/launchd-service.mjs";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { checkForemanLaunchAgent } from "../src/cli/setup-steps/mods-checks.ts";
import { attachToService, serviceRegistered } from "../src/main/background-service.ts";
import { registerBackgroundServiceRoutes } from "../src/server/background-service-routes.ts";
import { createFakeClaude, createFakeDaemon } from "./helpers/home-dispatch-fakes.ts";
import { tempDir } from "./temp-root.mjs";

// The CLI, the route and the update helper's own service wrappers, driven against a fake `launchctl`
// script (MISSION_LAUNCHCTL_BIN) so nothing here touches the real launchd.

const scratch = tempDir("mission-service-cli-");
const loadedDir = join(scratch, "loaded");
const callLog = join(scratch, "calls.log");
mkdirSync(loadedDir, { recursive: true });
const launchctl = join(scratch, "launchctl");
writeFileSync(launchctl, [
  "#!/bin/sh",
  'echo "$*" >> "' + callLog + '"',
  'if [ "$1" = bootstrap ] && [ -f "' + scratch + '/fail-bootstrap" ]; then echo "Bootstrap failed: 5: boom" >&2; exit 5; fi',
  'if [ "$1" = print ] && [ -f "' + scratch + '/deny-print" ]; then echo "access denied" >&2; exit 1; fi',
  'if [ "$1" = print ] && [ -f "' + scratch + '/pause" ] && [ ! -f "' + loadedDir + '/com.mission-control.daemon" ]; then',
  '  touch "' + scratch + '/checking"; while [ -f "' + scratch + '/pause" ]; do sleep 0.05; done',
  '  if [ -f "' + scratch + '/deny-print" ]; then echo "access denied" >&2; exit 1; fi',
  'fi',
  'case "$1" in',
  '  kill) touch "' + scratch + '/restarted"; exit 0 ;;',
  '  print) l=$(basename "$2"); [ -f "' + loadedDir + '/$l" ] && { [ -f "' + scratch + '/restarted" ] && echo "pid = 4243" || echo "pid = 4242"; exit 0; } || exit 113 ;;',
  '  bootstrap) l=$(basename "$3" .plist); : > "' + loadedDir + '/$l"; exit 0 ;;',
  '  bootout) l=$(basename "$2"); rm -f "' + loadedDir + '/$l"; exit 0 ;;',
  "esac",
  "exit 0",
  "",
].join("\n"));
chmodSync(launchctl, 0o755);

const saved = { launchctl: process.env.MISSION_LAUNCHCTL_BIN, home: process.env.HOME };
process.env.MISSION_LAUNCHCTL_BIN = launchctl;
after(() => {
  for (const [key, value] of [["MISSION_LAUNCHCTL_BIN", saved.launchctl], ["HOME", saved.home]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function machine() {
  const home = tempDir("mission-service-home-");
  const bundle = join(home, "Applications", "Mission Control.app");
  const executable = join(bundle, "Contents", "MacOS", "Mission Control");
  const appRoot = join(bundle, "Contents", "Resources", "app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(executable, "#!/bin/sh\n");
  const state = join(home, "state");
  mkdirSync(state, { recursive: true });
  for (const name of readdirSync(loadedDir)) rmSync(join(loadedDir, name), { force: true });
  rmSync(callLog, { force: true });
  rmSync(join(scratch, "restarted"), { force: true });
  rmSync(join(scratch, "fail-bootstrap"), { force: true });
  const env: Record<string, string> = { MISSION_LAUNCHCTL_BIN: launchctl, MISSION_API_TOKEN: "fake-token", HOME: home, MISSION_HOME: state, MISSION_APP_EXECUTABLE: executable, MISSION_APP_ROOT: appRoot };
  const run = async (envOverride: Record<string, string>, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { ...env, ...envOverride }, cwd: home, stdinIsTty: false };
    const code = await runCli(argv, io);
    return { code, out: out.join(""), err: err.join("") };
  };
  const calls = (): string => (existsSync(callLog) ? readFileSync(callLog, "utf8") : "");
  return { home, executable, appRoot, state, env, run, calls };
}

test("mctl service installs, reports loaded and healthy, restarts and uninstalls", async () => {
  const m = machine();
  // The fake launchctl reports pid 4242, and the service only counts as healthy when that process answers.
  const daemon = createFakeDaemon({ flag: false, routes: { "GET /api/health": () => ({ body: { ok: true, pid: existsSync(join(scratch, "restarted")) ? 4243 : 4242 } }) } });
  const { port } = await daemon.listen();
  try {
    const live = { MISSION_PORT: String(port) };
    const installed = await m.run(live, "service", "install", "--yes");
    assert.equal(installed.code, 0, installed.err);
    assert.match(installed.out, /com\.mission-control\.daemon\.plist/);
    assert.match(installed.out, /spend model tokens unattended/, "--yes still shows what it enables");
    assert.match(installed.out, /com\.mission-control\.foreman\.plist/);
    assert.deepEqual(readdirSync(loadedDir).sort(), [DAEMON_LABEL, FOREMAN_LABEL]);
    const plist = readFileSync(plistPathFor(m.home, DAEMON_LABEL), "utf8");
    assert.equal(plistExecutable(plist), m.executable);
    assert.match(plist, /ELECTRON_RUN_AS_NODE/);

    const status = await m.run(live, "service", "status");
    assert.equal(status.code, 0);
    assert.match(status.out, /com\.mission-control\.daemon: loaded \(pid 4242\)/);
    assert.match(status.out, /service: loaded and healthy/);

    const silent = await m.run({ MISSION_PORT: "1" }, "service", "status");
    assert.equal(silent.code, 1);
    assert.match(silent.out, /service: loaded, but the launchd daemon does not answer/);

    const restarted = await m.run(live, "service", "restart");
    assert.equal(restarted.code, 0);
    assert.match(m.calls(), /kill SIGTERM gui\/\d+\/com\.mission-control\.daemon/);
    assert.match(m.calls(), /kill SIGTERM gui\/\d+\/com\.mission-control\.foreman/);

    const removed = await m.run(live, "service", "uninstall");
    assert.equal(removed.code, 0);
    assert.match(removed.out, /Stopped and removed the background service/);
    assert.deepEqual(readdirSync(loadedDir), []);
    assert.equal(existsSync(plistPathFor(m.home, DAEMON_LABEL)), false);
    assert.equal((await m.run(live, "service", "status")).code, 3);
  } finally {
    await daemon.close();
  }
});

test("mctl setup --service --yes installs and starts the service, then goes on to the setup steps", async () => {
  const m = machine();
  const daemon = createFakeDaemon();
  const claude = createFakeClaude();
  const { port } = await daemon.listen();
  try {
    const result = await m.run({ MISSION_PORT: String(port), MISSION_CLAUDE_BIN: claude.path, PATH: "", MISSION_API_TOKEN: "fake-token" }, "setup", "--service", "--yes");
    assert.match(result.out, /ok {4}service: installed and started the background service/);
    assert.match(result.out, /daemon: /, "the ordinary setup steps ran after the install");
    assert.deepEqual(readdirSync(loadedDir).sort(), [DAEMON_LABEL, FOREMAN_LABEL]);
    assert.equal((await m.run({ MISSION_PORT: String(port) }, "setup", "--service", "--off")).code, 2, "--off and --service do not combine");
  } finally {
    await daemon.close();
    claude.cleanup();
  }
});

test("mctl setup --service --yes from a shell that names no port still configures the daemon the installed service runs on", async () => {
  const m = machine();
  const daemon = createFakeDaemon();
  const claude = createFakeClaude();
  const { port } = await daemon.listen();
  try {
    // The service was installed earlier with a custom port; this shell does not name one.
    assert.equal((await m.run({ MISSION_PORT: String(port) }, "service", "install", "--yes")).code, 0);
    const result = await m.run({ MISSION_CLAUDE_BIN: claude.path, PATH: "", MISSION_API_TOKEN: "fake-token" }, "setup", "--service", "--yes");
    assert.match(result.out, /ok {4}service: installed and started/);
    assert.match(result.out, new RegExp("ok {4}daemon: Mission Control answers at http://127\\.0\\.0\\.1:" + port + "/"), "the setup steps reached the installed service's port, not the default one");
  } finally {
    await daemon.close();
    claude.cleanup();
  }
});

test("install failures reach the CLI, the route and the panel: bootstrap failure, foreign plist, and an app that is not packaged", async () => {
  const m = machine();
  // launchctl refuses to load a job.
  writeFileSync(join(scratch, "fail-bootstrap"), "");
  const refused = await m.run({}, "service", "install", "--yes");
  assert.equal(refused.code, 1);
  assert.match(refused.err, /launchctl could not load com\.mission-control\.foreman: Bootstrap failed: 5: boom/);
  rmSync(join(scratch, "fail-bootstrap"));

  const app = new Hono();
  registerBackgroundServiceRoutes(app, { env: m.env, home: m.home, defer: () => {}, installEnabled: () => true });
  const post = (body: unknown) => app.request("/api/service/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  writeFileSync(join(scratch, "fail-bootstrap"), "");
  const failed = await post({ consent: true });
  assert.equal(failed.status, 500);
  assert.match(((await failed.json()) as { message: string }).message, /boom/);
  rmSync(join(scratch, "fail-bootstrap"));

  // A plist at our label that we did not write is never overwritten.
  const foreign = plistPathFor(m.home, FOREMAN_LABEL);
  mkdirSync(join(m.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(foreign, "<plist>someone else</plist>");
  const cli = await m.run({}, "service", "install", "--yes");
  assert.equal(cli.code, 1);
  assert.match(cli.err, /was not written by Mission Control/);
  const route = await post({ consent: true });
  assert.equal(route.status, 409);
  assert.equal(readFileSync(foreign, "utf8"), "<plist>someone else</plist>");
  rmSync(foreign);

  // Not a packaged app: the daemon was not started by one, so there is nothing to register.
  const bare = { HOME: m.home, MISSION_HOME: m.state };
  const notPackaged = await m.run({ MISSION_APP_EXECUTABLE: "", MISSION_APP_ROOT: "" }, "service", "install", "--yes");
  assert.equal(notPackaged.code, 1);
  assert.match(notPackaged.err, /not a packaged app/);
  const bareApp = new Hono();
  registerBackgroundServiceRoutes(bareApp, { env: bare, home: m.home, defer: () => {}, installEnabled: () => true });
  const read = await (await bareApp.request("/api/service")).json() as { installProblem: string | null };
  assert.match(read.installProblem ?? "", /not a packaged app/);
  const bareInstall = await bareApp.request("/api/service/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ consent: true }) });
  assert.equal(bareInstall.status, 500);
  assert.deepEqual(readdirSync(loadedDir), []);
});

test("the shell only attaches to a service Mission Control wrote, and a legacy job does not count", async () => {
  const m = machine();
  assert.equal(serviceRegistered(m.home), false);
  mkdirSync(join(m.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPathFor(m.home, DAEMON_LABEL), "<plist>/repo/scripts/start-service.mjs</plist>");
  assert.equal(serviceRegistered(m.home), false, "the legacy npm job is not a registered service");
  writeFileSync(plistPathFor(m.home, DAEMON_LABEL), "<plist>someone else</plist>");
  assert.equal(serviceRegistered(m.home), false);
  rmSync(plistPathFor(m.home, DAEMON_LABEL));
  await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: m.state, ld: launchd({ uid: 501 }), sleep: async () => {} });
  assert.equal(serviceRegistered(m.home), true);
});

test("restart loads a job that is installed but not loaded instead of kickstarting it", async () => {
  const m = machine();
  const ld = launchd({ uid: 501 });
  await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: m.state, ld, sleep: async () => {} });
  for (const name of readdirSync(loadedDir)) rmSync(join(loadedDir, name));
  rmSync(callLog, { force: true });
  await restartService({ home: m.home, ld });
  assert.match(m.calls(), /bootstrap gui\/\d+ .*com\.mission-control\.daemon\.plist/);
  assert.match(m.calls(), /bootstrap gui\/\d+ .*com\.mission-control\.foreman\.plist/);
  assert.doesNotMatch(m.calls(), /kickstart/);
  assert.equal(readdirSync(loadedDir).length, 2);
});

test("a shell that cannot load or restart the service logs why and keeps waiting rather than throwing", async () => {
  for (const first of ["unreachable", "incompatible"] as const) {
    const lines: string[] = [];
    const attached = await attachToService({
      compatibility: async () => first,
      load: async () => { throw new Error("launchctl said no (load)"); },
      restart: async () => { throw new Error("launchctl said no (restart)"); },
      sleep: async () => {},
      timeoutMs: 5,
      log: (line) => lines.push(line),
    });
    assert.equal(attached.adopted, true);
    assert.match(lines.join("\n"), first === "unreachable" ? /launchctl said no \(load\)/ : /launchctl said no \(restart\)/);
    assert.match(lines.join("\n"), /did not answer in time/);
  }
});

test("the doctor row names a legacy job and an app that is gone", async () => {
  const m = machine();
  const deps = resolveDeps({ home: m.home, env: m.env, serviceLaunchd: launchd({ uid: 501 }), serviceHealth: async () => true });
  mkdirSync(join(m.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPathFor(m.home, DAEMON_LABEL), "<plist>/repo/scripts/start-service.mjs</plist>");
  const legacy = await checkForemanLaunchAgent(deps);
  assert.equal(legacy.status, "warn");
  assert.match(legacy.message, /legacy `npm run install-service` job, which never runs Foreman/);
  assert.match(legacy.fix ?? "", /--replace-legacy/);
  rmSync(plistPathFor(m.home, DAEMON_LABEL));

  await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: m.state, ld: launchd({ uid: 501 }), sleep: async () => {} });
  assert.equal((await checkForemanLaunchAgent(deps)).status, "ok");
  rmSync(m.executable);
  const gone = await checkForemanLaunchAgent(deps);
  assert.equal(gone.status, "warn");
  assert.match(gone.message, /points at an app that is gone/);
});

test("the update helper's real service wrappers stop the jobs, follow the new bundle's binary, skip empty resumes and swallow failures", async () => {
  const m = machine();
  process.env.HOME = m.home;
  const logPath = join(m.state, "update.log");
  const ops = realApplyOperations(logPath) as unknown as {
    suspendService: () => Promise<string[]>;
    resumeService: (labels: string[], appPath: string) => Promise<void>;
  };
  await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: m.state, ld: launchd({ uid: 501 }), sleep: async () => {} });

  const labels = await ops.suspendService();
  assert.deepEqual(labels, [FOREMAN_LABEL, DAEMON_LABEL], "Foreman is stopped first");
  assert.deepEqual(readdirSync(loadedDir), []);
  assert.deepEqual(await ops.suspendService(), [], "nothing loaded, nothing to resume later");

  // The update installs a bundle whose app binary sits at a different path.
  const newBundle = join(m.home, "Applications2", "Mission Control.app");
  const newExecutable = join(newBundle, "Contents", "MacOS", "Mission Control");
  mkdirSync(join(newBundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(newExecutable, "#!/bin/sh\n");
  rmSync(callLog, { force: true });
  await ops.resumeService([], newBundle);
  assert.equal(m.calls(), "", "no labels, no launchctl call");
  assert.equal(plistExecutable(readFileSync(plistPathFor(m.home, DAEMON_LABEL), "utf8")), m.executable, "and the plist is untouched");

  await ops.resumeService(labels, newBundle);
  for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) {
    assert.equal(plistExecutable(readFileSync(plistPathFor(m.home, label), "utf8")), newExecutable);
  }
  assert.deepEqual(readdirSync(loadedDir).sort(), [DAEMON_LABEL, FOREMAN_LABEL]);
  const boots = m.calls().split("\n").filter((l) => l.startsWith("bootstrap"));
  assert.match(boots[0]!, /com\.mission-control\.daemon/, "the daemon comes back before Foreman");
  assert.match(boots[1]!, /com\.mission-control\.foreman/);

  // A failure while resuming is logged and never thrown: the update must not fail because of it.
  await ops.suspendService();
  const plist = plistPathFor(m.home, DAEMON_LABEL);
  chmodSync(plist, 0o444);
  const rolledBack = join(m.home, "Applications3", "Mission Control.app");
  mkdirSync(join(rolledBack, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(rolledBack, "Contents", "MacOS", "Mission Control"), "#!/bin/sh\n");
  await assert.doesNotReject(ops.resumeService(labels, rolledBack));
  assert.match(readFileSync(logPath, "utf8"), /could not restart the background service/);
  chmodSync(plist, 0o644);
});

test("setup --off finds a custom endpoint and removes both jobs even on a repeated disable", async () => {
  const m = machine();
  const daemon = createFakeDaemon({ flag: false });
  const { port } = await daemon.listen();
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      const install = await m.run({ MISSION_PORT: String(port) }, "service", "install", "--yes");
      assert.equal(install.code, 0, install.err);
      assert.equal(readdirSync(loadedDir).length, 2);
      const off = await m.run({}, "setup", "--off");
      assert.equal(off.code, 0, off.err + off.out);
      assert.deepEqual(readdirSync(loadedDir), []);
      for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) assert.equal(existsSync(plistPathFor(m.home, label)), false);
    }
  } finally { await daemon.close(); }
});

test("mctl service status reports an unavailable launchd check separately from verified absence", async () => {
  const m = machine();
  const deny = join(scratch, "deny-print");
  writeFileSync(deny, "");
  try {
    const result = await m.run({}, "service", "status");
    assert.equal(result.code, 1);
    assert.match(result.out, /unverified: access denied/);
    assert.doesNotMatch(result.out, /not installed/);
  } finally {
    rmSync(deny, { force: true });
  }
  assert.equal((await m.run({}, "service", "status")).code, 3);
});

test("offline restart cannot load owned jobs with Headless mode off", async () => {
  const m = machine();
  const daemon = createFakeDaemon({ flag: false });
  const { port } = await daemon.listen();
  await daemon.close();
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot,
    stateDir: m.state, env: { MISSION_PORT: String(port) } })).ok);
  for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) rmSync(join(loadedDir, label));
  rmSync(callLog);
  const status = await m.run({}, "service", "status");
  assert.match(status.out, /mctl service install --yes/);
  assert.doesNotMatch(status.out, /mctl service restart/);
  const result = await m.run({ MISSION_PORT: String(port) }, "service", "restart");
  assert.equal(result.code, 1);
  assert.match(result.err, /Headless mode/);
  assert.doesNotMatch(m.calls(), /bootstrap|kill|kickstart/);
  assert.deepEqual(readdirSync(loadedDir), []);
});

test("CLI installation excludes uninstall until the daemon confirms the flag write", async t => {
  const m = machine();
  const daemon = createFakeDaemon({ flag: false });
  const { port } = await daemon.listen();
  t.after(() => daemon.close());
  const live = { MISSION_PORT: String(port) };
  const request = globalThis.fetch;
  let attempt: Awaited<ReturnType<typeof m.run>> | undefined;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (init?.method === "PUT") attempt = await m.run(live, "service", "uninstall");
    return request(input, init);
  });
  const installed = await m.run(live, "service", "install", "--yes");
  assert.equal(installed.code, 0, installed.err);
  assert.equal(attempt?.code, 1);
  assert.match(attempt.err, /Another service change is in progress/);
  assert.deepEqual(readdirSync(loadedDir).sort(), [DAEMON_LABEL, FOREMAN_LABEL]);
  assert.equal((await m.run(live, "service", "uninstall")).code, 0);
});

test("a detached removal through a symlink excludes CLI install after the old daemon exits", async t => {
  const m = machine();
  const worker = join(m.home, "launchd-service.mjs");
  symlinkSync(resolve("scripts/launchd-service.mjs"), worker);
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: m.state })).ok);
  const pause = join(scratch, "pause");
  writeFileSync(pause, "");
  try {
    // The launching process exits. The removal worker pauses in its last print after both bootouts.
    execFileSync(process.execPath, ["-e", `
      require("node:child_process").spawn(process.execPath, [process.argv[1], "--remove-owned"],
        { detached: true, stdio: "ignore" }).unref();
    `, worker], { env: { ...process.env, ...m.env } });
    await t.waitFor(() => assert.ok(existsSync(join(scratch, "checking"))));
    assert.deepEqual(readdirSync(loadedDir), []);
    assert.ok(existsSync(plistPathFor(m.home, DAEMON_LABEL)));
    const attempt = await m.run({ MISSION_PORT: "1" }, "service", "install", "--yes");
    assert.equal(attempt.code, 1);
    assert.match(attempt.err, /Another service change is in progress/);
  } finally { rmSync(pause, { force: true }); }
  await t.waitFor(() => assert.ok(!existsSync(plistPathFor(m.home, DAEMON_LABEL))));
  assert.deepEqual(readdirSync(loadedDir), []);
});

test("a rapid off then on does not cancel accepted removal or imply install consent", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const m = machine();
  const env = process.env;
  process.env = { ...env, ...m.env, MISSION_HOME: env.HARNESS_HOME };
  t.after(() => { process.env = env; });
  const set = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled });
  set(true);
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: env.HARNESS_HOME! })).ok);
  const app = new Hono();
  const queue: Array<() => Promise<unknown>> = [];
  registerBackgroundServiceRoutes(app, { defer: work => queue.push(work) });
  set(false);
  set(true);
  assert.equal(queue.length, 1);
  await queue.shift()!();
  assert.deepEqual(readdirSync(loadedDir), []);
  assert.equal((await (await app.request("/api/service")).json()).state, "not-installed");
});

for (const startup of [true, false]) test(`${startup ? "startup" : "setup --off"} removes owned Foreman beside a legacy daemon`, async t => {
  const m = machine();
  const daemon = createFakeDaemon({ flag: false });
  const { port } = await daemon.listen();
  t.after(() => daemon.close());
  const ld = launchd();
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: startup ? process.env.HARNESS_HOME! : m.state, env: { MISSION_PORT: String(port) }, ld })).ok);
  const legacy = "<plist>/repo/scripts/start-service.mjs</plist>";
  writeFileSync(plistPathFor(m.home, DAEMON_LABEL), legacy);
  if (startup) {
    const env = process.env;
    process.env = { ...env, ...m.env, MISSION_HOME: env.HARNESS_HOME };
    t.after(() => { process.env = env; });
    const queue: Array<() => Promise<unknown>> = [];
    registerBackgroundServiceRoutes(new Hono(), { ld, installEnabled: () => false, defer: work => queue.push(work) });
    await queue.shift()!();
  } else {
    const result = await m.run({ MISSION_PORT: String(port) }, "setup", "--off");
    assert.equal(result.code, 0, result.err);
  }
  assert.deepEqual(readdirSync(loadedDir), [DAEMON_LABEL]);
  assert.equal(existsSync(plistPathFor(m.home, FOREMAN_LABEL)), false);
  assert.equal(readFileSync(plistPathFor(m.home, DAEMON_LABEL), "utf8"), legacy);
});

test("CLI refuses to disable, restart or uninstall jobs for another state directory or port", async t => {
  const m = machine();
  const other = createFakeDaemon({ flag: true });
  const { port } = await other.listen();
  t.after(() => other.close());
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot,
    stateDir: m.state, env: { MISSION_PORT: String(port) } })).ok);
  for (const env of [{ MISSION_HOME: tempDir("other-state-") }, { MISSION_PORT: "1" }] as Record<string, string>[]) {
    for (const args of [["setup", "--off"], ["service", "restart"], ["service", "uninstall"]]) {
      const result = await m.run(env, ...args);
      assert.equal(result.code, 1, result.err);
      assert.match(result.err, /state directory or port/);
    }
  }
  assert.deepEqual(other.requests, []);
  assert.doesNotMatch(m.calls(), /kill|bootout/);
  assert.deepEqual(readdirSync(loadedDir).sort(), [DAEMON_LABEL, FOREMAN_LABEL]);
});

test("replacement honors off then on while the old daemon exits during restart", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const m = machine();
  const env = process.env;
  process.env = { ...env, ...m.env, MISSION_HOME: env.HARNESS_HOME };
  t.after(() => { process.env = env; });
  const set = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled });
  set(true);
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir: env.HARNESS_HOME! })).ok);
  const old = new Hono();
  const work: Array<() => Promise<unknown>> = [];
  const ld = launchd();
  const marker = removalMarker(env.HARNESS_HOME!);
  registerBackgroundServiceRoutes(old, { defer: task => work.push(task), ld: {
    ...ld, terminate: async label => {
      const result = await ld.terminate(label);
      if (label === DAEMON_LABEL) {
        assert.ok(set(false).ok);
        assert.ok(existsSync(marker), "durable before acknowledging disable");
        assert.ok(set(true).ok);
      }
      return result;
    },
  } });
  assert.equal((await old.request("/api/service/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
  await work.shift()!();
  assert.ok(existsSync(marker));
  assert.equal(work.length, 1, "old daemon queued removal while restarting");
  work.length = 0; // process exit loses all deferred callbacks
  const deny = join(scratch, "deny-print");
  writeFileSync(deny, "");
  try {
    registerBackgroundServiceRoutes(new Hono(), { defer: task => work.push(task) });
    await work.shift()!();
    assert.ok(existsSync(marker), "unverified removal cannot settle the request");
  } finally { rmSync(deny, { force: true }); }
  const replacement = new Hono();
  registerBackgroundServiceRoutes(replacement, { defer: task => work.push(task) });
  assert.equal(work.length, 1);
  await work.shift()!();
  assert.deepEqual(readdirSync(loadedDir), []);
  registerBackgroundServiceRoutes(new Hono(), { defer: task => work.push(task) });
  assert.equal(work.length, 0, "verified removal settled the obligation");
  assert.equal(existsSync(marker), false);
});

test("CLI restart refuses an enabled flag from another PID on the installed port", async t => {
  const m = machine();
  const other = createFakeDaemon({ flag: true, routes: { "GET /api/health": () => ({ body: { ok: true, pid: 4243 } }) } });
  const { port } = await other.listen();
  t.after(() => other.close());
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot,
    stateDir: m.state, env: { MISSION_PORT: String(port) } })).ok);
  const result = await m.run({}, "service", "restart");
  assert.equal(result.code, 1);
  assert.doesNotMatch(m.calls(), /kill|kickstart/);
});

test("setup --off succeeds without probing unsupported launchd", async t => {
  const m = machine();
  const daemon = createFakeDaemon({ flag: true });
  const { port } = await daemon.listen();
  t.after(() => daemon.close());
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    const result = await m.run({ MISSION_PORT: String(port), MISSION_LAUNCHCTL_BIN: "" }, "setup", "--off");
    assert.equal(result.code, 0, result.err);
    assert.equal(m.calls(), "");
  } finally { Object.defineProperty(process, "platform", saved); }
});

test("manual removal survives daemon exit and reports a failed final check until retry with Headless enabled", async t => {
  const m = machine();
  const stateDir = process.env.HARNESS_HOME!;
  m.env.MISSION_HOME = stateDir;
  const marker = removalMarker(stateDir);
  const pause = join(scratch, "pause");
  const checking = join(scratch, "checking");
  const deny = join(scratch, "deny-print");
  rmSync(checking, { force: true });
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir })).ok);
  writeFileSync(pause, "");
  t.after(() => { for (const path of [pause, checking, deny]) rmSync(path, { force: true }); });
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { Hono } from "hono";
    import { existsSync } from "node:fs";
    import { registerBackgroundServiceRoutes } from "./src/server/background-service-routes.ts";
    const app = new Hono();
    const queue = [];
    registerBackgroundServiceRoutes(app, { installEnabled: () => true, defer: work => queue.push(work) });
    const response = await app.request("/api/service/uninstall", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    console.log(response.status, existsSync(process.argv[1]));
    void queue.shift()();
    const timer = setInterval(() => { if (existsSync(process.argv[2])) process.exit(0); }, 10);
  `, marker, checking], { timeout: 12_000, encoding: "utf8", env: {
    ...process.env, ...m.env, MISSION_APP_ROOT: resolve("."), MISSION_BACKGROUND_SERVICE: "1",
  } });
  writeFileSync(deny, "");
  rmSync(pause);
  assert.match(output, /200 true/);
  await t.waitFor(() => assert.match(readFileSync(marker, "utf8"), /access denied/), { timeout: 5000 });
  assert.ok(existsSync(plistPathFor(m.home, DAEMON_LABEL)));
  const env = process.env;
  process.env = { ...env, ...m.env };
  t.after(() => { process.env = env; });
  const app = new Hono();
  const queue: Array<() => Promise<unknown>> = [];
  registerBackgroundServiceRoutes(app, { installEnabled: () => true, defer: work => queue.push(work) });
  const read = async () => (await app.request("/api/service")).json();
  assert.match((await read()).lastFailure, /access denied/);
  rmSync(deny);
  const reported = await m.run({}, "service", "status");
  assert.equal(reported.code, 1);
  assert.match(reported.err, /access denied.*Retry mctl service uninstall/s);
  assert.equal((await app.request("/api/service/uninstall", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
  await queue.shift()!();
  assert.equal((await read()).state, "not-installed");
  assert.equal((await read()).lastFailure, null);
  assert.equal(existsSync(marker), false);
});

test("Settings accepts new consent after failed disable and verified CLI cleanup", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const m = machine();
  const env = process.env;
  const stateDir = env.HARNESS_HOME!;
  process.env = { ...env, ...m.env, MISSION_HOME: stateDir };
  const deny = join(scratch, "deny-print");
  t.after(() => { process.env = env; rmSync(deny, { force: true }); });
  assert.ok((await installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir })).ok);
  const set = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled });
  set(true);
  const app = new Hono();
  const queue: Array<() => Promise<unknown>> = [];
  registerBackgroundServiceRoutes(app, { defer: work => queue.push(work) });
  writeFileSync(deny, "");
  set(false);
  await queue.shift()!();
  const read = async () => (await app.request("/api/service")).json();
  assert.match((await read()).lastFailure, /access denied/);
  rmSync(deny);
  assert.equal((await m.run({ MISSION_HOME: stateDir }, "service", "uninstall")).code, 0);
  set(true);
  assert.equal((await read()).lastFailure, null);
  const result = await app.request("/api/service/install", { method: "POST", headers: { "content-type": "application/json" }, body: '{"consent":true}' });
  assert.equal(result.status, 200);
  assert.equal(readdirSync(loadedDir).length, 2);
});

test("startup removal leaves a notice for the next daemon and CLI until reinstall", async t => {
  const m = machine();
  const env = process.env;
  const stateDir = env.HARNESS_HOME!;
  m.env.MISSION_HOME = stateDir;
  process.env = { ...env, ...m.env };
  t.after(() => { process.env = env; });
  const install = () => installService({ home: m.home, executable: m.executable, appRoot: m.appRoot, stateDir });
  assert.ok((await install()).ok);
  const queue: Array<() => Promise<unknown>> = [];
  registerBackgroundServiceRoutes(new Hono(), { ld: launchd(), installEnabled: () => false, defer: work => queue.push(work) });
  await queue.shift()!();
  assert.deepEqual(readdirSync(loadedDir), []);
  const next = new Hono();
  registerBackgroundServiceRoutes(next, { env: m.env, installEnabled: () => false });
  const read = async () => (await (await next.request("/api/service")).json()).startupNotice;
  assert.match(await read(), /removed at startup/);
  assert.match((await m.run({}, "service", "status")).out, /removed at startup/);
  assert.ok((await install()).ok);
  assert.equal(await read(), undefined);
});

test("failed CLI flag confirmation restores the loaded legacy job it replaced", async t => {
  const m = machine();
  const daemon = createFakeDaemon({ token: "different-token" });
  const { port } = await daemon.listen();
  t.after(() => daemon.close());
  const path = plistPathFor(m.home, DAEMON_LABEL);
  mkdirSync(join(m.home, "Library", "LaunchAgents"), { recursive: true });
  const legacy = "<plist>/repo/scripts/start-service.mjs</plist>";
  writeFileSync(path, legacy);
  writeFileSync(join(loadedDir, DAEMON_LABEL), "");
  const result = await m.run({ MISSION_PORT: String(port) }, "service", "install", "--yes", "--replace-legacy");
  assert.equal(result.code, 1);
  assert.match(result.err, /401.*Restored/);
  assert.deepEqual(readdirSync(loadedDir), [DAEMON_LABEL]);
  assert.equal(readFileSync(path, "utf8"), legacy);
  assert.equal(existsSync(plistPathFor(m.home, FOREMAN_LABEL)), false);
});

test("a rejected disable rolls back only its own removal request", async t => {
  const { applyFeatureFlagIntent, beforeFeatureDisable, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const m = machine();
  const env = process.env;
  const state = env.HARNESS_HOME!;
  process.env = { ...env, ...m.env, MISSION_HOME: state };
  const marker = removalMarker(state);
  t.after(() => { process.env = env; rmSync(marker, { force: true }); });
  const id = "headless-mode";
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  registerBackgroundServiceRoutes(new Hono(), { ld: launchd(), defer: () => {} });
  const unsubscribe = beforeFeatureDisable(id, () => { throw Error("commit refused"); });
  t.after(unsubscribe);
  const disable = () => applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
  assert.throws(disable, /commit refused/);
  assert.equal(featureEnabled(id), true);
  assert.equal(existsSync(marker), false);
  writeFileSync(marker, "failed: earlier uninstall");
  assert.throws(disable, /commit refused/);
  assert.equal(readFileSync(marker, "utf8"), "failed: earlier uninstall");
});
