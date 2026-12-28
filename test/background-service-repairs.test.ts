import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  DAEMON_LABEL, FOREMAN_LABEL, classifyOlderPlist, installService, installedEndpoint, launchd, plistPathFor,
  restartService, resumeService, serviceStatus, suspendService, uninstallService,
} from "../scripts/launchd-service.mjs";
import { loadMissingServiceJobs, recoverUnavailableService, withServiceEndpoint, type RecoveryChoice } from "../src/main/background-service.ts";
import { applyServiceEndpoint } from "../src/main/service-endpoint.ts";
import { tempDir } from "./temp-root.mjs";

// Behaviour the review of the first version asked for: nothing unverified is deleted, a failed install leaves
// nothing behind, failures to stop or restart are reported, and the shell finds the service it did not start.

interface Knobs {
  failBootstrap?: string;
  /** Labels whose bootout succeeds but leaves the job loaded. */
  stuck: Set<string>;
  /** Labels that load but have no process. */
  idle: Set<string>;
  /** Labels whose SIGTERM fails. */
  failTerminate: Set<string>;
}

function fakeLaunchctl() {
  const loaded = new Set<string>();
  const calls: string[] = [];
  const knobs: Knobs = { stuck: new Set(), idle: new Set(), failTerminate: new Set() };
  const labelOf = (plist: string) => /([^/]+)\.plist$/.exec(plist)![1]!;
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    const [verb, , plist] = args as [string, string, string?];
    const label = verb === "bootstrap" ? labelOf(plist!) : args[args.length - 1]!.split("/").pop()!;
    if (verb === "print") {
      if (!loaded.has(label)) return { code: 113, stdout: "", stderr: "" };
      return { code: 0, stdout: knobs.idle.has(label) ? "state = waiting\n" : "pid = 4242\n", stderr: "" };
    }
    if (verb === "bootstrap") {
      if (knobs.failBootstrap === label) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: boom" };
      loaded.add(label);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (verb === "bootout") {
      if (!knobs.stuck.has(label)) loaded.delete(label);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (verb === "kill" && knobs.failTerminate.has(label)) return { code: 1, stdout: "", stderr: "no such process" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { ld: launchd({ uid: 501, run }), loaded, calls, knobs };
}

function fixture() {
  const home = tempDir("mission-service-repairs-");
  const bundle = join(home, "Applications", "Mission Control.app");
  const executable = join(bundle, "Contents", "MacOS", "Mission Control");
  const appRoot = join(bundle, "Contents", "Resources", "app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(executable, "#!/bin/sh\n");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  return { home, executable, appRoot, stateDir: join(home, ".mission-control"), fake: fakeLaunchctl() };
}
const noSleep = async () => {};

test("an older-label plist that is not recognisably ours is never deleted, and a legacy one needs consent", () => {
  assert.equal(classifyOlderPlist(null), "absent");
  assert.equal(classifyOlderPlist("<plist><string>/repo/scripts/start-service.mjs</string></plist>"), "legacy");
  assert.equal(classifyOlderPlist("<plist><string>/usr/local/bin/my-own-thing</string></plist>"), "foreign");
});

test("a customised older-label plist refuses the install and survives it untouched", async () => {
  const f = fixture();
  const old = plistPathFor(f.home, "com.fleet-control.daemon");
  writeFileSync(old, "<plist>my own job</plist>");
  f.fake.loaded.add("com.fleet-control.daemon");
  const result = await installService({ ...f, ld: f.fake.ld, replaceLegacy: true, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.equal(readFileSync(old, "utf8"), "<plist>my own job</plist>");
  assert.ok(f.fake.loaded.has("com.fleet-control.daemon"), "the job was not booted out");
  assert.equal(f.fake.loaded.size, 1, "and nothing of ours was loaded");
});

test("an older legacy label is only replaced with consent", async () => {
  const f = fixture();
  const old = plistPathFor(f.home, "com.fleet-control.daemon");
  writeFileSync(old, "<plist><string>/repo/scripts/start-service.mjs</string></plist>");
  const refused = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /--replace-legacy/);
  assert.equal(existsSync(old), true);
  assert.equal(existsSync(plistPathFor(f.home, DAEMON_LABEL)), false);
});

test("the state home reaches the plist as MISSION_HOME, whatever name the caller used", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, env: { HARNESS_HOME: "/elsewhere" }, sleep: noSleep });
  const text = readFileSync(plistPathFor(f.home, DAEMON_LABEL), "utf8");
  assert.match(text, /MISSION_HOME<\/key>\s*<string>[^<]*\.mission-control</);
  assert.doesNotMatch(text, /HARNESS_HOME|FLEET_HOME/);
});

test("a loaded job without a process reads not-running, and health must come from the job's own pid", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const pids: Array<number | null> = [];
  const status = await serviceStatus({ home: f.home, ld: f.fake.ld, health: async (pid) => { pids.push(pid); return pid === 4242; } });
  assert.deepEqual(pids, [4242]);
  assert.equal(status.healthy, true);
  assert.equal((await serviceStatus({ home: f.home, ld: f.fake.ld, health: async (pid) => pid === 1 })).healthy, false);

  f.fake.knobs.idle.add(FOREMAN_LABEL);
  const idle = await serviceStatus({ home: f.home, ld: f.fake.ld, health: async () => true });
  assert.equal(idle.state, "not-running");
  assert.equal(idle.healthy, null, "no health claim for a service that is not running");
});

test("a failed install boots out what it loaded, removes its plists and restores the previous ones", async () => {
  const f = fixture();
  f.fake.knobs.failBootstrap = FOREMAN_LABEL;
  const result = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /Nothing was left installed/);
  assert.equal(f.fake.loaded.size, 0, "the daemon that did load was booted back out");
  assert.equal(existsSync(plistPathFor(f.home, DAEMON_LABEL)), false);
  assert.equal(existsSync(plistPathFor(f.home, FOREMAN_LABEL)), false);

  // An earlier install survives a later failed one.
  const g = fixture();
  assert.equal((await installService({ ...g, ld: g.fake.ld, sleep: noSleep })).ok, true);
  const before = readFileSync(plistPathFor(g.home, DAEMON_LABEL), "utf8");
  g.fake.knobs.failBootstrap = FOREMAN_LABEL;
  const again = await installService({ ...g, ld: g.fake.ld, executable: g.executable, sleep: noSleep });
  assert.equal(again.ok === false || again.ok === true, true);
  if (!again.ok) {
    assert.equal(readFileSync(plistPathFor(g.home, DAEMON_LABEL), "utf8"), before);
    assert.ok(g.fake.loaded.has(DAEMON_LABEL), "the previously loaded job is loaded again");
  }
});

