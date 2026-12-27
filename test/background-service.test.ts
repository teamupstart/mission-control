import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { registerBackgroundServiceRoutes } from "../src/server/background-service-routes.ts";
import {
  DAEMON_LABEL, FOREMAN_LABEL, installService, launchd, plistExecutable, plistPathFor, renderPlist,
  restartService, resumeService, serviceJobs, serviceStatus, suspendService, uninstallService,
} from "../scripts/launchd-service.mjs";
import { attachToService, resolveServiceApp, watchServiceRemoval } from "../src/main/background-service.ts";
import { command as service } from "../src/cli/commands/service.ts";
import { tempDir } from "./temp-root.mjs";

/** A launchctl that remembers what is loaded and records every call. */
function fakeLaunchctl() {
  const loaded = new Set<string>();
  const calls: string[] = [];
  const labelOf = (plist: string) => /([^/]+)\.plist$/.exec(plist)![1]!;
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    const [verb, target, plist] = args as [string, string, string?];
    const label = verb === "bootstrap" ? labelOf(plist!) : target.split("/").pop()!;
    if (verb === "print") return loaded.has(label) ? { code: 0, stdout: "pid = 4242\n", stderr: "" } : { code: 113, stdout: "", stderr: "" };
    if (verb === "bootstrap") { loaded.add(label); return { code: 0, stdout: "", stderr: "" }; }
    if (verb === "bootout") { loaded.delete(label); return { code: 0, stdout: "", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { ld: launchd({ uid: 501, run }), loaded, calls };
}

/** Answers `print` and `bootstrap` for a launchd the fixture already loaded, so only the one call under test differs. */
async function realish(f: ReturnType<typeof fixture>, args: string[]) {
  const label = args[args.length - 1]!.split("/").pop()!;
  if (args[0] === "print") return f.fake.loaded.has(label) ? { code: 0, stdout: "pid = 4242\n", stderr: "" } : { code: 113, stdout: "", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
}

function fixture() {
  const home = tempDir("mission-service-home-");
  const bundle = join(home, "Applications", "Mission Control.app");
  const executable = join(bundle, "Contents", "MacOS", "Mission Control");
  const appRoot = join(bundle, "Contents", "Resources", "app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(executable, "#!/bin/sh\n");
  const stateDir = join(home, ".mission-control");
  return { home, executable, appRoot, stateDir, fake: fakeLaunchctl() };
}
const noSleep = async () => {};

test("the plists run the app binary as Node on the bundled entries and are kept alive only while the app exists", () => {
  const f = fixture();
  const [daemon, foreman] = serviceJobs({ executable: f.executable, appRoot: f.appRoot, stateDir: f.stateDir, env: { FLEET_HOME: "/state" } });
  assert.equal(daemon!.label, "com.mission-control.daemon");
  assert.equal(foreman!.label, "com.mission-control.foreman");
  const text = renderPlist(daemon!);
  assert.match(text, /ELECTRON_RUN_AS_NODE<\/key>\s*<string>1</);
  assert.match(text, /dist\/server\/index\.mjs/);
  assert.match(renderPlist(foreman!), /dist\/server\/foreman-worker\.mjs/);
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<key>PathState<\/key>/, "KeepAlive follows the app binary so a deleted app does not crash-loop");
  assert.match(text, /MISSION_HOME<\/key>\s*<string>[^<]*\.mission-control</, "the state home is always written under MISSION_HOME, even when it came from an older name");
  assert.equal(plistExecutable(text), f.executable);
});

test("install writes both plists and loads them; status reads loaded; uninstall removes plists and leaves state", async () => {
  const f = fixture();
  mkdirSync(f.stateDir, { recursive: true });
  writeFileSync(join(f.stateDir, "token"), "secret");
  const result = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, true);
  assert.ok(f.fake.loaded.has(DAEMON_LABEL) && f.fake.loaded.has(FOREMAN_LABEL));
  const status = await serviceStatus({ home: f.home, ld: f.fake.ld, health: async () => true });
  assert.equal(status.state, "loaded");
  assert.equal(status.healthy, true);
  const unhealthy = await serviceStatus({ home: f.home, ld: f.fake.ld, health: async () => false });
  assert.equal(unhealthy.healthy, false);

  const removed = await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(removed.removed.length, 2);
  assert.equal(f.fake.loaded.size, 0);
  assert.equal(existsSync(plistPathFor(f.home, DAEMON_LABEL)), false);
  assert.equal(readFileSync(join(f.stateDir, "token"), "utf8"), "secret");
  assert.equal((await serviceStatus({ home: f.home, ld: f.fake.ld })).state, "not-installed");
  assert.deepEqual((await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep })).removed, [], "uninstall is idempotent");
});

