#!/usr/bin/env node
// `npm run dev:headless-mode`: Mission Control without the Electron app, for working on headless
// mode. It runs a daemon, Foreman and the v2 mod's watch build on a scratch state beside the
// installed app, then opens Claude wired to them. Leaving Claude stops the stack.
//
// The decisions live in the exported functions, which `test/dev-headless-mode.test.ts` covers; `main`
// only starts processes and waits on them.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Beside the installed app's 7317, so both run at once. */
export const DEV_PORT = 7417;
/** The scratch state home, in the checkout and gitignored. */
export const STATE_DIR_NAME = ".dev-state";
const HEALTH_TIMEOUT_MS = 90_000;
const FOREMAN_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5_000;

export const USAGE = `Usage: npm run dev:headless-mode [-- [--fresh] [claude arguments...]]

Runs a Mission Control daemon on port ${DEV_PORT}, Foreman and the v2 mod's watch build, with
their state in ${STATE_DIR_NAME}/ and their logs in ${STATE_DIR_NAME}/logs/, then opens Claude
in the directory you ran this from. Leaving Claude stops them. The installed app is untouched.

  --fresh   Delete ${STATE_DIR_NAME}/ first and start from an empty fleet.
  --help    Show this.

Any other argument is passed to Claude, e.g. \`npm run dev:headless-mode -- --resume\`.`;

/** Our flags are --fresh and --help; every other argument is Claude's. */
export function parseArgs(argv) {
  const claudeArgs = [];
  let fresh = false;
  let help = false;
  for (const arg of argv) {
    if (arg === "--fresh") fresh = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else claudeArgs.push(arg);
  }
  return { fresh, help, claudeArgs };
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
  };
}

/**
 * The daemon's and Foreman's environment: the dev port and state home, and nothing written into
 * the operator's own Claude settings. The agents they launch inherit it, so they report here too.
 */
export function stackEnv(base, port, paths) {
  return { ...base, MISSION_PORT: String(port), MISSION_HOME: paths.stateHome, CLAUDE_SETTINGS_PATH: paths.claudeSettings };
}

/**
 * The Claude session's environment. The mod, and the installed app's hooks and MCP server that
 * every Claude session runs, find the daemon and its token through these two names.
 */
export function claudeEnv(base, port, paths) {
  return { ...base, MISSION_PORT: String(port), MISSION_HOME: paths.stateHome };
}

/**
 * `mctl setup`'s environment: the stack's, plus the folder Claude loads the v2 mod from, so the
 * mod step checks that build and installs nothing over the operator's own user-scope mod.
 */
export function setupEnv(base, port, paths) {
  return { ...stackEnv(base, port, paths), MISSION_MOD_PLUGIN_DIR: paths.pluginDir };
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

async function putJson(port, token, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "PUT",
    headers: { "x-harness-token": token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PUT ${path} answered ${res.status}: ${await res.text()}`);
}

async function main() {
  const { fresh, help, claudeArgs } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(USAGE);
    return 0;
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const paths = devPaths(repoRoot);
  const port = DEV_PORT;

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
  // The same steps as a person's `mctl setup`: the flag, trust for the repository Claude opens in,
  // the mod (checked in place, never installed) and doctor. Run where Claude will open, because the
  // trust step trusts the repository it runs from. A failed step is reported and the stack goes on.
  const cwd = process.env.INIT_CWD || process.cwd();
  say("running mctl setup");
  const setup = setupCommand(repoRoot);
  const ran = spawnSync(setup.command, setup.args, { cwd, env: setupEnv(process.env, port, paths), stdio: "inherit" });
  if (ran.status !== 0) say("mctl setup reported a failed step (above); the stack is still starting");
  await putJson(port, token, "/api/foreman/config", { enabled: true });
  // After the daemon answers, so the worker's first call reaches it instead of backing off.
  children.push(startChild("foreman", tsx, ["watch", "src/server/foreman/worker.ts"], childOpts));
  say("waiting for Foreman to take the lead");
  const foremanLeads = await waitForForeman(port, token);

  say(`daemon   http://127.0.0.1:${port}  (state ${STATE_DIR_NAME}/)`);
  say(foremanLeads
    ? "foreman  running, autopilot on: enabled backlog tasks launch real agents"
    : `foreman  not leading yet; the banner shows "Foreman stopped" until it does (see ${join(paths.logsDir, "foreman.log")})`);
  say(`logs     ${paths.logsDir}`);
  say(`opening Claude in ${cwd}`);

  // Claude owns the terminal now: Ctrl-C is its to handle, so it no longer stops the stack.
  process.off("SIGINT", onStartupSignal);
  process.on("SIGINT", () => {});
  const { command, args } = claudeCommand(process.env, paths, claudeArgs);
  const claude = spawn(command, args, { cwd, env: claudeEnv(process.env, port, paths), stdio: "inherit" });
  const forward = (signal) => () => { claude.kill(signal); };
  process.off("SIGTERM", onStartupSignal);
  process.off("SIGHUP", onStartupSignal);
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGHUP", forward("SIGHUP"));

  const code = await new Promise((done) => {
    claude.once("error", (error) => {
      console.error(`[dev:headless-mode] could not start ${command}: ${error.message}`);
      done(127);
    });
    claude.once("exit", (exitCode, signal) => done(exitCode ?? (signal ? 1 : 0)));
  });
  say("Claude closed; stopping the stack");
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
