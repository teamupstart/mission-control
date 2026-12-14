#!/usr/bin/env node
// `npm run dev:headless-mode`: Mission Control without the Electron app, for working on headless
// mode. It runs a daemon, Foreman and the v2 mod's watch build on a scratch state beside the
// installed app, then opens the selected agent (`--claude`) wired to them. Leaving the agent stops
// the stack.
//
// The decisions live in the exported functions, which `test/dev-headless-mode.test.ts` covers; `main`
// only starts processes and waits on them.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { knownClaudePlaces } from "../src/cli/claude-places.mjs";

/** Beside the installed app's 7317, so both run at once. */
export const DEV_PORT = 7417;
/** The scratch state home, in the checkout and gitignored. */
export const STATE_DIR_NAME = ".dev-state";
/** The lock a run holds on its checkout, beside the scratch state so `--fresh` never deletes it. */
export const LOCK_DIR_NAME = ".dev-state.lock";
/**
 * `MISSION_HERDR_APP_LABEL` for the dev daemon: its Herdr app profile, title and space are `dev` and
 * "Mission Control (dev)". The panels' `daemons.json` lists it beside the installed app's `prod`, never over it.
 */
export const HERDR_APP_LABEL = "dev";
const HEALTH_TIMEOUT_MS = 90_000;
const FOREMAN_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5_000;
const MOD_BUILD_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const STALE_GUARD_MS = 30_000;
/**
 * Every log the run writes, by name. `runStep` and `startChild` open a log only through `logPath`,
 * which refuses a name not listed here, and the symlink guard covers exactly this list. So a new
 * build step or child has to be added here to start at all, and is guarded the moment it is.
 */
export const LOG_NAMES = ["build-native", "build-modv2", "server", "modv2", "foreman"];
/** Every file under the state home that this run writes through, so none may be a symlink. */
/** The daemon database and the SQLite sidecars it opens beside it for writing. */
export const DB_FILES = ["harness.db", "harness.db-wal", "harness.db-shm", "harness.db-journal"];
export const SCRATCH_WRITE_PATHS = ["logs", "bin", join("bin", "mctl"), "token", "claude-settings.json", ...DB_FILES, ...LOG_NAMES.map((name) => join("logs", `${name}.log`))];

/** The log file for a registered log name under `logsDir`. */
export function logPath(logsDir, name) {
  if (!LOG_NAMES.includes(name)) throw new Error(`no log is registered for "${name}"; add it to LOG_NAMES so the scratch-state guard covers it`);
  return join(logsDir, `${name}.log`);
}

/**
 * The agents the stack can open, keyed by the flag that selects one (`--claude`). Each entry names
 * the agent in log lines and builds the command that opens it wired to the stack. `refusesEnv`, when
 * set, names the variable the agent's own terminal sets and the agent refuses to start under. Adding
 * an agent is one entry here and nothing else.
 */
export const LAUNCHERS = {
  // Claude Code sets CLAUDECODE in its integrated terminal and rejects a nested launch.
  claude: { label: "Claude", command: claudeCommand, refusesEnv: "CLAUDECODE" },
};
/** The agent opened when no agent flag is given, so `npm run dev:headless-mode` alone still works. */
export const DEFAULT_AGENT = "claude";

const agentFlags = () => Object.keys(LAUNCHERS).map((name) => `--${name}`).join(", ");

export const USAGE = `Usage: npm run dev:headless-mode [-- [--<agent>] [--herdr-app] [--fresh] [agent arguments...] [-- agent arguments...]]

Runs a Mission Control daemon on port ${DEV_PORT}, Foreman and the v2 mod's watch build, with
their state in ${STATE_DIR_NAME}/ and their logs in ${STATE_DIR_NAME}/logs/, then opens the
selected agent in the directory you ran this from. Leaving the agent stops them. The installed
app is untouched.

  --<agent> The agent to open: ${agentFlags()}. Defaults to --${DEFAULT_AGENT}.
  --herdr-app Also turn on Mission Control in the Herdr app, send Claude workers to the Herdr app, and add this
            stack's "Mission Control (${HERDR_APP_LABEL})" profile to the Herdr app's Mission Control panels.
            Switch the app to its Mission Control layout, then pick ${HERDR_APP_LABEL} in the status bar.
  --fresh   Delete ${STATE_DIR_NAME}/ first and start from an empty fleet.
  --help    Show this.

Any other argument is passed to the agent, e.g. \`npm run dev:headless-mode -- --claude --resume\`.
After a second --, every remaining argument is the agent's.`;