test("a deleted app reads app-missing instead of loaded", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const { rmSync } = await import("node:fs");
  rmSync(f.executable);
  assert.equal((await serviceStatus({ home: f.home, ld: f.fake.ld })).state, "app-missing");
});

test("the legacy npm install-service plist is detected, refused without consent, and replaced with it", async () => {
  const f = fixture();
  const legacy = plistPathFor(f.home, DAEMON_LABEL);
  mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(legacy, "<plist><string>/repo/scripts/start-service.mjs</string></plist>");
  f.fake.loaded.add(DAEMON_LABEL);
  assert.equal((await serviceStatus({ home: f.home, ld: f.fake.ld })).state, "legacy");

  const refused = await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /--replace-legacy/);
  assert.match(readFileSync(legacy, "utf8"), /start-service\.mjs/, "refusal leaves the legacy job untouched");

  const replaced = await installService({ ...f, ld: f.fake.ld, replaceLegacy: true, sleep: noSleep });
  assert.equal(replaced.ok, true);
  assert.equal(plistExecutable(readFileSync(legacy, "utf8")), f.executable);
  assert.ok(f.fake.calls.some((c) => c.startsWith("bootout gui/501/" + DAEMON_LABEL)), "the old job was booted out before the new one loaded");
});

test("a plist Mission Control did not write is never replaced or removed", async () => {
  const f = fixture();
  const path = plistPathFor(f.home, FOREMAN_LABEL);
  mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(path, "<plist>someone else</plist>");
  const result = await installService({ ...f, ld: f.fake.ld, replaceLegacy: true, sleep: noSleep });
  assert.equal(result.ok, false);
  await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(readFileSync(path, "utf8"), "<plist>someone else</plist>");
});

test("older labels are cleared on install so they cannot double-bind the port", async () => {
  const f = fixture();
  const old = plistPathFor(f.home, "com.fleet-control.daemon");
  mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(old, "<plist><string>/repo/scripts/start-service.mjs</string></plist>");
  f.fake.loaded.add("com.fleet-control.daemon");
  await installService({ ...f, ld: f.fake.ld, replaceLegacy: true, sleep: noSleep });
  assert.equal(existsSync(old), false);
  assert.equal(f.fake.loaded.has("com.fleet-control.daemon"), false);
});

test("suspend boots out only loaded jobs of ours, Foreman first; resume brings back daemon first and follows a moved app", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.calls.length = 0;
  const labels = await suspendService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.deepEqual(labels, [FOREMAN_LABEL, DAEMON_LABEL]);
  assert.equal(f.fake.loaded.size, 0);
  // The new bundle's binary has a different path.
  const moved = join(f.home, "Applications", "Mission Control 2.app", "Contents", "MacOS", "Mission Control");
  mkdirSync(join(moved, ".."), { recursive: true });
  writeFileSync(moved, "x");
  f.fake.calls.length = 0;
  await resumeService({ home: f.home, labels, ld: f.fake.ld, appPath: join(f.home, "Applications", "Mission Control 2.app") });
  assert.equal(plistExecutable(readFileSync(plistPathFor(f.home, DAEMON_LABEL), "utf8")), moved);
  const boots = f.fake.calls.filter((c) => c.startsWith("bootstrap"));
  assert.match(boots[0]!, new RegExp(DAEMON_LABEL));
  assert.match(boots[1]!, new RegExp(FOREMAN_LABEL));
});

