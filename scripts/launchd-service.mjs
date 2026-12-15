// Per-user background service for the daemon and Foreman (macOS launchd LaunchAgents).
//
// This module imports only Node built-ins on purpose: `mctl service`, the daemon's Settings route,
// the desktop shell and the detached update helper all call it, and the helper is copied out of the
// bundle it is about to replace (see `update-helper-files.mjs`).
//
// Two jobs, each running the packaged app's own binary as Node (ELECTRON_RUN_AS_NODE=1):
//   com.mission-control.daemon   dist/server/index.mjs
//   com.mission-control.foreman  dist/server/foreman-worker.mjs
// Nothing here runs unless a person asked for it. The headless-mode flag never calls it.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const DAEMON_LABEL = "com.mission-control.daemon";
export const FOREMAN_LABEL = "com.mission-control.foreman";
export const SERVICE_LABELS = Object.freeze([DAEMON_LABEL, FOREMAN_LABEL]);
/** Names this app has gone by. An install under one of them would double-bind the port. */
export const OLDER_LABELS = Object.freeze(["com.fleet-control.daemon", "com.ai-harness.daemon"]);
/** Set in every plist this module writes; it is how a file is proven to be ours. */
export const SERVICE_MARKER_KEY = "MISSION_BACKGROUND_SERVICE";
/** What the legacy `npm run install-service` plist runs from a clone. */
export const LEGACY_ENTRY = "start-service.mjs";

const SERVER_ENTRY = join("dist", "server", "index.mjs");
const FOREMAN_ENTRY = join("dist", "server", "foreman-worker.mjs");
const MINIMAL_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const plistPathFor = (home, label) => join(home, "Library", "LaunchAgents", label + ".plist");

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unxml = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const str = (value) => "<string>" + xml(value) + "</string>";

