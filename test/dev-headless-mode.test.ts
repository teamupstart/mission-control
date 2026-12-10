import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_AGENT,
  DEV_PORT,
  LAUNCHERS,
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

test("--shapers and --caller are the script's, take a value either way, and reach mctl setup", () => {
  assert.deepEqual(parseArgs(["--shapers", "~/m", "--caller=ada", "--resume"]), {
    fresh: false, help: false, agent: "claude", harnessArgs: ["--resume"], shapers: "~/m", caller: "ada",
  });
  assert.equal(parseArgs(["--shapers=./m"]).shapers, "./m");
  // Absent, neither key appears, so the agent-only results above are unchanged.
  assert.equal("shapers" in parseArgs(["--resume"]), false);
  // After a second --, they are the agent's like every other argument.
  assert.deepEqual(parseArgs(["--", "--shapers", "x"]).harnessArgs, ["--shapers", "x"]);
  const refused: Array<[string[], RegExp]> = [
    [["--shapers"], /--shapers needs a value/],
    [["--shapers", "--fresh"], /--shapers needs a value/],
    [["--shapers="], /--shapers needs a value/],
    [["--shapers", "a", "--shapers", "b"], /--shapers is given twice/],
    [["--caller", "ada"], /pass both/],
  ];
  for (const [argv, expected] of refused) {
    assert.throws(() => parseArgs(argv), expected);
  }
  const args = (options: { shapers?: string; caller?: string }) => setupCommand(REPO, options).args.slice(2);
  assert.deepEqual(args({}), []);
  assert.deepEqual(args({ shapers: "~/m" }), ["--shapers", "~/m"]);
  assert.deepEqual(args({ shapers: "~/m", caller: "ada" }), ["--shapers", "~/m", "--caller", "ada"]);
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