test("with no service, suspend does nothing and restart gracefully stops a loaded job in place", async () => {
  const f = fixture();
  assert.deepEqual(await suspendService({ home: f.home, ld: f.fake.ld, sleep: noSleep }), []);
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  f.fake.calls.length = 0;
  await restartService({ home: f.home, ld: f.fake.ld });
  assert.ok(f.fake.calls.includes("kill SIGTERM gui/501/" + DAEMON_LABEL));
});

test("the shell attaches to a compatible service without starting or stopping anything", async () => {
  let loads = 0;
  const attached = await attachToService({ compatibility: async () => "compatible", load: async () => { loads++; }, restart: async () => { loads++; } });
  assert.equal(attached.adopted, true);
  assert.equal(loads, 0);
  await attached.stop();
});

test("the shell loads an unloaded service and restarts one from another build, then waits for it", async () => {
  for (const [first, expected] of [["unreachable", "load"], ["incompatible", "restart"]] as const) {
    const seen: string[] = [];
    let answers = 0;
    await attachToService({
      compatibility: async () => (answers++ < 2 ? first : "compatible"),
      load: async () => { seen.push("load"); },
      restart: async () => { seen.push("restart"); },
      sleep: noSleep,
    });
    assert.deepEqual(seen, [expected]);
  }
});

test("a service that never answers leaves the shell waiting rather than throwing", async () => {
  const lines: string[] = [];
  const attached = await attachToService({ compatibility: async () => "unreachable", load: async () => {}, restart: async () => {}, sleep: noSleep, timeoutMs: 5, log: (l) => lines.push(l) });
  assert.equal(attached.adopted, true);
  assert.match(lines.join("\n"), /did not answer in time/);
});

test("only a packaged app can host the service", () => {
  assert.equal(resolveServiceApp({ HOME: "/h" }, "/usr/bin/node", "file:///repo/dist/cli/mctl.mjs").ok, false);
  const ok = resolveServiceApp({ HOME: "/h" }, "/A/Mission Control.app/Contents/MacOS/Mission Control", "file:///A/Mission%20Control.app/Contents/Resources/app/dist/cli/mctl.mjs");
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.app.appRoot, "/A/Mission Control.app/Contents/Resources/app");
});

test("mctl service install shows the consent text and installs nothing without --yes", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: { HOME: tempDir("mission-service-cli-") }, cwd: "/", stdinIsTty: false };
  assert.equal(await service.run(["install"], io), 1);
  assert.match(out.join(""), /at every login, with no window open/);
  assert.match(out.join(""), /spend model tokens unattended/);
  assert.match(err.join(""), /Re-run with --yes/);
  assert.equal(await service.run(["bogus"], io), 2);
  assert.equal(await service.run(["status", "--x"], io), 2);
  out.length = 0;
  assert.equal(await service.run(["status"], io), 1, "the test runner blocks launchctl, so absence is unverified");
  assert.match(out.join(""), /service: launchd status unverified/);
  assert.equal(await service.run(["restart"], io), 1);
  assert.equal(await service.run(["uninstall"], io), 1, "an unavailable launchctl cannot verify removal");
});

