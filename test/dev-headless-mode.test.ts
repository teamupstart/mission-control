import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";
import {
  DEFAULT_AGENT,
  DEV_PORT,
  LAUNCHERS,
  LOG_NAMES,
  DB_FILES,
  SCRATCH_WRITE_PATHS,
  acquireRunLock,
  assertScratchHome,
  assertScratchInCheckout,
  childErrorHandler,
  daemonBelongsToRun,
  launcherUnavailableError,
  logPath,
  nestedLaunchError,
  processGroupOf,
  runStep,
  claudeCommand,
  claudeEnv,
  devPaths,
  parseArgs,
  piCommand,
  piExtensionArgs,
  setupCommand,
  setupEnv,
  stackEnv,
  startChild,
  stopAll,
  waitForModBuild,
} from "../scripts/dev-headless-mode.mjs";

const REPO = "/work/mission-control";
const paths = devPaths(REPO);

test("--fresh, --help and the agent flag are the script's; every other argument goes to the agent", () => {
  assert.deepEqual(parseArgs([]), { fresh: false, help: false, agent: "claude", harnessArgs: [] });
  assert.deepEqual(parseArgs(["--claude", "--fresh", "--resume", "-p", "hi"]), {
    fresh: true,
    help: false,
    agent: "claude",
    harnessArgs: ["--resume", "-p", "hi"],
  });
  assert.equal(parseArgs(["-h"]).help, true);
});

test("--claude selects Claude, and no agent flag opens the default agent", () => {
  assert.equal(DEFAULT_AGENT, "claude");
  assert.equal(parseArgs(["--claude"]).agent, "claude");
  assert.equal(parseArgs(["--resume", "--claude"]).agent, "claude");
  assert.equal(parseArgs(["--claude", "--claude"]).agent, "claude");
  assert.equal(parseArgs(["--resume"]).agent, DEFAULT_AGENT);
});

test("every agent the stack opens has a launcher, and the default is one of them", () => {
  assert.ok(Object.hasOwn(LAUNCHERS, DEFAULT_AGENT));
  assert.equal(LAUNCHERS.claude.label, "Claude");
  assert.deepEqual(LAUNCHERS.claude.command({}, paths, ["--resume"]), claudeCommand({}, paths, ["--resume"]));
});

test("naming two different agents is refused before anything starts", () => {
  const launchers = { ...LAUNCHERS, other: { label: "Other", binEnv: "MISSION_OTHER_BIN", command: () => ({ command: "other", args: [] }) } };
  assert.equal(parseArgs(["--other"], launchers).agent, "other");
  assert.throws(() => parseArgs(["--claude", "--other"], launchers), /choose one agent; got --claude and --other/);
});

test("an argument that only looks like an agent flag goes to the agent", () => {
  assert.deepEqual(parseArgs(["--constructor", "--toString"]).harnessArgs, ["--constructor", "--toString"]);
  assert.equal(parseArgs(["--constructor"]).agent, DEFAULT_AGENT);
});

test("after a second --, every argument is the agent's, even the script's own flags", () => {
  assert.deepEqual(parseArgs(["--claude", "--", "--fresh", "--claude", "-p"]), {
    fresh: false,
    help: false,
    agent: "claude",
    harnessArgs: ["--fresh", "--claude", "-p"],
  });
});

test("the scratch state, its logs and the v2 mod live in the checkout", () => {
  assert.deepEqual(paths, {
    stateHome: join(REPO, ".dev-state"),
    logsDir: join(REPO, ".dev-state", "logs"),
    tokenFile: join(REPO, ".dev-state", "token"),
    claudeSettings: join(REPO, ".dev-state", "claude-settings.json"),
    pluginDir: join(REPO, "dist", "modv2", "mission-controller"),
    lockDir: join(REPO, ".dev-state.lock"),
    piExtension: join(REPO, "dist", "pi-integration", "extension.js"),
  });
});