/** The agent a `--<name>` flag selects, or null when the flag is not an agent's. */
function agentForFlag(arg, launchers) {
  if (!arg.startsWith("--")) return null;
  const name = arg.slice(2);
  return Object.hasOwn(launchers, name) ? name : null;
}

/**
 * Our flags are --fresh, --help and one agent flag; every other argument is the agent's, as is
 * everything after a second --. Naming two different agents is an error, caught before anything builds.
 */
export function parseArgs(argv, launchers = LAUNCHERS) {
  const harnessArgs = [];
  const agents = new Set();
  let fresh = false;
  let herdrApp = false;
  let help = false;
  for (const [index, arg] of argv.entries()) {
    if (arg === "--") {
      harnessArgs.push(...argv.slice(index + 1));
      break;
    }
    const agent = agentForFlag(arg, launchers);
    if (agent) agents.add(agent);
    else if (arg === "--fresh") fresh = true;
    else if (arg === "--herdr-app") herdrApp = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else harnessArgs.push(arg);
  }
  if (agents.size > 1) {
    throw new Error(`choose one agent; got ${[...agents].map((name) => `--${name}`).join(" and ")}`);
  }
  const [agent = DEFAULT_AGENT] = agents;
  return { fresh, herdrApp, help, agent, harnessArgs };
}

export function devPaths(repoRoot) {
  const stateHome = join(repoRoot, STATE_DIR_NAME);
  return {
    stateHome,
    logsDir: join(stateHome, "logs"),
    tokenFile: join(stateHome, "token"),
    // Where this daemon writes the telemetry `env` block, in place of the operator's own
    // ~/.claude/settings.json. Skills and the Pi extension already stay in the state home
    // whenever MISSION_HOME names a home other than the default state dir (`skillsDirFor`),
    // which this checkout-local one always is.
    claudeSettings: join(stateHome, "claude-settings.json"),
    pluginDir: join(repoRoot, "dist", "modv2", "mission-controller"),
    // One run per checkout: held from before the scratch state is touched until this process exits.
    lockDir: join(repoRoot, LOCK_DIR_NAME),
    // The `mctl` the Herdr app's panels run; see `mctlWrapper`.
    mctlBin: join(stateHome, "bin", "mctl"),
  };
}

/**
 * `base` with the daemon-token overrides removed. They outrank the state home's own token file, so
 * one inherited from an outer Mission Control session would make the dev daemon refuse every call.
 */
function withoutTokenOverrides(base) {
  const { MISSION_API_TOKEN: _token, MISSION_API_TOKEN_FILE: _tokenFile, ...rest } = base;
  return rest;
}

/**
 * The daemon's and Foreman's environment: the dev port and state home, nothing written into the
 * operator's own Claude settings, and the folder Claude loads the v2 mod from. The daemon builds its
 * own setup panel and `mod` step from this, so without that folder its panel would report the mod as
 * not installed and its `mod` step could install over the operator's user-scope mod. The agents they
 * launch inherit it, so they report here too.
 */
export function stackEnv(base, port, paths) {
  return {
    ...withoutTokenOverrides(base),
    MISSION_PORT: String(port),
    MISSION_HOME: paths.stateHome,
    CLAUDE_SETTINGS_PATH: paths.claudeSettings,
    MISSION_MOD_PLUGIN_DIR: paths.pluginDir,
    // Set with or without --herdr-app, so panels added from the dev dashboard's Setup also read this
    // daemon and list it beside the installed app's.
    MISSION_MCTL_BIN: paths.mctlBin,
    MISSION_HERDR_APP_LABEL: HERDR_APP_LABEL,
  };
}

const shellQuote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";