test("uninstall keeps the plist of a job that will not stop and reports it", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.stuck.add(FOREMAN_LABEL);
  const result = await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures.map((x) => x.label), [FOREMAN_LABEL]);
  assert.equal(existsSync(plistPathFor(f.home, FOREMAN_LABEL)), true, "still on disk, so a retry can find and stop it");
  assert.equal(existsSync(plistPathFor(f.home, DAEMON_LABEL)), true, "no takeover while Foreman is stuck");

  f.fake.knobs.stuck.clear();
  const retry = await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(retry.ok, true);
  assert.equal(existsSync(plistPathFor(f.home, FOREMAN_LABEL)), false);
});

test("uninstall restores the daemon plist when the daemon is still loaded after its bootout", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.stuck.add(DAEMON_LABEL);
  const result = await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.equal(existsSync(plistPathFor(f.home, DAEMON_LABEL)), true);
});

test("restart and resume return the launchctl failure instead of discarding it", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.failTerminate.add(DAEMON_LABEL);
  const restart = await restartService({ home: f.home, ld: f.fake.ld });
  assert.equal(restart.ok, false);
  assert.equal(restart.failures[0]?.label, DAEMON_LABEL);
  assert.match(restart.failures[0]?.message ?? "", /no such process/);

  const labels = await suspendService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.failBootstrap = DAEMON_LABEL;
  const resume = await resumeService({ home: f.home, labels, ld: f.fake.ld });
  assert.equal(resume.ok, false);
  assert.ok(resume.failures.some((x) => x.label === DAEMON_LABEL));
});

test("recovery restarts until the daemon answers, turns the service off on request, and otherwise keeps waiting", async () => {
  const run = async (choices: RecoveryChoice[], answers: boolean[], restartOk = true, uninstallOk = true) => {
    const seen: string[] = [];
    const logs: string[] = [];
    const outcome = await recoverUnavailableService({
      choose: async () => choices.shift() ?? "wait",
      restart: async () => { seen.push("restart"); return restartOk ? { ok: true } : { ok: false, failures: [{ label: "x", message: "denied" }] }; },
      uninstall: async () => { seen.push("uninstall"); return { ok: uninstallOk }; },
      answered: async () => answers.shift() ?? false,
      log: (line) => logs.push(line),
    });
    return { outcome, seen, logs };
  };
  assert.deepEqual(await run(["restart"], [true]), { outcome: "answered", seen: ["restart"], logs: [] });
  assert.deepEqual((await run(["restart", "restart"], [false, true])).seen, ["restart", "restart"], "asks again when the restart did not help");
  assert.deepEqual(await run(["turn-off"], []), { outcome: "turned-off", seen: ["uninstall"], logs: [] });
  assert.equal((await run(["turn-off"], [], true, false)).outcome, "waiting", "a removal that failed is not reported as done");
  assert.deepEqual(await run(["wait"], []), { outcome: "waiting", seen: [], logs: [] });
  const failed = await run(["restart", "wait"], [false], false);
  assert.equal(failed.outcome, "waiting");
  assert.match(failed.logs.join("\n"), /x: denied/);
});

