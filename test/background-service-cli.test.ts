import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";
import { realApplyOperations } from "../scripts/apply-update.mjs";
import {
  DAEMON_LABEL, FOREMAN_LABEL, installService, launchd, plistExecutable, plistPathFor, restartService,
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
  'case "$1" in',
  '  print) l=$(basename "$2"); [ -f "' + loadedDir + '/$l" ] && { echo "pid = 4242"; exit 0; } || exit 113 ;;',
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
  rmSync(join(scratch, "fail-bootstrap"), { force: true });
  const env: Record<string, string> = { HOME: home, MISSION_HOME: state, MISSION_APP_EXECUTABLE: executable, MISSION_APP_ROOT: appRoot };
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
  const daemon = createFakeDaemon({ routes: { "GET /api/health": () => ({ body: { ok: true, pid: 4242 } }) } });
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
    assert.match(m.calls(), /kickstart -k gui\/\d+\/com\.mission-control\.daemon/);
    assert.match(m.calls(), /kickstart -k gui\/\d+\/com\.mission-control\.foreman/);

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