test("the stack runs beside the installed app and writes nothing into the operator's Claude settings", () => {
  const env = stackEnv({ PATH: "/bin", MISSION_PORT: "7317", MISSION_HOME: "/home/me/.mission-control" }, DEV_PORT, paths);
  assert.equal(env.MISSION_PORT, "7417");
  assert.equal(env.MISSION_HOME, paths.stateHome);
  assert.equal(env.CLAUDE_SETTINGS_PATH, paths.claudeSettings);
  assert.equal(env.PATH, "/bin");
});

test("the daemon is told where the mod is loaded from, so its own setup never installs over the user-scope mod", () => {
  assert.equal(stackEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_MOD_PLUGIN_DIR, paths.pluginDir);
  assert.equal(setupEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_MOD_PLUGIN_DIR, paths.pluginDir);
  assert.equal(claudeEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_MOD_PLUGIN_DIR, paths.pluginDir, "an mctl setup run from inside the agent checks the build too");
});

test("the daemon is told which Pi extension Pi loads, so its own setup panel checks that build and installs nothing", () => {
  assert.equal(stackEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_PI_DEV_EXTENSION, paths.piExtension);
  assert.equal(setupEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_PI_DEV_EXTENSION, paths.piExtension);
  assert.equal(claudeEnv({ PATH: "/bin" }, DEV_PORT, paths).MISSION_PI_DEV_EXTENSION, paths.piExtension, "an mctl setup run from inside Pi checks the build too");
});

test("setup waits for the watch build's first publish, because every build deletes the plugin folder first", async () => {
  const dir = tempDir("dev-modbuild-");
  const log = join(dir, "modv2.log");
  assert.equal(await waitForModBuild(log, 300), false, "no log yet");
  writeFileSync(log, "[dev:modv2] watching src/modv2\n");
  assert.equal(await waitForModBuild(log, 300), false, "watching is not published");
  const waiting = waitForModBuild(log, 5_000);
  setTimeout(() => writeFileSync(log, "[dev:modv2] watching src/modv2\n[dev:modv2] bundle verified\n"), 400);
  assert.equal(await waiting, true);
});

test("the agent reaches the dev daemon by its port and home, and keeps its own settings path", () => {
  const env = claudeEnv({ PATH: "/bin" }, DEV_PORT, paths);
  assert.deepEqual(env, { PATH: "/bin", MISSION_PORT: "7417", MISSION_HOME: paths.stateHome, MISSION_MOD_PLUGIN_DIR: paths.pluginDir, MISSION_PI_DEV_EXTENSION: paths.piExtension });
});

test("Claude opens with the v2 mod and the arguments passed through", () => {
  assert.deepEqual(claudeCommand({}, paths, ["--resume"]), { command: "claude", args: ["--plugin-dir", paths.pluginDir, "--resume"] });
  assert.equal(claudeCommand({ MISSION_CLAUDE_BIN: "/opt/claude" }, paths, []).command, "/opt/claude");
});

test("Claude launches from a place setup finds even when PATH misses it, and PATH still wins", () => {
  const env = { HOME: "/home/dev", PATH: "/usr/bin" };
  const local = "/home/dev/.local/bin/claude";
  assert.equal(claudeCommand(env, paths, [], (path) => path === local).command, local);
  assert.equal(claudeCommand(env, paths, [], (path) => path === local || path === "/usr/bin/claude").command, "/usr/bin/claude");
  assert.equal(claudeCommand(env, paths, [], () => false).command, "claude", "nothing found: the bare name, so the launcher preflight names MISSION_CLAUDE_BIN");
  assert.equal(claudeCommand({ ...env, MISSION_CLAUDE_BIN: "/opt/claude" }, paths, [], () => true).command, "/opt/claude");
});

test("an inherited daemon token override never outranks the dev home's own token", () => {
  const base = { PATH: "/bin", MISSION_API_TOKEN: "outer", MISSION_API_TOKEN_FILE: "/outer/token" };
  for (const env of [stackEnv(base, DEV_PORT, paths), setupEnv(base, DEV_PORT, paths), claudeEnv(base, DEV_PORT, paths)]) {
    assert.equal("MISSION_API_TOKEN" in env, false);
    assert.equal("MISSION_API_TOKEN_FILE" in env, false);
    assert.equal(env.PATH, "/bin");
  }
});