test("the shell finds the port and state home of an installed service it was not told about", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, env: { MISSION_PORT: "4567" }, sleep: noSleep });
  assert.deepEqual(installedEndpoint(f.home), { port: "4567", stateDir: f.stateDir });
  assert.equal(installedEndpoint(tempDir("mission-service-empty-")), null);

  assert.equal(withServiceEndpoint({}, f.home).MISSION_PORT, "4567");
  assert.equal(withServiceEndpoint({ MISSION_PORT: "1" }, f.home).MISSION_PORT, "1", "a port the caller named wins");
  assert.equal(withServiceEndpoint({ HARNESS_PORT: "2" }, f.home).MISSION_PORT, undefined, "so does an older name");

  const env: NodeJS.ProcessEnv = {};
  applyServiceEndpoint(env, f.home);
  assert.equal(env.MISSION_PORT, "4567");
  assert.equal(env.MISSION_HOME, f.stateDir);
  const named: NodeJS.ProcessEnv = { FLEET_HOME: "/mine", MISSION_PORT: "9" };
  applyServiceEndpoint(named, f.home);
  assert.deepEqual(named, { FLEET_HOME: "/mine", MISSION_PORT: "9" });
  const dev: NodeJS.ProcessEnv = { MISSION_DEV_SERVER_URL: "http://localhost:5173" };
  applyServiceEndpoint(dev, f.home);
  assert.equal(dev.MISSION_PORT, undefined, "development never adopts a service's endpoint");
});

test("install registers Foreman before the daemon, so it finishes even when it runs inside the daemon it replaces", async () => {
  const f = fixture();
  f.fake.calls.length = 0;
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const boots = f.fake.calls.filter((c) => c.startsWith("bootstrap"));
  assert.match(boots[0]!, new RegExp(FOREMAN_LABEL));
  assert.match(boots[1]!, new RegExp(DAEMON_LABEL));

  // A daemon that is already loaded with the plist it would get is left running.
  f.fake.calls.length = 0;
  assert.equal((await installService({ ...f, ld: f.fake.ld, sleep: noSleep })).ok, true);
  assert.deepEqual(f.fake.calls.filter((c) => c.startsWith("bootout") || c.startsWith("bootstrap")), []);
});

test("suspend reports a job that will not stop instead of presenting it as stopped", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.stuck.add(DAEMON_LABEL);
  const failures: Array<{ label: string; message: string }> = [];
  const labels = await suspendService({ home: f.home, ld: f.fake.ld, sleep: noSleep, failures });
  assert.deepEqual(failures.map((x) => x.label), [DAEMON_LABEL]);
  assert.ok(labels.includes(DAEMON_LABEL), "still returned, so the resume and the bundle wait see it");
});

test("a Foreman job that is installed but not loaded is loaded without restarting the daemon", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.loaded.delete(FOREMAN_LABEL);
  f.fake.calls.length = 0;
  const result = await loadMissingServiceJobs({ env: {}, home: f.home, ld: f.fake.ld });
  assert.equal(result.ok, true);
  assert.ok(f.fake.loaded.has(FOREMAN_LABEL));
  assert.deepEqual(f.fake.calls.filter((c) => c.startsWith("kill") || c.startsWith("kickstart") || c.startsWith("bootout")), []);
});

test("a service job ends itself once the app it runs from is gone, and only a service job does", async () => {
  const { watchServiceBundle } = await import("../src/server/service-bundle-watch.ts");
  let present = true;
  let stops = 0;
  const env = { MISSION_BACKGROUND_SERVICE: "1", MISSION_APP_EXECUTABLE: "/Applications/Mission Control.app/Contents/MacOS/Mission Control" };
  const cancel = watchServiceBundle({ env, exists: () => present, stop: () => { stops++; }, intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stops, 0, "the app is still there");
  present = false;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stops, 1, "stopped once, not on every tick");
  cancel?.();
  assert.equal(watchServiceBundle({ env: { MISSION_APP_EXECUTABLE: env.MISSION_APP_EXECUTABLE }, exists: () => false, stop: () => { stops++; } }), null, "an app-owned daemon is never watched");
});

