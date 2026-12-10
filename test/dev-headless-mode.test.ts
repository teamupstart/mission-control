import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";
import {
  DEFAULT_AGENT,
  DEV_PORT,
  LAUNCHERS,
  acquireRunLock,
  assertScratchHome,
  assertScratchInCheckout,
  daemonBelongsToRun,
  launcherUnavailableError,
  nestedLaunchError,
  processGroupOf,
  claudeCommand,
  claudeEnv,
  devPaths,
  parseArgs,
  setupCommand,
  setupEnv,
  stackEnv,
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
  const launchers = { ...LAUNCHERS, other: { label: "Other", command: () => ({ command: "other", args: [] }) } };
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

test("Claude reaches the dev daemon by its port and home, and keeps its own settings path", () => {
  const env = claudeEnv({ PATH: "/bin" }, DEV_PORT, paths);
  assert.deepEqual(env, { PATH: "/bin", MISSION_PORT: "7417", MISSION_HOME: paths.stateHome, MISSION_MOD_PLUGIN_DIR: paths.pluginDir });
});

test("Claude opens with the v2 mod and the arguments passed through", () => {
  assert.deepEqual(claudeCommand({}, paths, ["--resume"]), { command: "claude", args: ["--plugin-dir", paths.pluginDir, "--resume"] });
  assert.equal(claudeCommand({ MISSION_CLAUDE_BIN: "/opt/claude" }, paths, []).command, "/opt/claude");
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

test("an agent that cannot start is reported before anything builds, with how to point at it", () => {
  const failing = () => ({ error: new Error("spawn claude ENOENT") });
  const message = launcherUnavailableError({}, paths, LAUNCHERS.claude, failing) ?? "";
  assert.match(message, /Claude could not be started as claude: spawn claude ENOENT.*MISSION_CLAUDE_BIN/);
  assert.match(launcherUnavailableError({ MISSION_CLAUDE_BIN: "/opt/c" }, paths, LAUNCHERS.claude, failing) ?? "", /as \/opt\/c:/);
  assert.equal(launcherUnavailableError({}, paths, LAUNCHERS.claude, () => ({})), null);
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
  assert.equal(env.CLAUDE_SETTINGS_PATH, paths.claudeSettings);
});
