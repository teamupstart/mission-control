#!/usr/bin/env node
// `npm run dev:headless-mode`: Mission Control without the Electron app, for working on headless
// mode. It runs a daemon, Foreman and the v2 mod's watch build on a scratch state beside the
// installed app, then opens the selected agent (`--claude`) wired to them. Leaving the agent stops
// the stack.
//
// The decisions live in the exported functions, which `test/dev-headless-mode.test.ts` covers; `main`
// only starts processes and waits on them.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Beside the installed app's 7317, so both run at once. */
export const DEV_PORT = 7417;
/** The scratch state home, in the checkout and gitignored. */
export const STATE_DIR_NAME = ".dev-state";
/** The lock a run holds on its checkout, beside the scratch state so `--fresh` never deletes it. */
export const LOCK_DIR_NAME = ".dev-state.lock";
const HEALTH_TIMEOUT_MS = 90_000;
const FOREMAN_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5_000;
const MOD_BUILD_TIMEOUT_MS = 60_000;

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

export const USAGE = `Usage: npm run dev:headless-mode [-- [--<agent>] [--fresh] [agent arguments...] [-- agent arguments...]]

Runs a Mission Control daemon on port ${DEV_PORT}, Foreman and the v2 mod's watch build, with
their state in ${STATE_DIR_NAME}/ and their logs in ${STATE_DIR_NAME}/logs/, then opens the
selected agent in the directory you ran this from. Leaving the agent stops them. The installed
app is untouched.

  --<agent> The agent to open: ${agentFlags()}. Defaults to --${DEFAULT_AGENT}.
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
  let help = false;
  for (const [index, arg] of argv.entries()) {
    if (arg === "--") {
      harnessArgs.push(...argv.slice(index + 1));
      break;
    }
    const agent = agentForFlag(arg, launchers);
    if (agent) agents.add(agent);
    else if (arg === "--fresh") fresh = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else harnessArgs.push(arg);
  }
  if (agents.size > 1) {
    throw new Error(`choose one agent; got ${[...agents].map((name) => `--${name}`).join(" and ")}`);
  }
  const [agent = DEFAULT_AGENT] = agents;
  return { fresh, help, agent, harnessArgs };
}

export function devPaths(repoRoot) {
  const stateHome = join(repoRoot, STATE_DIR_NAME);
  return {
    stateHome,
    logsDir: join(stateHome, "logs"),
    tokenFile: join(stateHome, "token"),
    // Where this daemon writes the telemetry `env` block, in place of the operator's own
    // ~/.claude/settings.json. Skills and the Pi extension already stay in the state home
    // whenever MISSION_HOME is set (`skillsDirFor`).
    claudeSettings: join(stateHome, "claude-settings.json"),
    pluginDir: join(repoRoot, "dist", "modv2", "mission-controller"),
    // One run per checkout: held from before the scratch state is touched until this process exits.
    lockDir: join(repoRoot, LOCK_DIR_NAME),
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
  };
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

/** The Claude binary (`MISSION_CLAUDE_BIN`, as `mctl setup` honours, or `claude`) with the v2 mod loaded. */
export function claudeCommand(env, paths, claudeArgs) {
  return { command: env.MISSION_CLAUDE_BIN || "claude", args: ["--plugin-dir", paths.pluginDir, ...claudeArgs] };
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
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let holder = Number.NaN;
    try {
      holder = Number.parseInt(readFileSync(join(lockDir, "pid"), "utf8"), 10);
    } catch { /* the holder is between mkdir and writing its pid */ }
    // An unreadable pid is a holder still starting, never a stale lock.
    if (!Number.isInteger(holder) || isAlive(holder)) {
      const who = Number.isInteger(holder) ? ` (pid ${holder})` : "";
      throw new Error(`another dev:headless-mode is running in this checkout${who}. Stop it first; if none is, remove ${lockDir}.`);
    }
    rmSync(lockDir, { recursive: true, force: true });
  }
  throw new Error(`could not take the run lock at ${lockDir}; another dev:headless-mode just started`);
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

/** Runs a build step to completion with its output in `log`, and stops the run if it fails. */
function runStep(name, command, args, opts) {
  const fd = openSync(opts.log, "w");
  const result = spawnSync(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  if (result.status !== 0) throw new Error(`${name} failed; see ${opts.log}`);
}

/** Starts a long-running child in its own process group, so it can be stopped with everything it started. */
function startChild(name, command, args, opts) {
  const fd = openSync(join(opts.logsDir, `${name}.log`), "w");
  const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  return { name, child };
}

function signalGroup(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

async function stopAll(children) {
  for (const { child } of children) signalGroup(child, "SIGTERM");
  const exited = children.map(({ child }) =>
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once("exit", done)));
  const timer = setTimeout(() => { for (const { child } of children) signalGroup(child, "SIGKILL"); }, STOP_GRACE_MS);
  await Promise.all(exited);
  clearTimeout(timer);
}

async function waitForHealth(port, logFile) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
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

async function putJson(port, token, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "PUT",
    headers: { "x-harness-token": token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PUT ${path} answered ${res.status}: ${await res.text()}`);
}