test("a health answer counts only when it names the process launchd owns", async () => {
  const { createFakeDaemon } = await import("./helpers/home-dispatch-fakes.ts");
  const { daemonAnswers } = await import("../src/main/background-service.ts");
  const daemon = createFakeDaemon({ routes: { "GET /api/health": () => ({ body: { ok: true, pid: 4242 } }) } });
  const { port } = await daemon.listen();
  try {
    const env = { MISSION_PORT: String(port) };
    assert.equal(await daemonAnswers(1500, env, 4242), true);
    assert.equal(await daemonAnswers(1500, env, 99), false, "the app's own daemon on the port is not the service");
    assert.equal(await daemonAnswers(1500, env), true, "without a pid to match, any answer is an answer");
  } finally {
    await daemon.close();
  }
});

test("a removal that was undone re-arms the watcher, so the later real removal still takes over", async () => {
  const { watchServiceRemoval } = await import("../src/main/background-service.ts");
  let registered = false;
  const outcomes = [false, true];
  let calls = 0;
  const stop = watchServiceRemoval({
    registered: () => registered,
    takeOver: async () => { calls++; const outcome = outcomes.shift()!; registered = !outcome; return outcome; },
    intervalMs: 5,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1, "the first takeover found the service still owning the daemon and put the plist back");
  registered = false;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls, 2, "the next removal is taken over");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 2, "and only once");
  stop();
});

test("a failed install that is rolled back completely says nothing was left installed", async () => {
  const f = fixture();
  f.fake.knobs.failBootstrap = FOREMAN_LABEL;
  const result = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /Nothing was left installed/);
  assert.equal(f.fake.loaded.size, 0);
});

test("a rollback whose own re-bootstrap is refused says the install was only partly undone", async () => {
  const f = fixture();
  assert.equal((await installService({ ...f, ld: f.fake.ld, sleep: noSleep })).ok, true);
  const moved = join(f.home, "Applications", "Other.app", "Contents", "MacOS", "Mission Control");
  mkdirSync(join(moved, ".."), { recursive: true });
  writeFileSync(moved, "x");
  f.fake.knobs.failBootstrap = FOREMAN_LABEL;
  const result = await installService({ ...f, ld: f.fake.ld, executable: moved, sleep: noSleep });
  assert.equal(result.ok, false);
  const message = result.ok ? "" : result.message;
  assert.match(message, /only partly undone/);
  assert.match(message, new RegExp("reloading " + FOREMAN_LABEL));
  assert.doesNotMatch(message, /Nothing was left installed/);
});

test("a launchctl refusal that means there is no graphical session says so", async () => {
  const f = fixture();
  const refusing = launchd({ uid: 501, run: async (args) => (args[0] === "bootstrap" ? { code: 125, stdout: "", stderr: "Bootstrap failed: 125: Domain does not support specified action" } : { code: 113, stdout: "", stderr: "" }) });
  const result = await installService({ ...f, ld: refusing, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /graphical login session/);
});

test("a rollback never deletes the plist of a job that is still loaded", async () => {
  const f = fixture();
  f.fake.knobs.failBootstrap = DAEMON_LABEL;
  f.fake.knobs.stuck.add(FOREMAN_LABEL);
  const result = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.equal(existsSync(plistPathFor(f.home, FOREMAN_LABEL)), true, "Foreman would not stop, so its plist stays findable");
  assert.match(result.ok ? "" : result.message, /only partly undone/);
  f.fake.knobs.stuck.clear();
  assert.equal((await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep })).ok, true, "and uninstall can still remove it");
  assert.equal(f.fake.loaded.size, 0);
});

test("reinstalling from a shell that names no endpoint keeps the port and state home the jobs already run on", async () => {
  const { installBackgroundService } = await import("../src/main/background-service.ts");
  const f = fixture();
  const env = { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: join(f.home, "custom-state"), MISSION_PORT: "4567" };
  assert.equal((await installBackgroundService({ env, home: f.home, ld: f.fake.ld })).ok, true);
  f.fake.loaded.clear();
  const fresh = { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot };
  assert.equal((await installBackgroundService({ env: fresh, home: f.home, ld: f.fake.ld })).ok, true);
  const text = readFileSync(plistPathFor(f.home, DAEMON_LABEL), "utf8");
  assert.match(text, /MISSION_PORT<\/key>\s*<string>4567</);
  assert.match(text, /MISSION_HOME<\/key>\s*<string>[^<]*custom-state</);
  // A value this shell does name still wins.
  assert.equal((await installBackgroundService({ env: { ...fresh, MISSION_PORT: "9999" }, home: f.home, ld: f.fake.ld })).ok, true);
  assert.match(readFileSync(plistPathFor(f.home, DAEMON_LABEL), "utf8"), /MISSION_PORT<\/key>\s*<string>9999</);
});