/**
 * The `mctl` the daemon hands the Herdr app. The app's `exec` starts programs with the app's own
 * environment, not this stack's, so the wrapper carries the dev port and state home itself, where
 * `mctl` finds the token. It runs the CLI from source on this Node by absolute path: an app opened
 * from the Dock may have no `node` on its `PATH`.
 */
export function mctlWrapper(repoRoot, port, paths, node = process.execPath) {
  const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const run = [node, tsx, "--tsconfig", join(repoRoot, "tsconfig.json"), join(repoRoot, "src", "cli", "main.ts")];
  return [
    "#!/bin/sh",
    "# Written by npm run dev:headless-mode: mctl for the dev daemon, for the Herdr app's panels.",
    `export MISSION_PORT=${port}`,
    `export MISSION_HOME=${shellQuote(paths.stateHome)}`,
    // A token from the app's environment would be the installed daemon's.
    "unset MISSION_API_TOKEN MISSION_API_TOKEN_FILE",
    `exec ${run.map(shellQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
}

/**
 * What --herdr-app asks of the running dev daemon, in order, through the routes the dashboard uses:
 * the preview, Claude workers in the Herdr app, then Setup's own panels install, which writes the
 * panel mods and layout and adds this stack's profile under the `dev` label.
 */
export function herdrAppSteps() {
  return [
    { label: "turn on Mission Control in the Herdr app", method: "PUT", path: "/api/feature-flags", body: { kind: "flag", id: "herdr-workers", enabled: true } },
    { label: "send Claude workers to the Herdr app", method: "PUT", path: "/api/harnesses/config", body: { terminalBackend: { claude: "herdr-app" } } },
    { label: `add the Mission Control (${HERDR_APP_LABEL}) panels`, method: "POST", path: "/api/setup/service", body: { service: "herdr-app-layout" } },
  ];
}

/**
 * The Claude session's environment. The mod, and the installed app's hooks and MCP server that
 * every Claude session runs, find the daemon and its token through the port and home. The plugin
 * folder is named too, because the session can run `mctl setup` itself: without it that setup would
 * take the install path against this home and could replace the operator's user-scope mod.
 */
export function claudeEnv(base, port, paths) {
  return { ...withoutTokenOverrides(base), MISSION_PORT: String(port), MISSION_HOME: paths.stateHome, MISSION_MOD_PLUGIN_DIR: paths.pluginDir };
}

/**
 * `mctl setup`'s environment: the stack's, which names the folder Claude loads the v2 mod from, so
 * the mod step checks that build and installs nothing over the operator's own user-scope mod.
 */
export function setupEnv(base, port, paths) {
  return stackEnv(base, port, paths);
}

/** The real `mctl setup`, run from source, so the dev stack takes every step a person's install does. */
export function setupCommand(repoRoot) {
  return { command: join(repoRoot, "node_modules", ".bin", "tsx"), args: [join(repoRoot, "src", "cli", "main.ts"), "setup"] };
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Claude binary with the v2 mod loaded. `MISSION_CLAUDE_BIN` wins, as it does for `mctl setup`.
 * Otherwise the first `claude` on PATH, then the places setup also finds it, so an install in
 * `~/.local/bin` that PATH misses launches the same binary setup verified rather than exiting 127.
 */
export function claudeCommand(env, paths, claudeArgs, executable = isExecutable) {
  const explicit = env.MISSION_CLAUDE_BIN?.trim();
  const onPath = (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "claude"));
  const found = explicit || [...onPath, ...knownClaudePlaces(env.HOME)].find((path) => executable(path));
  return { command: found || "claude", args: ["--plugin-dir", paths.pluginDir, ...claudeArgs] };
}

/** `--fresh` deletes only the checkout's own scratch home, never a path that merely ends up there. */
export function assertScratchHome(repoRoot, stateHome) {
  const home = resolve(stateHome);
  if (dirname(home) !== resolve(repoRoot) || basename(home) !== STATE_DIR_NAME) {
    throw new Error(`refusing to delete ${home}: only ${join(resolve(repoRoot), STATE_DIR_NAME)} is scratch state`);
  }
}

/**
 * The scratch state must be a real directory in the checkout. A symlink named `.dev-state` that
 * points at the installed app's home would otherwise let the dev daemon open that database, change
 * its setup state and switch on Foreman for its backlog. Absent is fine: it is created later.
 */
export function assertScratchInCheckout(repoRoot, stateHome) {
  try {
    lstatSync(stateHome);
  } catch {
    return;
  }
  const expected = join(realpathSync(repoRoot), STATE_DIR_NAME);
  const actual = realpathSync(stateHome);
  if (actual !== expected) {
    throw new Error(`refusing to use ${stateHome}: it resolves to ${actual}, not ${expected}. Remove it and run again.`);
  }
  // A real state directory can still hold a symlink at a path the run writes to, and opening a log
  // for writing follows it and truncates whatever it names. Refuse any such destination.
  for (const name of SCRATCH_WRITE_PATHS) {
    const target = join(stateHome, name);
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error(`refusing to use ${target}: it is a symlink. Remove it and run again.`);
  }
}

/** Why the launcher cannot start, or null: checked before anything builds, as the agent's own start would fail only after. */
export function launcherUnavailableError(env, paths, launcher, check = spawnSync) {
  const { command } = launcher.command(env, paths, []);
  const result = check(command, ["--version"], { stdio: "ignore", timeout: 15_000 });
  if (!result.error) return null;
  return `${launcher.label} could not be started as ${command}: ${result.error.message}. Put it on PATH, or set MISSION_CLAUDE_BIN to its path.`;
}

/** The process group of `pid` as `ps` reports it, or null. */
export function processGroupOf(pid) {
  const result = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  const group = Number.parseInt(result.stdout ?? "", 10);
  return Number.isInteger(group) ? group : null;
}

/**
 * Whether the daemon that answered is this run's: it must sit in the process group of the server
 * child this script started, which leads its own group. Two checkouts can both pass the port probe,
 * and the loser would otherwise take the winner's daemon for its own and send it setup and settings.
 */
export function daemonBelongsToRun(daemonPid, serverGroup, groupOf = processGroupOf) {
  return Number.isInteger(daemonPid) && groupOf(daemonPid) === serverGroup;
}

/**
 * Why this launch cannot open the agent, or null. Checked before anything builds, because the agent
 * would reject the launch only after the builds, setup and Foreman had already run.
 */
export function nestedLaunchError(env, launcher) {
  const marker = launcher.refusesEnv;
  if (!marker || !env[marker]) return null;
  return `${launcher.label} refuses to start inside its own terminal (${marker} is set). Run npm run dev:headless-mode from a standalone terminal.`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Takes the checkout's run lock, or throws when another live run holds it. The lock is a directory
 * made atomically; its pid file names the holder, so a lock left by a dead process is replaced.
 * Returns the function that releases it.
 */
export function acquireRunLock(lockDir, isAlive = pidAlive) {
  // The lock and its recovery guard are written through like the scratch state, so neither may be a
  // symlink: a checked-out branch can carry one, and reading the holder through it would trust a
  // directory outside the checkout.
  for (const path of [lockDir, `${lockDir}.recover`]) {
    let stat = null;
    try { stat = lstatSync(path); } catch { /* absent is the normal case */ }
    if (stat?.isSymbolicLink()) throw new Error(`refusing to use ${path}: it is a symlink. Remove it and run again.`);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const holder = readLockPid(lockDir);
    // An unreadable pid is a holder still starting, never a stale lock.
    if (!Number.isInteger(holder) || isAlive(holder)) throw busy(lockDir, holder);
    removeStaleLock(lockDir, holder, isAlive);
  }
  throw new Error(`could not take the run lock at ${lockDir}; another dev:headless-mode just started`);
}

function readLockPid(lockDir) {
  try {
    return Number.parseInt(readFileSync(join(lockDir, "pid"), "utf8"), 10);
  } catch {
    return Number.NaN; // the holder is between mkdir and writing its pid
  }
}

function busy(lockDir, holder) {
  const who = Number.isInteger(holder) ? ` (pid ${holder})` : "";
  return new Error(`another dev:headless-mode is running in this checkout${who}. Stop it first; if none is, remove ${lockDir}.`);
}

/**
 * Removes a lock whose holder died. Two launches can both have read the same dead pid, and the one
 * that is slower would then delete the lock the faster one has just taken. So removal happens under
 * a guard only one launch can hold, and re-reads the holder under it: a lock now held by someone
 * else, dead or alive, is left alone.
 */
function removeStaleLock(lockDir, holder, isAlive) {
  const guard = `${lockDir}.recover`;
  try {
    mkdirSync(guard);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    // A guard left by a launch that died mid-recovery is replaced once it is old enough to be dead.
    let age = 0;
    try { age = Date.now() - lstatSync(guard).mtimeMs; } catch { /* released meanwhile */ }
    if (age < STALE_GUARD_MS) throw new Error(`another dev:headless-mode is starting in this checkout. Run it again in a moment, or remove ${guard}.`);
    rmSync(guard, { recursive: true, force: true });
    return;
  }
  try {
    const now = readLockPid(lockDir);
    if (now === holder && !isAlive(holder)) rmSync(lockDir, { recursive: true, force: true });
    else if (Number.isInteger(now) || existsSync(lockDir)) throw busy(lockDir, now);
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}

// ---- process work -------------------------------------------------------------------------

const say = (line) => console.log(`[dev:headless-mode] ${line}`);

function portFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.once("listening", () => probe.close(() => done(true)));
    probe.listen(port, "127.0.0.1");
  });
}

/** Runs a build step to completion with its output in its registered log, and stops the run if it fails. */
export function runStep(name, command, args, opts) {
  const log = logPath(opts.logsDir, name);
  const fd = openSync(log, "w");
  const result = spawnSync(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  if (result.status !== 0) throw new Error(`${name} failed; see ${log}`);
}

/** Starts a long-running child in its own process group, so it can be stopped with everything it started. */
export function startChild(name, command, args, opts) {
  const fd = openSync(logPath(opts.logsDir, name), "w");
  const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  // A command that cannot start emits `error` and never `exit`, so it has to be reported here.
  child.once("error", (error) => opts.onError?.(name, error));
  return { name, child };
}

function signalGroup(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

/**
 * What happens when a background child cannot start: say which one and why, stop everything that did
 * start, then end the run with a failure. `stop` and `exit` are the run's own, passed in so the
 * sequence can be driven without a process to kill.
 */
export function childErrorHandler({ say: report, stop, exit }) {
  return (name, error) => {
    report(`${name} could not start: ${error.message}`);
    void stop().then(() => exit(1));
  };
}

export async function stopAll(children) {
  for (const { child } of children) signalGroup(child, "SIGTERM");
  // A child that never started has no pid and will never emit `exit`; waiting on it would hang the stop.
  const exited = children.map(({ child }) =>
    child.pid === undefined || child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once("exit", done)));
  const timer = setTimeout(() => { for (const { child } of children) signalGroup(child, "SIGKILL"); }, STOP_GRACE_MS);
  await Promise.all(exited);
  clearTimeout(timer);
}

async function waitForHealth(port, logFile) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the daemon did not answer on port ${port} within ${HEALTH_TIMEOUT_MS / 1000}s; see ${logFile}`);
}

