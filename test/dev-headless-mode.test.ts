import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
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
  piCommand,
  piExtensionArgs,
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