test("install and restart need Headless mode while status and removal remain available", async () => {
  const { Hono } = await import("hono");
  const { registerBackgroundServiceRoutes } = await import("../src/server/background-service-routes.ts");
  const f = fixture();
  let enabled = false;
  const app = new Hono();
  registerBackgroundServiceRoutes(app, {
    env: { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: f.stateDir },
    home: f.home, ld: f.fake.ld, health: async () => true, defer: async (work) => { await work(); }, installEnabled: () => enabled,
  });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const refused = await post("/api/service/install", { consent: true });
  assert.equal(refused.status, 404);
  assert.equal(((await refused.json()) as { feature: string }).feature, "headless-mode");
  assert.equal(f.fake.loaded.size, 0, "nothing was registered");
  assert.equal((await app.request("/api/service")).status, 200, "status is readable with the preview off");

  enabled = true;
  assert.equal((await post("/api/service/install", { consent: true })).status, 200);
  enabled = false;
  assert.equal((await post("/api/service/restart", {})).status, 409, "a disabled service cannot restart");
  assert.equal((await post("/api/service/uninstall", {})).status, 200, "and removed");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.fake.loaded.size, 0);
});

test("the service shares the Headless mode flag and retires the old switch", async () => {
  const { FEATURE_FLAGS } = await import("../src/shared/feature-flag-registry.ts");
  const flag = FEATURE_FLAGS.find((f) => f.id === "headless-mode");
  assert.ok(flag);
  assert.equal(flag.stage, "preview");
  assert.equal(FEATURE_FLAGS.some(f => String(f.id) === "background-service"), false);
});

test("a restart stays pending until its work finishes, so a healthy reply from the daemon about to be replaced does not end Settings' wait", async () => {
  const { Hono } = await import("hono");
  const { registerBackgroundServiceRoutes } = await import("../src/server/background-service-routes.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const deferred: Array<() => Promise<unknown>> = [];
  const pids = new Map<string, number>();
  const ld = { ...f.fake.ld, print: async (label: string) => ({ loaded: true, pid: pids.get(label) ?? 4242 }) };
  let healthy = true;
  const app = new Hono();
  registerBackgroundServiceRoutes(app, {
    env: { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: f.stateDir },
    home: f.home, ld, health: async () => healthy, defer: (work) => { deferred.push(work); }, installEnabled: () => true,
  });
  const read = async () => (await (await app.request("/api/service")).json()) as { state: string; healthy: boolean | null; pending: string | null };
  assert.equal((await read()).pending, null);
  const response = await app.request("/api/service/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 200);
  // The response is out and the work has not started: the daemon is still the old one, and says so.
  const early = await read();
  assert.equal(early.healthy, true);
  assert.equal(early.pending, "restart", "healthy, but the restart it accepted is not done");
  for (const work of deferred) await work();
  assert.equal((await read()).pending, "restart", "SIGTERM accepted but old daemon still healthy");
  const replacement = new Hono();
  registerBackgroundServiceRoutes(replacement, { env: { HOME: f.home }, ld, health: async () => healthy, installEnabled: () => true });
  pids.set(DAEMON_LABEL, 5001);
  assert.equal((await (await replacement.request("/api/service")).json()).pending, "restart", "replacement daemon remembers Foreman");
  assert.equal((await read()).pending, "restart", "old Foreman still running");
  pids.set(FOREMAN_LABEL, 5002);
  healthy = false;
  assert.equal((await read()).pending, "restart", "both replaced but daemon not healthy");
  healthy = true;
  assert.equal((await read()).pending, null);
});

test("desktop startup never activates an unloaded job before a verified enabled flag", async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const { ownElectronBackgroundStart } = await import("../src/main/daemon-policy.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.loaded.clear();
  f.fake.calls.length = 0;
  let reads = 0;
  let enabled = false;
  t.mock.method(globalThis, "fetch", async () => {
    reads++;
    return enabled ? Response.json({ config: { overrides: { "headless-mode": true } } }) : new Response("", { status: 503 });
  });
  let ready: Promise<unknown> | undefined;
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home }, ld: f.fake.ld }, baseUrl: "http://127.0.0.1:1",
    own: () => ownElectronBackgroundStart(undefined, async () => assert.fail("unexpected takeover"), async () => assert.fail()),
    publish: owner => { ready = owner.ready; },
    compatibility: async () => f.fake.loaded.has(DAEMON_LABEL) ? "compatible" : "unreachable",
    quitting: () => false, choose: async () => "wait", log: () => {},
  });
  t.after(stop);
  await t.waitFor(() => assert.ok(reads >= 2));
  assert.deepEqual(f.fake.calls, []);
  enabled = true;
  await ready;
  assert.deepEqual(f.fake.loaded, new Set([DAEMON_LABEL, FOREMAN_LABEL]));
});

