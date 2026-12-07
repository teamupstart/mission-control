#!/usr/bin/env node
// `npm run dev:headless-mode`: Mission Control without the Electron app, for working on headless
// mode. It runs a daemon, Foreman and the v2 mod's watch build on a scratch state beside the
// installed app, then opens the selected agent (`--claude`) wired to them. Leaving the agent stops
// the stack.
//
// The decisions live in the exported functions, which `test/dev-headless-mode.test.ts` covers; `main`
// only starts processes and waits on them.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Beside the installed app's 7317, so both run at once. */
export const DEV_PORT = 7417;
/** The scratch state home, in the checkout and gitignored. */
export const STATE_DIR_NAME = ".dev-state";
const HEALTH_TIMEOUT_MS = 90_000;
const FOREMAN_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5_000;

/**
 * The agents the stack can open, keyed by the flag that selects one (`--claude`). Each entry names
 * the agent in log lines and builds the command that opens it wired to the stack. Adding an agent
 * is one entry here and nothing else.
 */
export const LAUNCHERS = {
  claude: { label: "Claude", command: claudeCommand },
  pi: { label: "Pi", command: piCommand },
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
    // The Mission Control Pi extension built from this checkout, which `--pi` loads with `-e`.
    piExtension: join(repoRoot, "dist", "pi-integration", "extension.js"),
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
  return { ...stackEnv(base, port, paths), MISSION_MOD_PLUGIN_DIR: paths.pluginDir, MISSION_PI_DEV_EXTENSION: paths.piExtension };
}

/** The real `mctl setup`, run from source, so the dev stack takes every step a person's install does. */
export function setupCommand(repoRoot) {
  return { command: join(repoRoot, "node_modules", ".bin", "tsx"), args: [join(repoRoot, "src", "cli", "main.ts"), "setup"] };
}

/** The Claude binary (`MISSION_CLAUDE_BIN`, as `mctl setup` honours, or `claude`) with the v2 mod loaded. */
export function claudeCommand(env, paths, claudeArgs) {
  return { command: env.MISSION_CLAUDE_BIN || "claude", args: ["--plugin-dir", paths.pluginDir, ...claudeArgs] };
}

/** Pi's built-in extensions, which `--no-extensions` turns off and `-e builtin:<name>` loads again. */
export const PI_BUILTIN_EXTENSIONS = ["mcp", "llama.cpp", "codemode", "tool-search"];

/** The files a published Mission Control Pi integration holds beside its `extension.js`. */
const MISSION_INTEGRATION_FILES = ["manifest.json", "mcp-server.mjs"];

/**
 * The real filesystem `piExtensionArgs` reads: Pi's agent directory and its settings. A test
 * passes a fake.
 */
export const realPiFs = {
  list: (dir) => { try { return readdirSync(dir); } catch { return []; } },
  readJson: (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } },
  realpath: (path) => { try { return realpathSync(path); } catch { return null; } },
  exists: (path) => existsSync(path),
};

/** Whether `path` resolves to a Mission Control Pi integration build, wherever it was published. */
function isMissionIntegration(path, fs) {
  const real = fs.realpath(path);
  return real !== null && MISSION_INTEGRATION_FILES.every((name) => fs.exists(join(dirname(real), name)));
}

/** An installed npm package's folder (`npm:name@version`), which `-e` loads without reinstalling it. */
function packagePath(source, agentDir, fs) {
  if (!source.startsWith("npm:")) return null;
  const spec = source.slice(4);
  const name = spec.startsWith("@") ? spec.split("@").slice(0, 2).join("@") : spec.split("@")[0];
  const dir = join(agentDir, "npm", "node_modules", name);
  return fs.exists(dir) ? dir : null;
}

/**
 * The `-e` list that opens Pi with this checkout's Mission Control extension instead of the
 * installed one, and every other extension the operator has. `--no-extensions` drops what Pi
 * discovers and configures; each user-level extension, package and enabled built-in is then loaded
 * again by `-e`, except an entry that resolves to a Mission Control integration build, which would
 * register the same tools and commands twice. `~/.pi` is only read. Project-local extensions are
 * left out: loading them by `-e` would skip Pi's project trust.
 */
export function piExtensionArgs(env, paths, fs = realPiFs) {
  const agentDir = env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), ".pi", "agent");
  const settings = fs.readJson(join(agentDir, "settings.json")) ?? {};
  const loads = [];
  const skipped = [];
  const add = (entry) => { if (!loads.includes(entry)) loads.push(entry); };

  const extensionsDir = join(agentDir, "extensions");
  for (const name of fs.list(extensionsDir).sort()) {
    const path = join(extensionsDir, name);
    if (isMissionIntegration(path, fs)) skipped.push(path);
    else add(path);
  }
  const configured = Array.isArray(settings.extensions) ? settings.extensions.filter((e) => typeof e === "string") : [];
  const disabledBuiltins = new Set(configured.filter((e) => e.startsWith("-builtin:")).map((e) => e.slice("-builtin:".length)));
  for (const entry of configured) {
    // Exclusions and built-ins are settled below; a glob is Pi's to expand, not ours.
    if (/^[-!]/.test(entry) || entry.replace(/^\+/, "").startsWith("builtin:") || /[*?[]/.test(entry)) continue;
    const raw = entry.replace(/^\+/, "").replace(/^~(?=\/)/, env.HOME || homedir());
    const path = isAbsolute(raw) ? raw : resolve(agentDir, raw);
    if (isMissionIntegration(path, fs)) skipped.push(path);
    else add(path);
  }
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  for (const pkg of packages) {
    const source = typeof pkg === "string" ? pkg : pkg?.source;
    if (typeof source !== "string") continue;
    add(packagePath(source, agentDir, fs) ?? source);
  }
  for (const name of PI_BUILTIN_EXTENSIONS) if (!disabledBuiltins.has(name)) add(`builtin:${name}`);
  return { args: ["--no-extensions", "-e", paths.piExtension, ...loads.flatMap((entry) => ["-e", entry])], skipped };
}

/** The Pi binary (`MISSION_PI_BIN`, as `mctl setup` honours, or `pi`) with this checkout's extension loaded. */
export function piCommand(env, paths, piArgs, fs = realPiFs) {
  const { args, skipped } = piExtensionArgs(env, paths, fs);
  for (const path of skipped) say(`left out the installed Mission Control extension ${path}; Pi loads this checkout's build`);
  return { command: env.MISSION_PI_BIN || "pi", args: [...args, ...piArgs] };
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
  const { fresh, help, agent, harnessArgs } = parseArgs(process.argv.slice(2));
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
  say("building the native addon, the MCP bundle, the v2 mod and the Pi extension");
  runStep("build:native", "npm", ["run", "build:native"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-native.log") });
  // The daemon runs from source, but hands every agent it launches the built MCP bundle. Without a
  // current one a started task fails to launch (`dispatch_failed`: the required Mission MCP tools).
  runStep("build:mcp", "npm", ["run", "build:mcp"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-mcp.log") });
  // Built once before Claude opens, so `--plugin-dir` names a folder that exists; the watcher keeps it current.
  runStep("build:modv2", process.execPath, ["--import", "tsx", "scripts/build-modv2.ts"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-modv2.log") });
  // Built once before Pi opens, so `-e` names a file that exists. Pi reads it at start; after a
  // change run `npm run build:pi-extension` and `/reload` in Pi.
  runStep("build:pi-extension", process.execPath, ["--import", "tsx", "scripts/build-pi-extension.ts"], { cwd: repoRoot, env, log: join(paths.logsDir, "build-pi-extension.log") });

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
