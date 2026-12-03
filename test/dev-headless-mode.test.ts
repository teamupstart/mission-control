import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  DEV_PORT,
  assertScratchHome,
  claudeCommand,
  claudeEnv,
  devPaths,
  parseArgs,
  setupCommand,
  setupEnv,
  stackEnv,
} from "../scripts/dev-headless-mode.mjs";

const REPO = "/work/mission-control";
const paths = devPaths(REPO);

test("--fresh and --help are the script's; every other argument goes to Claude", () => {
  assert.deepEqual(parseArgs([]), { fresh: false, help: false, claudeArgs: [] });
  assert.deepEqual(parseArgs(["--fresh", "--resume", "-p", "hi"]), { fresh: true, help: false, claudeArgs: ["--resume", "-p", "hi"] });
  assert.equal(parseArgs(["-h"]).help, true);
});

test("the scratch state, its logs and the v2 mod live in the checkout", () => {
  assert.deepEqual(paths, {
    stateHome: join(REPO, ".dev-state"),
    logsDir: join(REPO, ".dev-state", "logs"),
    tokenFile: join(REPO, ".dev-state", "token"),
    claudeSettings: join(REPO, ".dev-state", "claude-settings.json"),
    pluginDir: join(REPO, "dist", "modv2", "mission-controller"),
  });
});

test("the stack runs beside the installed app and writes nothing into the operator's Claude settings", () => {
  const env = stackEnv({ PATH: "/bin", MISSION_PORT: "7317", MISSION_HOME: "/home/me/.mission-control" }, DEV_PORT, paths);
  assert.equal(env.MISSION_PORT, "7417");
  assert.equal(env.MISSION_HOME, paths.stateHome);
  assert.equal(env.CLAUDE_SETTINGS_PATH, paths.claudeSettings);
  assert.equal(env.PATH, "/bin");
});

test("Claude reaches the dev daemon by its port and home, and keeps its own settings path", () => {
  const env = claudeEnv({ PATH: "/bin" }, DEV_PORT, paths);
  assert.deepEqual(env, { PATH: "/bin", MISSION_PORT: "7417", MISSION_HOME: paths.stateHome });
});

test("Claude opens with the v2 mod and the arguments passed through", () => {
  assert.deepEqual(claudeCommand({}, paths, ["--resume"]), { command: "claude", args: ["--plugin-dir", paths.pluginDir, "--resume"] });
  assert.equal(claudeCommand({ MISSION_CLAUDE_BIN: "/opt/claude" }, paths, []).command, "/opt/claude");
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