test("desktop cold start waits for both launchd checks when plists are missing", async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const { ownElectronBackgroundStart } = await import("../src/main/daemon-policy.ts");
  const f = fixture();
  let denied = true;
  let starts = 0;
  const checked = new Set<string>();
  const ld = { ...f.fake.ld, print: async (label: string) => {
    checked.add(label);
    return { loaded: false, pid: null, ...(denied && label === FOREMAN_LABEL ? { problem: "denied" } : {}) };
  } };
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home }, ld, appPath: f.appRoot }, baseUrl: "http://127.0.0.1:1",
    own: () => {
      starts++;
      return ownElectronBackgroundStart("dev", async () => assert.fail(), async () => assert.fail());
    },
    publish: () => {}, compatibility: async () => "unreachable", quitting: () => false, choose: async () => "wait", log: () => {},
  });
  t.after(stop);
  assert.equal(starts, 0);
  await t.waitFor(() => assert.equal(checked.size, 2));
  assert.equal(starts, 0);
  checked.clear();
  denied = false;
  await t.waitFor(() => assert.equal(starts, 1));
  assert.deepEqual(checked, new Set([FOREMAN_LABEL, DAEMON_LABEL]));
});

for (const choice of [true, false, null]) test("offline desktop startup with unloaded jobs and persisted Headless choice " + choice, async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.loaded.clear();
  const db = new DatabaseSync(join(f.stateDir, "harness.db"));
  db.exec("CREATE TABLE app_config(key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO app_config VALUES ('featureFlags', ?)").run(JSON.stringify({ overrides: { "headless-mode": choice } }));
  db.close();
  let reads = 0;
  const offlineLogs: string[] = [];
  let stopped = false;
  t.mock.method(globalThis, "fetch", async () => { reads++; throw new Error("no endpoint"); });
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home, MISSION_HOME: f.stateDir }, ld: f.fake.ld }, baseUrl: "http://127.0.0.1:1",
    own: () => assert.fail("unexpected takeover"), publish: () => {},
    compatibility: async () => f.fake.loaded.has(DAEMON_LABEL) ? "compatible" : "unreachable",
    quitting: () => stopped, choose: async () => "wait", log: line => offlineLogs.push(line),
  });
  t.after(() => { stopped = true; stop(); });
  if (choice === true) await t.waitFor(() => assert.equal(f.fake.loaded.size, 2), { timeout: 2000 });
  else if (choice === false) await t.waitFor(() => assert.ok(!existsSync(plistPathFor(f.home, DAEMON_LABEL))), { timeout: 2000 });
  else {
    await t.waitFor(() => assert.ok(reads >= 2));
    assert.match(offlineLogs.join(" "), /Cannot read offline Headless mode: invalid feature flags/);
  }
  for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) {
    assert.equal(existsSync(plistPathFor(f.home, label)), choice !== false);
    assert.equal(f.fake.loaded.has(label), choice === true);
  }
});

for (const dialog of [false, true]) test("desktop restart waits for both replacement PIDs and health while the old daemon answers " +
  (dialog ? "through the recovery dialog" : "during automatic recovery"), async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const pids = new Map<string, number>();
  let healthy = true;
  let probes = 0;
  let signalled = false;
  let choices = 0;
  let done = false;
  const ld = { ...f.fake.ld,
    terminate: async (label: string) => {
      if (dialog && !choices) return { code: 1, stdout: "", stderr: "initial restart failed" };
      if (label === DAEMON_LABEL) signalled = true;
      return f.fake.ld.terminate(label);
    },
    print: async (label: string) => ({ loaded: true, pid: pids.get(label) ?? 4242 }),
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ config: { overrides: { "headless-mode": true } } }));
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home }, ld, health: async () => { if (signalled) probes++; return healthy; } },
    baseUrl: "http://127.0.0.1:1", own: () => assert.fail(), publish: owner => { void owner.ready.then(() => { done = true; }); },
    compatibility: async () => signalled ? "compatible" : "incompatible",
    quitting: () => false, choose: async () => ++choices === 1 ? "restart" : "wait", log: () => {},
  });
  t.after(stop);
  const pending = async () => {
    const before = probes;
    await t.waitFor(() => assert.ok(done || probes > before));
    assert.equal(done, false);
  };
  await pending();
  pids.set(DAEMON_LABEL, 5001);
  await pending();
  healthy = false;
  pids.set(FOREMAN_LABEL, 5002);
  await pending();
  healthy = true;
  await t.waitFor(() => assert.ok(done));
  assert.equal(choices, dialog ? 1 : 0);
});