/**
 * Waits for a Foreman worker to lead, read from the inbox's `foreman` block the banner draws from,
 * so Claude opens on "Foreman running". Not fatal: the stack is usable while Foreman catches up.
 */
async function waitForForeman(port, token) {
  const deadline = Date.now() + FOREMAN_TIMEOUT_MS;
  const headers = { "x-harness-token": token, "x-harness-surface": "cli" };
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dispatch/inbox?repo=*`, { headers, signal: AbortSignal.timeout(2_000) });
      if (res.ok && (await res.json()).foreman?.running === true) return true;
    } catch { /* ask again */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Waits for the watch build's first publish. Every build starts by deleting the plugin folder, so the
 * watcher's first pass leaves the folder without its bundle until it logs `bundle verified`; setup
 * reads the folder, and reading it in that gap reports a build that exists as missing. Not fatal.
 */
export async function waitForModBuild(logFile, timeoutMs = MOD_BUILD_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(logFile, "utf8").includes("[dev:modv2] bundle verified")) return true;
    } catch { /* the log is not there yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function sendJson(port, token, method, path, body) {
  // One deadline covers the request and reading an error body, so a stalled daemon cannot hold startup.
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    // Built apart from the call: `method` is PUT or POST, never GET, which the lint rule cannot see.
    const init = { method, headers: { "x-harness-token": token, "content-type": "application/json" }, body: JSON.stringify(body), signal };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  } catch (error) {
    if (signal.aborted) throw new Error(`${method} ${path} did not finish within ${REQUEST_TIMEOUT_MS / 1000}s`);
    throw error;
  }
}

const putJson = (port, token, path, body) => sendJson(port, token, "PUT", path, body);

/** --herdr-app's steps. A failed one is reported and the stack goes on, as `mctl setup`'s are. */
async function setUpHerdrApp(port, token) {
  let allDone = true;
  for (const step of herdrAppSteps()) {
    try {
      await sendJson(port, token, step.method, step.path, step.body);
    } catch (error) {
      allDone = false;
      say(`could not ${step.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return allDone;
}

async function main() {
  const { fresh, herdrApp, help, agent, harnessArgs } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(USAGE);
    return 0;
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const paths = devPaths(repoRoot);
  const port = DEV_PORT;

  const nested = nestedLaunchError(process.env, LAUNCHERS[agent]);
  if (nested) throw new Error(nested);
  const unavailable = launcherUnavailableError(process.env, paths, LAUNCHERS[agent]);
  if (unavailable) throw new Error(unavailable);
  // Held until this process exits, which every stop path reaches, so a second run cannot share the
  // first one's daemon, token or scratch state while it builds.
  const releaseLock = acquireRunLock(paths.lockDir);
  process.on("exit", releaseLock);
  assertScratchInCheckout(repoRoot, paths.stateHome);
  if (!(await portFree(port))) {
    throw new Error(`port ${port} is in use. Is another dev:headless-mode running? \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` names it.`);
  }
  if (fresh && existsSync(paths.stateHome)) {
    assertScratchHome(repoRoot, paths.stateHome);
    rmSync(paths.stateHome, { recursive: true, force: true });
    say(`deleted ${STATE_DIR_NAME}/`);
  }
  mkdirSync(paths.logsDir, { recursive: true });

  mkdirSync(dirname(paths.mctlBin), { recursive: true });
  writeFileSync(paths.mctlBin, mctlWrapper(repoRoot, port, paths), { mode: 0o755 });
  chmodSync(paths.mctlBin, 0o755);
  const env = stackEnv(process.env, port, paths);
  const tsx = join(repoRoot, "node_modules", ".bin", "tsx");
  say("building the native addon and the v2 mod");
  runStep("build-native", "npm", ["run", "build:native"], { cwd: repoRoot, env, logsDir: paths.logsDir });
  // Built once before Claude opens, so `--plugin-dir` names a folder that exists; the watcher keeps it current.
  runStep("build-modv2", process.execPath, ["--import", "tsx", "scripts/build-modv2.ts"], { cwd: repoRoot, env, logsDir: paths.logsDir });

  const children = [];
  let stopping = null;
  const stop = () => (stopping ??= stopAll(children));
  // If this process dies some other way, take the stack with it rather than leave it running.
  process.on("exit", () => { for (const { child } of children) signalGroup(child, "SIGKILL"); });
  const onStartupSignal = () => { void stop().then(() => process.exit(130)); };
  process.on("SIGINT", onStartupSignal);
  process.on("SIGTERM", onStartupSignal);
  process.on("SIGHUP", onStartupSignal);

  // A child that cannot start never emits `exit`, so it is reported and the stack stopped here, not left to the exit hook.
  const onError = childErrorHandler({ say, stop, exit: (code) => process.exit(code) });
  const childOpts = { cwd: repoRoot, env, logsDir: paths.logsDir, onError };
  const server = startChild("server", tsx, ["watch", "src/server/index.ts"], childOpts);
  children.push(server);
  children.push(startChild("modv2", process.execPath, ["--import", "tsx", "scripts/build-modv2.ts", "--watch"], childOpts));

  say(`waiting for the daemon on port ${port}`);
  const health = await waitForHealth(port, logPath(paths.logsDir, "server"));
  if (!daemonBelongsToRun(health?.pid, server.child.pid)) {
    throw new Error(`the daemon answering on port ${port} (pid ${health?.pid}) is not this run's. Another Mission Control took the port first; stop it and run again.`);
  }
  const token = readFileSync(paths.tokenFile, "utf8").trim();
  // The same steps as a person's `mctl setup`: the flag, trust for the repository the agent opens in,
  // the mod (checked in place, never installed) and doctor. Run where the agent will open, because the
  // trust step trusts the repository it runs from. A failed step is reported and the stack goes on.
  const cwd = process.env.INIT_CWD || process.cwd();
  if (!(await waitForModBuild(logPath(paths.logsDir, "modv2")))) {
    say(`the mod's watch build has not published yet (see ${logPath(paths.logsDir, "modv2")}); setup may report it missing`);
  }
  say("running mctl setup");
  const setup = setupCommand(repoRoot);
  const ran = spawnSync(setup.command, setup.args, { cwd, env: setupEnv(process.env, port, paths), stdio: "inherit" });
  if (ran.status !== 0) say("mctl setup reported a failed step (above); the stack is still starting");
  if (herdrApp) {
    say("setting up the Herdr app");
    if (await setUpHerdrApp(port, token)) {
      say(`herdr    the "Mission Control (${HERDR_APP_LABEL})" profile is in the Herdr app's Mission Control panels; switch layouts (ctrl-shift-l) and pick ${HERDR_APP_LABEL} in the status bar`);
    }
  }
  // `enabled` is Foreman itself; `autoBacklog` is the autopilot that launches enabled backlog tasks,
  // and it ships off, so it is switched on here for the stack this script reports as autopilot on.
  await putJson(port, token, "/api/foreman/config", { enabled: true, autoBacklog: true });
  // A signal during setup has already begun stopping the stack; never start anything after it.
  if (stopping) { await stopping; return 130; }
  // After the daemon answers, so the worker's first call reaches it instead of backing off.
  children.push(startChild("foreman", tsx, ["watch", "src/server/foreman/worker.ts"], childOpts));
  say("waiting for Foreman to take the lead");
  const foremanLeads = await waitForForeman(port, token);
  // The same for a signal during the wait: the agent is not one of `children`, so launching it now
  // would leave it running on the terminal with no stack behind it.
  if (stopping) { await stopping; return 130; }

  say(`daemon   http://127.0.0.1:${port}  (state ${STATE_DIR_NAME}/)`);
  say(foremanLeads
    ? "foreman  running, autopilot on: enabled backlog tasks launch real agents"
    : `foreman  not leading yet; the banner shows "Foreman stopped" until it does (see ${logPath(paths.logsDir, "foreman")})`);
  say(`logs     ${paths.logsDir}`);
  const launcher = LAUNCHERS[agent];
  say(`opening ${launcher.label} in ${cwd}`);

  // The agent owns the terminal now: Ctrl-C is its to handle, so it no longer stops the stack.
  process.off("SIGINT", onStartupSignal);
  process.on("SIGINT", () => {});
  const { command, args } = launcher.command(process.env, paths, harnessArgs);
  const session = spawn(command, args, { cwd, env: claudeEnv(process.env, port, paths), stdio: "inherit" });
  const forward = (signal) => () => { session.kill(signal); };
  process.off("SIGTERM", onStartupSignal);
  process.off("SIGHUP", onStartupSignal);
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGHUP", forward("SIGHUP"));

  const code = await new Promise((done) => {
    session.once("error", (error) => {
      console.error(`[dev:headless-mode] could not start ${command}: ${error.message}`);
      done(127);
    });
    session.once("exit", (exitCode, signal) => done(exitCode ?? (signal ? 1 : 0)));
  });
  say(`${launcher.label} closed; stopping the stack`);
  await stop();
  return code;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[dev:headless-mode] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