test("a second run in the same checkout is refused while the first holds the lock, and a dead holder's lock is replaced", () => {
  const lockDir = join(tempDir("dev-lock-"), ".dev-state.lock");
  const release = acquireRunLock(lockDir, () => true);
  assert.equal(existsSync(lockDir), true);
  assert.throws(() => acquireRunLock(lockDir, () => true), /another dev:headless-mode is running in this checkout \(pid \d+\)/);
  release();
  assert.equal(existsSync(lockDir), false);

  // A lock whose holder died is taken over, and the new holder is then refused its peers.
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "pid"), "999999");
  const taken = acquireRunLock(lockDir, () => false);
  assert.throws(() => acquireRunLock(lockDir, () => true), /another dev:headless-mode/);
  taken();

  // A holder that has made its directory but not yet written its pid is starting, not stale.
  mkdirSync(lockDir);
  assert.throws(() => acquireRunLock(lockDir, () => false), /another dev:headless-mode is running/);
});

test("two launches that read the same dead holder cannot both take the lock", () => {
  const lockDir = join(tempDir("dev-lock-race-"), ".dev-state.lock");
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "pid"), "999999");
  // The slower launch decides the holder is dead, but by the time it recovers, a faster launch has
  // replaced the lock with its own: the recheck under the recovery guard must leave that lock alone.
  let first = true;
  const isAlive = () => {
    if (first) {
      first = false;
      writeFileSync(join(lockDir, "pid"), "424242");
      return false;
    }
    return true;
  };
  assert.throws(() => acquireRunLock(lockDir, isAlive), /another dev:headless-mode is running in this checkout \(pid 424242\)/);
  assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), "424242", "the faster launch's lock survives");
  assert.equal(existsSync(`${lockDir}.recover`), false, "the guard is released");
});

test("a recovery already in progress is waited out, and a guard left by a dead launch is replaced", () => {
  const lockDir = join(tempDir("dev-lock-guard-"), ".dev-state.lock");
  const guard = `${lockDir}.recover`;
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "pid"), "999999");
  mkdirSync(guard);
  assert.throws(() => acquireRunLock(lockDir, () => false), /is starting in this checkout/);
  const old = new Date(Date.now() - 120_000);
  utimesSync(guard, old, old);
  const release = acquireRunLock(lockDir, () => false);
  assert.equal(readFileSync(join(lockDir, "pid"), "utf8"), String(process.pid));
  assert.equal(existsSync(guard), false);
  release();
});

test("a symlink at a path the run writes through is refused, even inside a real state directory", () => {
  const repo = tempDir("dev-scratch-writes-");
  const outside = join(tempDir("dev-scratch-outside-"), "precious.txt");
  writeFileSync(outside, "keep");
  const home = join(repo, ".dev-state");
  mkdirSync(join(home, "logs"), { recursive: true });
  assert.doesNotThrow(() => assertScratchInCheckout(repo, home));
  symlinkSync(outside, join(home, "logs", "server.log"));
  assert.throws(() => assertScratchInCheckout(repo, home), /server\.log: it is a symlink/);
  rmSync(join(home, "logs", "server.log"));
  symlinkSync(outside, join(home, "claude-settings.json"));
  assert.throws(() => assertScratchInCheckout(repo, home), /claude-settings\.json: it is a symlink/);
  assert.equal(readFileSync(outside, "utf8"), "keep");
});