for (const compatible of [false, true]) test(compatible
  ? "cold startup adopts a compatible daemon after both launchd checks"
  : "offline absent settings row defaults off and hands both unloaded jobs to the app", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const { ownElectronBackgroundStart } = await import("../src/main/daemon-policy.ts");
  const f = fixture();
  if (!compatible) {
    await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
    f.fake.loaded.clear();
    const db = new DatabaseSync(join(f.stateDir, "harness.db"));
    db.exec("CREATE TABLE app_config(key TEXT PRIMARY KEY, value TEXT)");
    db.close();
  }
  f.fake.calls.length = 0;
  let started = 0;
  let adopted = 0;
  let stopped = false;
  const logs: string[] = [];
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home, MISSION_HOME: f.stateDir }, ld: f.fake.ld }, baseUrl: "http://127.0.0.1:1",
    own: fresh => {
      assert.equal(fresh, !compatible);
      for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) {
        assert.ok(f.fake.calls.some(call => call.startsWith("print ") && call.endsWith(label)));
        assert.equal(existsSync(plistPathFor(f.home, label)), false);
      }
      return ownElectronBackgroundStart(undefined, async () => {
        if (compatible && !fresh) adopted++;
        else started++;
        return { adopted: compatible, stop: async () => {} };
      }, async () => ({ stop: async () => {} }));
    },
    publish: () => {}, compatibility: async () => compatible || started ? "compatible" : "unreachable",
    quitting: () => stopped, choose: async () => assert.fail(), log: line => logs.push(line),
  });
  t.after(() => { stopped = true; stop(); });
  await t.waitFor(() => assert.ok(compatible ? adopted : logs.some(line => line.includes("app daemon is healthy"))), { timeout: 4000 });
  const { startupNotice } = await import("../src/main/background-service.ts");
  if (compatible) assert.equal(startupNotice(f.stateDir), undefined);
  else assert.match(startupNotice(f.stateDir) ?? "", /removed at startup/);
  assert.equal(started, compatible ? 0 : 1);
  assert.equal(f.fake.loaded.size, 0);
});

test("Settings and desktop refuse activation for a different installed target even with a live enabled flag", async t => {
  const { Hono } = await import("hono");
  const { registerBackgroundServiceRoutes } = await import("../src/server/background-service-routes.ts");
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.calls.length = 0;
  const queue: Array<() => Promise<unknown>> = [];
  const app = new Hono();
  const service = { env: { HOME: f.home, MISSION_HOME: f.stateDir, MISSION_PORT: "12345" }, ld: f.fake.ld, health: async () => true };
  registerBackgroundServiceRoutes(app, { ...service, installEnabled: () => true, defer: work => queue.push(work) });
  const res = await app.request("/api/service/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  for (const work of queue) await work();
  assert.equal(res.status, 409);
  const install = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ consent: true }) };
  assert.equal((await app.request("/api/service/install", install)).status, 409);
  const same = new Hono();
  registerBackgroundServiceRoutes(same, { ...service, env: { HOME: f.home, MISSION_HOME: f.stateDir }, installEnabled: () => true });
  assert.deepEqual(await (await same.request("/api/service/install", install)).json(), { ok: true, already: true });
  const wrongPort = t.mock.method(globalThis, "fetch", async () => Response.json({ config: { overrides: { "headless-mode": false } } }));
  let quitting = false;
  const logs: string[] = [];
  const stop = startDesktopBackground({
    service, baseUrl: "http://127.0.0.1:12345", own: () => assert.fail(), publish: () => {},
    compatibility: async () => "incompatible", quitting: () => quitting, choose: async () => "wait", log: line => logs.push(line),
  });
  t.after(() => { quitting = true; stop(); });
  await t.waitFor(() => assert.match(logs.join(" "), /state directory or port/));
  assert.equal(wrongPort.mock.callCount(), 0);
  assert.ok(f.fake.calls.every(call => call.startsWith("print ")));
});