async function main() {
  const { fresh, help, agent, harnessArgs } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(USAGE);
    return 0;
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const paths = devPaths(repoRoot);
  const port = DEV_PORT;

  const nested = nestedLaunchError(process.env, LAUNCHERS[agent]);
  if (nested) throw new Error(nested);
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

  const env = stackEnv(process.env, port, paths);
  const tsx = join(repoRoot, "node_modules", ".bin", "tsx");
  say("building the native addon and the v2 mod");
  runStep("build:native", "npm", ["run", "build:native"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-native.log") });
  // Built once before Claude opens, so `--plugin-dir` names a folder that exists; the watcher keeps it current.
  runStep("build:modv2", process.execPath, ["--import", "tsx", "scripts/build-modv2.ts"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-modv2.log") });

  const children = [];
  let stopping = null;
  const stop = () => (stopping ??= stopAll(children));
  // If this process dies some other way, take the stack with it rather than leave it running.
  process.on("exit", () => { for (const { child } of children) signalGroup(child, "SIGKILL"); });
  const onStartupSignal = () => { void stop().then(() => process.exit(130)); };
  process.on("SIGINT", onStartupSignal);
  process.on("SIGTERM", onStartupSignal);
  process.on("SIGHUP", onStartupSignal);

  const childOpts = { cwd: repoRoot, env, logsDir: paths.logsDir };
  children.push(startChild("server", tsx, ["watch", "src/server/index.ts"], childOpts));
  children.push(startChild("modv2", process.execPath, ["--import", "tsx", "scripts/build-modv2.ts", "--watch"], childOpts));

  say(`waiting for the daemon on port ${port}`);
  await waitForHealth(port, join(paths.logsDir, "server.log"));
  const token = readFileSync(paths.tokenFile, "utf8").trim();
  // The same steps as a person's `mctl setup`: the flag, trust for the repository the agent opens in,
  // the mod (checked in place, never installed) and doctor. Run where the agent will open, because the
  // trust step trusts the repository it runs from. A failed step is reported and the stack goes on.
  const cwd = process.env.INIT_CWD || process.cwd();
  if (!(await waitForModBuild(join(paths.logsDir, "modv2.log")))) {
    say(`the mod's watch build has not published yet (see ${join(paths.logsDir, "modv2.log")}); setup may report it missing`);
  }
  say("running mctl setup");
  const setup = setupCommand(repoRoot);
  const ran = spawnSync(setup.command, setup.args, { cwd, env: setupEnv(process.env, port, paths), stdio: "inherit" });
  if (ran.status !== 0) say("mctl setup reported a failed step (above); the stack is still starting");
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
    : `foreman  not leading yet; the banner shows "Foreman stopped" until it does (see ${join(paths.logsDir, "foreman.log")})`);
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