test("every path the run writes through is guarded, because the guard and the log openers read one registry", () => {
  assert.deepEqual([...LOG_NAMES], ["build-native", "build-mcp", "build-modv2", "build-pi-extension", "server", "modv2", "foreman"]);
  for (const name of LOG_NAMES) assert.ok(SCRATCH_WRITE_PATHS.includes(join("logs", `${name}.log`)), `${name} is guarded`);
  assert.ok(DB_FILES.includes("harness.db"), "the daemon database is guarded");
  for (const name of DB_FILES) assert.ok(SCRATCH_WRITE_PATHS.includes(name), `${name} is guarded`);

  const outside = join(tempDir("dev-registry-outside-"), "precious.txt");
  writeFileSync(outside, "keep");
  for (const target of SCRATCH_WRITE_PATHS) {
    const repo = tempDir("dev-registry-repo-");
    const home = join(repo, ".dev-state");
    mkdirSync(join(home, "logs"), { recursive: true });
    if (target !== "logs") symlinkSync(outside, join(home, target));
    else {
      rmSync(join(home, "logs"), { recursive: true });
      symlinkSync(tempDir("dev-registry-dir-"), join(home, "logs"));
    }
    assert.throws(() => assertScratchInCheckout(repo, home), /it is a symlink/, target);
  }
  assert.equal(readFileSync(outside, "utf8"), "keep");
});

test("a log can only be opened by a registered name, so a new step cannot slip past the guard", () => {
  const logsDir = tempDir("dev-logname-");
  assert.equal(logPath(logsDir, "server"), join(logsDir, "server.log"));
  assert.throws(() => logPath(logsDir, "indexer"), /no log is registered for "indexer".*LOG_NAMES/);
  const opts = { cwd: logsDir, env: process.env, logsDir };
  assert.throws(() => startChild("indexer", process.execPath, ["-e", ""], opts), /no log is registered/);
  assert.throws(() => runStep("indexer", process.execPath, ["-e", ""], opts), /no log is registered/);
  assert.equal(existsSync(join(logsDir, "indexer.log")), false, "nothing was opened");
  runStep("build-native", process.execPath, ["-e", "console.log('built')"], opts);
  assert.equal(readFileSync(join(logsDir, "build-native.log"), "utf8").trim(), "built");
  assert.throws(() => runStep("build-modv2", process.execPath, ["-e", "process.exit(3)"], opts), /build-modv2 failed; see .*build-modv2\.log/);
});

test("a run lock or recovery guard that is a symlink is refused before anything is read or written", () => {
  const base = tempDir("dev-lock-symlink-");
  const elsewhere = tempDir("dev-lock-elsewhere-");
  writeFileSync(join(elsewhere, "pid"), "999999");
  const lockDir = join(base, ".dev-state.lock");
  symlinkSync(elsewhere, lockDir);
  assert.throws(() => acquireRunLock(lockDir, () => false), /refusing to use .*\.dev-state\.lock: it is a symlink/);
  rmSync(lockDir);
  symlinkSync(join(base, "nowhere"), `${lockDir}.recover`);
  assert.throws(() => acquireRunLock(lockDir, () => false), /\.recover: it is a symlink/);
  assert.equal(existsSync(lockDir), false, "no lock was created");
  assert.equal(readFileSync(join(elsewhere, "pid"), "utf8"), "999999", "the directory behind the link is untouched");
});

test("an agent that cannot start is reported before anything builds, with how to point at it", () => {
  const failing = () => ({ error: new Error("spawn claude ENOENT") });
  const message = launcherUnavailableError({}, paths, LAUNCHERS.claude, failing) ?? "";
  assert.match(message, /Claude could not be started as claude: spawn claude ENOENT.*MISSION_CLAUDE_BIN/);
  assert.match(launcherUnavailableError({ MISSION_CLAUDE_BIN: "/opt/c" }, paths, LAUNCHERS.claude, failing) ?? "", /as \/opt\/c:/);
  assert.equal(launcherUnavailableError({}, paths, LAUNCHERS.claude, () => ({})), null);
  // Each agent names its own variable, so a missing Pi is not told to set Claude's.
  const pi = launcherUnavailableError({}, paths, LAUNCHERS.pi, () => ({ error: new Error("spawn pi ENOENT") })) ?? "";
  assert.match(pi, /Pi could not be started as pi: .*MISSION_PI_BIN/);
  assert.doesNotMatch(pi, /MISSION_CLAUDE_BIN/);
});