/** The plist for one job. Exported for tests. */
export function renderPlist({ label, executable, entry, workingDirectory, env, logPath }) {
  const envXml = Object.entries(env).map(([k, v]) => "    <key>" + xml(k) + "</key>\n    " + str(v)).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  " + str(label),
    "  <key>ProgramArguments</key>",
    "  <array>",
    "    " + str(executable),
    "    " + str(entry),
    "  </array>",
    "  <key>WorkingDirectory</key>",
    "  " + str(workingDirectory),
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envXml,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    // Kept alive only while the app binary exists, so deleting the app ends the job instead of crash-looping it.
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>PathState</key>",
    "    <dict>",
    "      <key>" + xml(executable) + "</key>",
    "      <true/>",
    "    </dict>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>ExitTimeOut</key>",
    "  <integer>30</integer>",
    "  <key>StandardOutPath</key>",
    "  " + str(logPath),
    "  <key>StandardErrorPath</key>",
    "  " + str(logPath),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Both jobs for an app. `env` is the process environment, read only for MISSION_HOME and MISSION_PORT. */
export function serviceJobs({ executable, appRoot, stateDir, env = {} }) {
  const base = {
    ELECTRON_RUN_AS_NODE: "1",
    PATH: MINIMAL_PATH,
    MISSION_APP_EXECUTABLE: executable,
    MISSION_APP_ROOT: appRoot,
    [SERVICE_MARKER_KEY]: "1",
  };
  // The resolved state directory, not whichever override was set: an install configured through FLEET_HOME or
  // HARNESS_HOME must keep its data when launchd, not the shell, starts the daemon.
  base.MISSION_HOME = stateDir;
  const port = env.MISSION_PORT ?? env.FLEET_PORT ?? env.HARNESS_PORT;
  if (port) base.MISSION_PORT = port;
  return [
    { label: DAEMON_LABEL, role: "daemon", executable, entry: join(appRoot, SERVER_ENTRY), workingDirectory: appRoot,
      env: { ...base, MISSION_WEB_DIR: join(appRoot, "dist", "web") }, logPath: join(stateDir, "daemon.log") },
    { label: FOREMAN_LABEL, role: "foreman", executable, entry: join(appRoot, FOREMAN_ENTRY), workingDirectory: appRoot,
      env: base, logPath: join(stateDir, "foreman.log") },
  ];
}

/** What is at a plist path: nothing, ours, the npm `install-service` plist, or somebody else's. */
export function classifyPlist(text) {
  if (text === null) return "absent";
  if (text.includes(SERVICE_MARKER_KEY)) return "owned";
  if (text.includes(LEGACY_ENTRY)) return "legacy";
  return "foreign";
}

/**
 * An older-label plist is ours to replace only when it plainly runs the `install-service` entry the older
 * scripts wrote. Anything else there (a customised job) is somebody else's and is left alone.
 */
export function classifyOlderPlist(text) {
  if (text === null) return "absent";
  return text.includes(LEGACY_ENTRY) || /scripts\/start-service|src\/server\/index\.ts/.test(text) ? "legacy" : "foreign";
}

/** One value from a plist's EnvironmentVariables, or null. */
export function plistEnv(text, key) {
  const m = new RegExp("<key>" + key + "</key>\\s*<string>([^<]*)</string>").exec(text ?? "");
  return m ? unxml(m[1]) : null;
}

/** The port and state home an installed service of ours runs with, so a shell started without them can find it. */
export function installedEndpoint(home) {
  const text = readPlist(plistPathFor(home, DAEMON_LABEL));
  if (classifyPlist(text) !== "owned") return null;
  return { port: plistEnv(text, "MISSION_PORT"), stateDir: plistEnv(text, "MISSION_HOME") };
}

function readPlist(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

/** The app executable a plist of ours runs, or null. */
export function plistExecutable(text) {
  const m = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text ?? "");
  return m ? unxml(m[1]) : null;
}

/** Run launchctl. `MISSION_LAUNCHCTL_BIN` replaces the binary, so a browser spec never touches the real launchd. */
export function realLaunchctl(args) {
  return new Promise((resolve) => {
    // A test worker never reaches the real launchd: stopping or loading a job here would act on a developer's
    // live background service. A test that scripts launchd names its fake in `MISSION_LAUNCHCTL_BIN`.
    if (!process.env.MISSION_LAUNCHCTL_BIN && process.env.NODE_TEST_CONTEXT) {
      resolve({ code: 1, stdout: "", stderr: "launchctl is disabled under the test runner; set MISSION_LAUNCHCTL_BIN to a fake" });
      return;
    }
    execFile(process.env.MISSION_LAUNCHCTL_BIN || "launchctl", args, { timeout: 30_000, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** The launchd calls, over an injectable runner `(args) => {code, stdout, stderr}`. */
export function launchd({ uid = process.getuid?.() ?? 501, run = realLaunchctl } = {}) {
  const domain = "gui/" + uid;
  return {
    domain,
    print: async (label) => {
      const r = await run(["print", domain + "/" + label]);
      if (r.code !== 0) return { loaded: false, pid: null };
      const pid = /\bpid = (\d+)/.exec(r.stdout);
      return { loaded: true, pid: pid ? Number(pid[1]) : null };
    },
    bootstrap: (plist) => run(["bootstrap", domain, plist]),
    bootout: (label) => run(["bootout", domain + "/" + label]),
    kickstart: (label, kill = false) => run(["kickstart", ...(kill ? ["-k"] : []), domain + "/" + label]),
  };
}

const isLoaded = async (ld, label) => (await ld.print(label)).loaded;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Every job's file and launchd state, and the one word that summarizes them. `loaded` needs a running process
 * for both jobs, not just a registration: a job whose daemon cannot take the state lock (the app owns it) is
 * loaded with no pid. `health` is handed the daemon pid launchd owns, so an answer from some other daemon
 * on the port (the app's own) does not read as the service being healthy.
 */
export async function serviceStatus({ home, ld = launchd(), health }) {
  const jobs = [];
  for (const label of SERVICE_LABELS) {
    const path = plistPathFor(home, label);
    const text = readPlist(path);
    const kind = classifyPlist(text);
    const state = kind === "absent" ? { loaded: false, pid: null } : await ld.print(label);
    jobs.push({ label, path, kind, loaded: state.loaded, pid: state.pid, executable: kind === "owned" ? plistExecutable(text) : null });
  }
  const [daemon, foreman] = jobs;
  let state;
  if (daemon.kind === "legacy") state = "legacy";
  else if (jobs.every((j) => j.kind === "absent")) state = "not-installed";
  else if (jobs.some((j) => j.kind === "owned" && j.executable && !existsSync(j.executable))) state = "app-missing";
  else if (!jobs.every((j) => j.kind === "owned" && j.loaded)) state = "installed-not-loaded";
  else if (jobs.some((j) => j.pid === null)) state = "not-running";
  else state = "loaded";
  const healthy = health && state === "loaded" ? await health(daemon.pid) : null;
  return { state, jobs, daemon, foreman, healthy };
}

async function bootoutAndWait(ld, label, sleep, attempts = 120) {
  await ld.bootout(label);
  for (let i = 0; i < attempts; i++) {
    if (!(await isLoaded(ld, label))) return true;
    await sleep(250);
  }
  return false;
}

const NO_GUI_SESSION = /domain does not support|could not find domain|no such process|not permitted in this (?:domain|session)/i;
const failure = (label, r) => {
  const text = String(r.stderr || r.stdout).trim() || "launchctl exited " + r.code;
  // LaunchAgents load into the per-user GUI domain, which exists only after a graphical login.
  return { label, message: NO_GUI_SESSION.test(text) || r.code === 125 ? text + " (this Mac has no graphical login session for your user yet: log in once at the console or over Screen Sharing, then run this again)" : text };
};

/**
 * Write both plists and load them, all or nothing.
 *
 * Refuses, before touching anything, when a label holds somebody else's plist, or the `npm run install-service`
 * plist (or an older label's) without `replaceLegacy`. An older label is replaced only when it verifiably is that
 * old job. If any step fails, what this call did is undone: new jobs are booted out and their plists removed, and
 * every plist and loaded job it replaced is put back.
 */
export async function installService({ home, executable, appRoot, stateDir, env = {}, ld = launchd(), replaceLegacy = false, sleep = realSleep }) {
  const jobs = serviceJobs({ executable, appRoot, stateDir, env });
  const older = [];
  for (const job of jobs) {
    const path = plistPathFor(home, job.label);
    const kind = classifyPlist(readPlist(path));
    if (kind === "foreign") return { ok: false, reason: "foreign", message: path + " was not written by Mission Control, so it was left alone. Move it aside to install the service." };
    if (kind === "legacy" && !replaceLegacy) return { ok: false, reason: "legacy", message: "The " + job.label + " LaunchAgent from `npm run install-service` is installed. It runs the daemon from a repository clone and never runs Foreman. Re-run with --replace-legacy to replace it." };
  }
  for (const label of OLDER_LABELS) {
    const path = plistPathFor(home, label);
    const text = readPlist(path);
    const kind = classifyOlderPlist(text);
    if (kind === "absent") continue;
    if (kind === "foreign") return { ok: false, reason: "foreign", message: path + " is not a job Mission Control recognises, so it was left alone. If it is not needed, remove it, then install the service." };
    if (!replaceLegacy) return { ok: false, reason: "legacy", message: "An older Mission Control LaunchAgent (" + label + ") is installed and would hold the port. Re-run with --replace-legacy to replace it." };
    older.push({ label, path, text, wasLoaded: await isLoaded(ld, label) });
  }
  const snapshots = [];
  for (const job of jobs) {
    const path = plistPathFor(home, job.label);
    snapshots.push({ label: job.label, path, text: readPlist(path), wasLoaded: await isLoaded(ld, job.label) });
  }

  // Every step is attempted whatever an earlier one did, and what could not be undone is returned.
  const rollback = async () => {
    const problems = [];
    const attempt = async (what, work) => { try { await work(); } catch (error) { problems.push(what + ": " + (error?.message ?? error)); } };
    for (const snap of [...snapshots].reverse()) {
      // A plist is removed or replaced only once its job is confirmed stopped, so a job that will not stop
      // keeps the file that lets status and uninstall find it.
      let stopped = true;
      await attempt("stopping " + snap.label, async () => {
        if (await isLoaded(ld, snap.label)) stopped = await bootoutAndWait(ld, snap.label, sleep);
        if (!stopped) throw new Error(snap.label + " is still loaded after launchctl bootout");
      });
      if (!stopped) continue;
      await attempt("restoring " + snap.path, async () => { if (snap.text === null) rmSync(snap.path, { force: true }); else writeFileSync(snap.path, snap.text); });
    }
    for (const old of older) await attempt("restoring " + old.path, async () => { writeFileSync(old.path, old.text); });
    for (const snap of [...snapshots, ...older]) {
      if (snap.wasLoaded && snap.text !== null) await attempt("reloading " + snap.label, async () => { const r = await ld.bootstrap(snap.path); if (r.code !== 0) throw new Error(failure(snap.label, r).message); });
    }
    return problems;
  };

  mkdirSync(stateDir, { recursive: true });
  const written = [];
  try {
    for (const old of older) {
      if (old.wasLoaded && !(await bootoutAndWait(ld, old.label, sleep))) throw new Error(old.label + " would not stop");
      rmSync(old.path, { force: true });
    }
    // Foreman first and the daemon last: Settings runs this inside the daemon, and booting the daemon out ends
    // the caller, so everything else has to be registered by then.
    for (const job of [...jobs].sort((a, b) => (a.role === "foreman" ? -1 : 1) - (b.role === "foreman" ? -1 : 1))) {
      const path = plistPathFor(home, job.label);
      const rendered = renderPlist(job);
      if (readPlist(path) === rendered && await isLoaded(ld, job.label)) { written.push(path); continue; }
      // A job already loaded (ours or the legacy one) is unloaded first so launchd re-reads the file.
      if (await isLoaded(ld, job.label) && !(await bootoutAndWait(ld, job.label, sleep))) throw new Error(job.label + " would not stop");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rendered);
      const r = await ld.bootstrap(path);
      if (r.code !== 0) throw Object.assign(new Error("launchctl could not load " + job.label + ": " + failure(job.label, r).message), { launchctl: true });
      written.push(path);
    }
  } catch (error) {
    const problems = await rollback();
    const base = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: "launchctl", message: problems.length ? base + ". The install was only partly undone (" + problems.join("; ") + "). Run mctl service status." : base + ". Nothing was left installed." };
  }
  return { ok: true, plists: written };
}

/**
 * Unload and delete both plists. State, token and logs stay. Idempotent. A legacy or foreign plist is left alone.
 *
 * A plist is deleted only once its job is confirmed gone, so a job that would not stop stays visible to status
 * and to the next uninstall. The daemon is the exception: this can run inside the daemon it stops (Settings >
 * Turn off), where booting it out ends the caller, so its plist goes first and is put back if the daemon is
 * still loaded when the bootout returns. The shell's takeover watches that plist, and one left behind would
 * bring the service back at the next login.
 */
export async function uninstallService({ home, ld = launchd(), sleep = realSleep }) {
  const removed = [];
  const failures = [];
  for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) {
    const path = plistPathFor(home, label);
    const text = readPlist(path);
    if (classifyPlist(text) !== "owned") continue;
    if (label === DAEMON_LABEL) rmSync(path, { force: true });
    const stopped = await bootoutAndWait(ld, label, sleep);
    if (!stopped) {
      if (label === DAEMON_LABEL) writeFileSync(path, text);
      failures.push({ label, message: label + " is still loaded after launchctl bootout" });
      continue;
    }
    rmSync(path, { force: true });
    removed.push(path);
  }
  return { ok: failures.length === 0, removed, failures };
}

/**
 * Restart both jobs in place (kickstart -k), loading any that are installed but not loaded. A launchctl refusal
 * is returned, not dropped. Foreman first and the daemon last: when the caller is the daemon, its own kickstart
 * ends it, so nothing may follow.
 */
export async function restartService({ home, ld = launchd() }) {
  const failures = [];
  for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) {
    const path = plistPathFor(home, label);
    if (classifyPlist(readPlist(path)) !== "owned") continue;
    const r = (await isLoaded(ld, label)) ? await ld.kickstart(label, true) : await ld.bootstrap(path);
    if (r.code !== 0) failures.push(failure(label, r));
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Boot our jobs out so the bundle they run from has no running process, for an update's bundle swap.
 * Returns the labels that were loaded, which `resumeService` brings back.
 */
export async function suspendService({ home, ld = launchd(), sleep = realSleep, failures = [], bundle }) {
  const suspended = [];
  for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) {
    const text = readPlist(plistPathFor(home, label));
    if (classifyPlist(text) !== "owned") continue;
    // With a bundle named, only a job that runs from that app is ours to stop: a second managed copy under the same
    // macOS user has its own service, and updating this copy must not take it away.
    if (bundle && !runsFrom(plistExecutable(text), bundle)) continue;
    if (!(await isLoaded(ld, label))) continue;
    // A job that is still loaded is reported, and still listed so the resume has it: the bundle wait that
    // follows refuses a swap under a running process.
    if (!(await bootoutAndWait(ld, label, sleep))) failures.push({ label, message: label + " is still loaded after launchctl bootout" });
    suspended.push(label);
  }
  return suspended;
}

/**
 * Boot out exactly the jobs an update attempt recorded, in the order `suspendService` uses (Foreman first). It never
 * asks launchd what is installed: a restore or crash recovery must not stop a service its own attempt did not stop,
 * so with nothing recorded it asks launchd nothing at all. A job that stays loaded is returned in `failures`.
 */
export async function stopServiceJobs({ labels, ld = launchd(), sleep = realSleep }) {
  const failures = [];
  for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) {
    if (!labels.includes(label)) continue;
    if (!(await bootoutAndWait(ld, label, sleep))) failures.push({ label, message: label + " is still loaded after launchctl bootout" });
  }
  return { ok: failures.length === 0, failures };
}

/** Whether `executable` is inside the app bundle `app`, by real path where it can be resolved. */
export function runsFrom(executable, app) {
  if (!executable || !app) return false;
  const real = (path) => { try { return realpathSync(path); } catch { return path; } };
  return real(executable).startsWith(real(app) + "/");
}

/** The app binary a plist of the app at `appPath` would name: the one the installed plist runs, under the new bundle. */
export function retargetedExecutable(text, appPath) {
  const old = plistExecutable(text);
  const executable = old ? join(appPath, "Contents", "MacOS", basename(old)) : null;
  return executable && existsSync(executable) ? executable : null;
}

/**
 * Bring the jobs back after a swap, a rollback or a recovery. With `appPath`, every owned plist that runs some other
 * app's binary is rewritten to run this one, whichever jobs `labels` names (a Foreman job that was registered but not
 * loaded must not keep naming an app that is about to disappear), keeping the port and state home it already had. With
 * `from`, only a plist that runs from that app is touched, so another installation's service is left alone. A target with
 * no matching binary leaves the plist untouched. A rewrite that fails (a read-only plist) is reported as that job's
 * failure and never thrown. Only the jobs in `labels` are loaded: one that is loaded and was rewritten is booted out
 * first, because launchd keeps the definition it loaded, and one already running from the right app is left alone.
 * Daemon before Foreman.
 */
export async function resumeService({ home, labels = SERVICE_LABELS, ld = launchd(), sleep = realSleep, appPath, from }) {
  const failures = [];
  for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) {
    const path = plistPathFor(home, label);
    const text = readPlist(path);
    if (classifyPlist(text) !== "owned") continue;
    let rewritten = false;
    let rewriteFailed = false;
    const executable = appPath ? retargetedExecutable(text, appPath) : null;
    if (executable && plistExecutable(text) !== executable && (!from || runsFrom(plistExecutable(text), from))) {
      try {
        const port = plistEnv(text, "MISSION_PORT");
        const job = serviceJobs({
          executable, appRoot: join(appPath, "Contents", "Resources", "app"),
          stateDir: plistEnv(text, "MISSION_HOME") ?? dirname(plistLogPath(text) ?? path),
          env: port ? { MISSION_PORT: port } : {},
        }).find((j) => j.label === label);
        if (job) { writeFileSync(path, renderPlist(job)); rewritten = true; }
      } catch (error) {
        rewriteFailed = true;
        failures.push({ label, message: "could not update " + path + ": " + (error?.message ?? error) });
      }
    }
    if (!labels.includes(label) || rewriteFailed) continue;
    if (await isLoaded(ld, label)) {
      if (!rewritten) continue;
      if (!(await bootoutAndWait(ld, label, sleep))) {
        // launchd still holds the old definition. Put the old plist back so a retry sees the same pending rewrite,
        // instead of finding a plist that already names the new app and leaving the stale job running.
        let restored = "";
        try { writeFileSync(path, text); } catch (error) {
          restored = "; the previous " + path + " could not be restored (" + (error?.message ?? error) + "), so run mctl service restart to reload it";
        }
        failures.push({ label, message: label + " is still loaded after launchctl bootout" + restored });
        continue;
      }
    }
    const r = await ld.bootstrap(path);
    if (r.code !== 0) failures.push(failure(label, r));
  }
  return { ok: failures.length === 0, failures };
}

function plistLogPath(text) {
  const m = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(text ?? "");
  return m ? unxml(m[1]) : null;
}