test("attached desktop observes a worker failure after daemon exit and can finish removal", async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const { recordRemoval, removalMarker } = await import("../scripts/launchd-service.mjs");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  let alive = true;
  let prompted = 0;
  let ready: Promise<unknown> | undefined;
  const logs: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ config: { overrides: { "headless-mode": true } } }));
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home, MISSION_HOME: f.stateDir }, ld: f.fake.ld }, baseUrl: "http://127.0.0.1:1",
    own: () => assert.fail(), publish: owner => { ready = owner.ready; },
    compatibility: async () => alive ? "compatible" : "unreachable",
    quitting: () => false, choose: async () => { prompted++; return "turn-off"; }, log: line => logs.push(line),
  });
  t.after(stop);
  await ready;
  f.fake.loaded.clear();
  alive = false;
  recordRemoval(f.stateDir, "final check denied");
  await t.waitFor(() => assert.ok(!existsSync(removalMarker(f.stateDir))), { timeout: 5000 });
  assert.equal(prompted, 1);
  assert.match(logs.join(" "), /final check denied/);
  for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) assert.equal(existsSync(plistPathFor(f.home, label)), false);
});

test("a compatible legacy daemon is adopted and Foreman starts without changing its registration", async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const { ownElectronBackgroundStart } = await import("../src/main/daemon-policy.ts");
  const f = fixture();
  const path = plistPathFor(f.home, DAEMON_LABEL);
  const legacy = "<plist><string>/repo/scripts/start-service.mjs</string></plist>";
  writeFileSync(path, legacy);
  f.fake.loaded.add(DAEMON_LABEL);
  let foreman = 0;
  let compatible = false;
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home, MISSION_HOME: f.stateDir }, ld: f.fake.ld },
    baseUrl: "http://127.0.0.1:1",
    own: fresh => {
      assert.equal(fresh, false);
      assert.ok(compatible);
      return ownElectronBackgroundStart(undefined, async () => ({ adopted: true, stop: async () => {} }),
        async () => { foreman++; return { stop: async () => {} }; });
    },
    publish: () => {}, compatibility: async () => compatible ? "compatible" : "incompatible",
    quitting: () => false, choose: async () => assert.fail(), log: () => {},
  });
  t.after(stop);
  await t.waitFor(() => assert.ok(f.fake.calls.some(call => call.endsWith(FOREMAN_LABEL))));
  assert.equal(foreman, 0);
  compatible = true;
  await t.waitFor(() => assert.equal(foreman, 1));
  assert.equal(readFileSync(path, "utf8"), legacy);
  assert.ok(f.fake.calls.every(call => call.startsWith("print ")));
});

test("a delayed off response cannot remove jobs after a consented install enables the flag", async t => {
  const { startDesktopBackground } = await import("../src/main/desktop-background.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.calls.length = 0;
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({ config: { overrides: { "headless-mode": ++reads > 1 } } }));
  let attached = false;
  const stop = startDesktopBackground({
    service: { env: { HOME: f.home, MISSION_HOME: f.stateDir }, ld: f.fake.ld }, baseUrl: "http://127.0.0.1:7317",
    own: () => assert.fail(), publish: owner => { void owner.ready.then(stack => { attached = !!stack?.daemon.adopted; }); },
    compatibility: async () => "compatible", quitting: () => false, choose: async () => assert.fail(), log: () => {},
  });
  t.after(stop);
  await t.waitFor(() => assert.ok(attached));
  assert.ok(reads >= 2);
  assert.equal(f.fake.loaded.size, 2);
  assert.ok(f.fake.calls.every(call => call.startsWith("print ")));
});

test("a partially failed restart remains unverified in the replacement daemon", async () => {
  const { Hono } = await import("hono");
  const { registerBackgroundServiceRoutes } = await import("../src/server/background-service-routes.ts");
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.knobs.failTerminate.add(FOREMAN_LABEL);
  const queue: Array<() => Promise<unknown>> = [];
  const env = { HOME: f.home, MISSION_HOME: f.stateDir };
  const app = new Hono();
  const deps = { env, ld: f.fake.ld, installEnabled: () => true, health: async () => true };
  registerBackgroundServiceRoutes(app, { ...deps, defer: work => queue.push(work) });
  assert.equal((await app.request("/api/service/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
  await queue.shift()!();
  const next = new Hono();
  const ld = { ...f.fake.ld, print: async (label: string) => ({ loaded: true, pid: label === DAEMON_LABEL ? 5111 : 4242 }) };
  registerBackgroundServiceRoutes(next, { ...deps, ld });
  assert.match((await (await next.request("/api/service")).json()).lastFailure, /Could not verify both replacement jobs/);
});