test("a background child that cannot start is reported, and stopping the stack does not wait on it", async () => {
  const logsDir = tempDir("dev-child-");
  const reported: Array<[string, string]> = [];
  const opts = { cwd: logsDir, env: process.env, logsDir, onError: (name: string, error: Error) => reported.push([name, error.message]) };

  // A real spawn of a command that does not exist: Node emits `error` and never `exit`.
  const failed = startChild("foreman", join(logsDir, "no-such-binary"), [], opts);
  const running = startChild("server", process.execPath, ["-e", "setInterval(() => {}, 1000)"], opts);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(reported.length, 1);
  assert.deepEqual([reported[0]![0], failed.child.pid], ["foreman", undefined]);
  assert.match(reported[0]![1], /ENOENT/);

  // Stopping must finish: the failed child has no pid and will never exit, the running one must be stopped.
  const outcome = await Promise.race([stopAll([failed, running]).then(() => "stopped"), new Promise((done) => setTimeout(() => done("hung"), 15_000))]);
  assert.equal(outcome, "stopped");
  assert.notEqual(running.child.exitCode === null && running.child.signalCode === null, true, "the child that did start is gone");
});

test("a child that cannot start is reported by name, the stack is stopped, and only then does the run exit with failure", async () => {
  const events: string[] = [];
  let release: () => void = () => {};
  const stopped = new Promise<void>((done) => { release = done; });
  const onError = childErrorHandler({
    say: (line) => events.push(`say: ${line}`),
    stop: () => { events.push("stop"); return stopped; },
    exit: (code) => events.push(`exit ${code}`),
  });
  onError("modv2", new Error("spawn node ENOENT"));
  await Promise.resolve();
  assert.deepEqual(events, ["say: modv2 could not start: spawn node ENOENT", "stop"], "not exited while the stack is still stopping");
  release();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(events.at(-1), "exit 1");
});

test("a daemon answering on the port is this run's only when it is in the server child's process group", () => {
  assert.equal(daemonBelongsToRun(500, 400, () => 400), true);
  assert.equal(daemonBelongsToRun(500, 400, () => 999), false, "another checkout's daemon");
  assert.equal(daemonBelongsToRun(undefined, 400, () => 400), false);
  assert.equal(daemonBelongsToRun(500, undefined, () => null), false);
  assert.ok(Number.isInteger(processGroupOf(process.pid)), "ps reports this process's group");
});

test("scratch state that is a symlink out of the checkout is refused, and an absent or real one is fine", () => {
  const repo = tempDir("dev-scratch-repo-");
  const elsewhere = tempDir("dev-scratch-app-home-");
  const home = join(repo, ".dev-state");
  assert.doesNotThrow(() => assertScratchInCheckout(repo, home), "absent is created later");
  mkdirSync(home);
  assert.doesNotThrow(() => assertScratchInCheckout(repo, home), "a real directory in the checkout");
  const linked = tempDir("dev-scratch-link-");
  symlinkSync(elsewhere, join(linked, ".dev-state"));
  assert.throws(() => assertScratchInCheckout(linked, join(linked, ".dev-state")), /refusing to use .* resolves to /);
});

test("a launch from the agent's own terminal is refused before anything starts", () => {
  assert.equal(LAUNCHERS.claude.refusesEnv, "CLAUDECODE");
  assert.match(nestedLaunchError({ CLAUDECODE: "1" }, LAUNCHERS.claude) ?? "", /standalone terminal/);
  assert.equal(nestedLaunchError({ PATH: "/bin" }, LAUNCHERS.claude), null);
  assert.equal(nestedLaunchError({ CLAUDECODE: "" }, LAUNCHERS.claude), null);
  assert.equal(nestedLaunchError({ CLAUDECODE: "1" }, { label: "Other" }), null, "an agent with no marker is never refused");
});

test("--fresh deletes only the checkout's own scratch home", () => {
  assert.doesNotThrow(() => assertScratchHome(REPO, paths.stateHome));
  assert.throws(() => assertScratchHome(REPO, "/home/me/.mission-control"), /refusing to delete/);
  assert.throws(() => assertScratchHome(REPO, join(REPO, ".dev-state", "..", "..", ".dev-state")), /refusing to delete/);
  assert.throws(() => assertScratchHome(REPO, REPO), /refusing to delete/);
});