test("the service routes refuse an install without consent, and defer restart and removal", async () => {
  const f = fixture();
  const app = new Hono();
  const deferred: Array<() => Promise<unknown>> = [];
  registerBackgroundServiceRoutes(app, {
    env: { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: f.stateDir },
    home: f.home, ld: f.fake.ld, health: async () => true, defer: (work) => { deferred.push(work); }, installEnabled: () => true,
  });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const first = await (await app.request("/api/service")).json() as { state: string; consent: string[]; installProblem: string | null };
  assert.equal(first.state, "not-installed");
  assert.equal(first.installProblem, null);
  assert.ok(first.consent.some((l) => /at every login/.test(l)));

  assert.equal((await post("/api/service/install", {})).status, 400, "no consent, no install");
  assert.equal((await post("/api/service/install", { consent: false })).status, 400);
  assert.equal(f.fake.loaded.size, 0);
  assert.equal((await app.request("/api/service/install", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 403);

  assert.equal((await post("/api/service/install", { consent: true })).status, 200);
  assert.equal(f.fake.loaded.size, 2);
  const again = await (await post("/api/service/install", { consent: true })).json() as { already?: boolean };
  assert.equal(again.already, true, "installing twice changes nothing");
  assert.equal(((await (await app.request("/api/service")).json()) as { state: string }).state, "loaded");

  assert.equal((await post("/api/service/restart", {})).status, 200);
  assert.equal((await post("/api/service/uninstall", {})).status, 409, "overlapping changes are refused");
  await deferred.shift()!();
  assert.equal((await post("/api/service/uninstall", {})).status, 200);
  assert.equal(f.fake.loaded.size, 2, "answered first; the work runs after the response");
  for (const work of deferred) await work();
  assert.equal(f.fake.loaded.size, 0);
  assert.equal((await post("/api/service/restart", {})).status, 409, "nothing to restart once removed");
});

test("a legacy job needs replaceLegacy over the route too", async () => {
  const f = fixture();
  mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPathFor(f.home, DAEMON_LABEL), "<plist>start-service.mjs</plist>");
  const app = new Hono();
  registerBackgroundServiceRoutes(app, { env: { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: f.stateDir }, home: f.home, ld: f.fake.ld, health: async () => true, defer: () => {}, installEnabled: () => true });
  const post = (body: unknown) => app.request("/api/service/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post({ consent: true })).status, 409);
  assert.equal((await post({ consent: true, replaceLegacy: true })).status, 200);
});

test("an attached shell starts its own daemon and Foreman once the service is removed, and only once", async () => {
  let registered = true;
  let takeovers = 0;
  const stop = watchServiceRemoval({ registered: () => registered, takeOver: async () => { takeovers++; }, intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(takeovers, 0, "a registered service is left alone");
  registered = false;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(takeovers, 1, "the shell takes over when the service is gone");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(takeovers, 1, "and does not take over again");
  stop();
});

test("a stopped watcher never takes over, and a failed takeover is logged rather than thrown", async () => {
  let takeovers = 0;
  const stop = watchServiceRemoval({ registered: () => false, takeOver: async () => { takeovers++; }, intervalMs: 50 });
  stop();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(takeovers, 0);
  const lines: string[] = [];
  watchServiceRemoval({ registered: () => false, takeOver: async () => { throw new Error("port busy"); }, intervalMs: 5, log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 50));
  assert.match(lines.join("\n"), /takeover failed: port busy/);
});

test("an interrupted uninstall leaves the daemon plist for a verified retry", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const watched = plistPathFor(f.home, DAEMON_LABEL);
  const seen: string[] = [];
  const base = f.fake.ld;
  const ld = {
    ...base,
    bootout: async (label: string) => {
      seen.push("bootout:" + label + ":plists=" + [FOREMAN_LABEL, DAEMON_LABEL].map((l) => existsSync(plistPathFor(f.home, l))).join("/"));
      const result = await base.bootout(label);
      // launchd SIGTERMs the daemon, which is the process running this code.
      if (label === DAEMON_LABEL) throw new Error("terminated");
      return result;
    },
  };
  await assert.rejects(uninstallService({ home: f.home, ld, sleep: noSleep }), /terminated/);
  // The detached helper can retry without losing the original ownership record.
  assert.deepEqual(seen, ["bootout:" + FOREMAN_LABEL + ":plists=true/true", "bootout:" + DAEMON_LABEL + ":plists=false/true"]);
  assert.equal(existsSync(watched), true);
  assert.equal((await uninstallService({ home: f.home, ld: base, sleep: noSleep })).ok, true);
  assert.equal(existsSync(watched), false);
  assert.equal(existsSync(plistPathFor(f.home, FOREMAN_LABEL)), false);
  assert.equal(f.fake.loaded.size, 0);
});

test("restart survives being run by the daemon: Foreman receives SIGTERM before the daemon", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const kicked: string[] = [];
  const base = f.fake.ld;
  const ld = {
    ...base,
    terminate: async (label: string) => {
      kicked.push(label);
      // kill SIGTERM of the daemon ends the process running this code.
      if (label === DAEMON_LABEL) throw new Error("terminated");
      return base.terminate(label);
    },
  };
  await assert.rejects(restartService({ home: f.home, ld }), /terminated/);
  assert.deepEqual(kicked, [FOREMAN_LABEL, DAEMON_LABEL], "nothing is left to do after the daemon's own SIGTERM");
});

test("a restart or removal that fails after its response is kept and shown by the next read", async () => {
  const f = fixture();
  await installService({ ...f, ld: f.fake.ld, sleep: noSleep });
  const app = new Hono();
  const deferred: Array<() => Promise<unknown>> = [];
  const failing = launchd({ uid: 501, run: async (args) => (args[0] === "kill" ? { code: 1, stdout: "", stderr: "SIGTERM refused" } : await realish(f, args)) });
  registerBackgroundServiceRoutes(app, { env: { HOME: f.home, MISSION_APP_EXECUTABLE: f.executable, MISSION_APP_ROOT: f.appRoot, MISSION_HOME: f.stateDir }, home: f.home, ld: failing, installEnabled: () => true, health: async () => true, defer: (work) => { deferred.push(work); } });
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal((await app.request("/api/service/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
    for (const work of deferred) await work();
  } finally {
    console.error = originalError;
  }
  const read = await (await app.request("/api/service")).json() as { lastFailure: string | null };
  assert.match(read.lastFailure ?? "", /SIGTERM refused/);
});

test("the desktop follows repeated installs and verified removals without overlapping ownership changes", async t => {
  let registered = false;
  let changing = false;
  const changes: boolean[] = [];
  const change = async (service: boolean) => {
    assert.equal(changing, false);
    changing = true;
    await new Promise(resolve => setTimeout(resolve, 10));
    changes.push(service);
    changing = false;
    return true;
  };
  const stop = watchServiceRemoval({ attached: false, registered: () => registered, intervalMs: 2,
    attach: () => change(true), takeOver: () => change(false) });
  t.after(stop);
  for (const next of [true, false, true, false]) {
    const count = changes.length;
    registered = next;
    await t.waitFor(() => assert.equal(changes.length, count + 1));
  }
  assert.deepEqual(changes, [true, false, true, false]);
});

test("a missing plist does not prove that launchd stopped the job", async () => {
  const f = fixture();
  f.fake.loaded.add(DAEMON_LABEL);
  const status = await serviceStatus({ home: f.home, ld: f.fake.ld });
  assert.notEqual(status.state, "not-installed");
  const result = await uninstallService({ home: f.home, ld: f.fake.ld, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.ok(f.fake.loaded.has(DAEMON_LABEL), "never remove an unidentified job");
});

for (const failed of [DAEMON_LABEL, FOREMAN_LABEL]) {
  test(`missing plists cannot authorize takeover when launchctl cannot check ${failed}`, async () => {
    const { home } = fixture();
    let denied = true;
    const ld = launchd({ run: async ([verb, target]) => {
      assert.equal(verb, "print");
      return denied && target?.endsWith("/" + failed)
        ? { code: 1, stdout: "", stderr: "permission denied" }
        : { code: 113, stdout: "", stderr: "" };
    } });
    const status = await serviceStatus({ home, ld });
    assert.equal(status.state, "unverified");
    assert.equal(status.jobs.find(job => job.label === failed)?.problem, "permission denied");
    assert.equal((await uninstallService({ home, ld })).ok, false);
    denied = false;
    assert.equal((await serviceStatus({ home, ld })).state, "not-installed");
  });
}