test("the stack runs the real mctl setup, with the mod checked in place rather than installed", () => {
  assert.deepEqual(setupCommand(REPO), {
    command: join(REPO, "node_modules", ".bin", "tsx"),
    args: [join(REPO, "src", "cli", "main.ts"), "setup"],
  });
  const env = setupEnv({ PATH: "/bin" }, DEV_PORT, paths);
  assert.equal(env.MISSION_PORT, "7417");
  assert.equal(env.MISSION_HOME, paths.stateHome);
  assert.equal(env.MISSION_MOD_PLUGIN_DIR, paths.pluginDir);
  assert.equal(env.MISSION_PI_DEV_EXTENSION, paths.piExtension, "the Pi step checks this checkout's build and installs nothing");
  assert.equal(env.CLAUDE_SETTINGS_PATH, paths.claudeSettings);
});

/** Pi's agent directory as a fake filesystem: `links` maps a path to what it resolves to. */
function piFs(files: Record<string, unknown>, links: Record<string, string> = {}) {
  return {
    list: (dir: string) => Object.keys(files).filter((path) => dirname(path) === dir).map((path) => basename(path)),
    readJson: (file: string) => (file in files ? files[file] : null),
    realpath: (path: string) => links[path] ?? (path in files ? path : null),
    exists: (path: string) => path in files,
  };
}

const AGENT = "/home/me/.pi/agent";

test("--pi opens Pi with this checkout's extension and every other extension, but not the installed Mission Control one", () => {
  const integration = "/home/me/.mission-control/integrations/pi/abc";
  const fs = piFs({
    [`${AGENT}/extensions/mission-control.js`]: "",
    [`${AGENT}/extensions/zz-mine.ts`]: "",
    [`${AGENT}/settings.json`]: { extensions: ["-builtin:mcp", "./local/tool.ts", "!legacy/*"], packages: ["npm:pi-web-access", "npm:@scope/pkg@1.2.0", "git:github.com/me/thing"] },
    [`${AGENT}/npm/node_modules/pi-web-access`]: "",
    [`${AGENT}/npm/node_modules/@scope/pkg`]: "",
    [`${integration}/extension.js`]: "",
    [`${integration}/manifest.json`]: "",
    [`${integration}/mcp-server.mjs`]: "",
  }, { [`${AGENT}/extensions/mission-control.js`]: `${integration}/extension.js` });
  const { args, skipped } = piExtensionArgs({ HOME: "/home/me" }, paths, fs);
  assert.deepEqual(skipped, [`${AGENT}/extensions/mission-control.js`]);
  assert.deepEqual(args, [
    "--no-extensions", "-e", paths.piExtension,
    "-e", `${AGENT}/extensions/zz-mine.ts`,
    "-e", `${AGENT}/local/tool.ts`,
    "-e", `${AGENT}/npm/node_modules/pi-web-access`,
    "-e", `${AGENT}/npm/node_modules/@scope/pkg`,
    "-e", "git:github.com/me/thing",
    // mcp is disabled in the operator's settings, so it stays off.
    "-e", "builtin:llama.cpp", "-e", "builtin:codemode", "-e", "builtin:tool-search",
  ]);
});

test("Pi with no settings loads only this checkout's extension and the built-ins, honours PI_CODING_AGENT_DIR and MISSION_PI_BIN", () => {
  const command = piCommand({ PI_CODING_AGENT_DIR: "/elsewhere", MISSION_PI_BIN: "/opt/pi" }, paths, ["-c"], piFs({}));
  assert.deepEqual(command, {
    command: "/opt/pi",
    args: ["--no-extensions", "-e", paths.piExtension, "-e", "builtin:mcp", "-e", "builtin:llama.cpp", "-e", "builtin:codemode", "-e", "builtin:tool-search", "-c"],
  });
});

test("--pi selects Pi", () => {
  assert.equal(parseArgs(["--pi", "-c"]).agent, "pi");
  assert.deepEqual(parseArgs(["--pi", "-c"]).harnessArgs, ["-c"]);
  assert.equal(LAUNCHERS.pi.label, "Pi");
});
