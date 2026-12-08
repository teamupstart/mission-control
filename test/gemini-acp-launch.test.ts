import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { tempDir } from "./temp-root.mjs";
import {
  GEMINI_MISSION_POLICY_FILE,
  geminiAcpMcpServers,
  geminiMissionPolicyToml,
  prepareGeminiAcpLaunch,
} from "../src/server/harness/gemini/acp-launch.ts";
import { geminiTerminalMissionLaunch } from "../src/server/harness/gemini/launch.ts";

// Everything an embedded Gemini launch adds beyond the bare agent. Fixture homes only: the user
// settings are read from `GEMINI_CLI_HOME` passed as `baseEnv`, never the host's `~/.gemini`.

const MCP = { serverName: "mission-control", command: "/n", args: ["/s.mjs"], env: { A: "1" } };

function fixture() {
  const root = tempDir("gemini-acp-launch-");
  const cliHome = join(root, "cli-home");
  const cwd = join(root, "repo");
  const stateHome = join(root, "state");
  mkdirSync(join(cliHome, ".gemini"), { recursive: true });
  mkdirSync(join(cwd, ".gemini"), { recursive: true });
  // Every layer named inside the fixture, so the machine's system settings never decide a test.
  const baseEnv = {
    GEMINI_CLI_HOME: cliHome,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "system-settings.json"),
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "system-defaults.json"),
  };
  return { root, cliHome, cwd, stateHome, baseEnv };
}

test("the policy lets Mission's question tools run and sends Gemini's own ask to the inbox", () => {
  const policy = parseToml(geminiMissionPolicyToml("mission-control")) as { rule: Array<Record<string, unknown>> };
  assert.deepEqual(
    policy.rule.filter((r) => r.decision === "allow").map((r) => [r.mcpName, r.toolName]),
    [["mission-control", "request_input"], ["mission-control", "request_plan_decisions"]],
  );
  assert.deepEqual(policy.rule.filter((r) => r.decision === "deny").map((r) => r.toolName), ["ask_user"]);
  assert.ok(policy.rule.every((r) => r.priority === 900));
});

test("the descriptor becomes ACP's stdio server shape, env as name/value pairs", () => {
  assert.deepEqual(geminiAcpMcpServers(null), []);
  assert.deepEqual(geminiAcpMcpServers(MCP), [
    { name: "mission-control", command: "/n", args: ["/s.mjs"], env: [{ name: "A", value: "1" }] },
  ]);
});

test("a launch carrying Mission's server trusts its workspace and passes the operator's policies along", () => {
  const { cliHome, cwd, stateHome, baseEnv } = fixture();
  writeFileSync(join(cliHome, ".gemini", "settings.json"), '{\n  // user\n  "policyPaths": ["/p/user.toml", "/p/shared.toml"],\n}\n');
  writeFileSync(join(cwd, ".gemini", "settings.json"), '{"policyPaths": ["/p/shared.toml", "/p/workspace.toml"]}');
  const launch = prepareGeminiAcpLaunch({ cwd, stateHome, mcp: MCP, extraDirs: ["/a", "/b"], baseEnv });
  const own = join(stateHome, GEMINI_MISSION_POLICY_FILE);
  // `--policy` replaces the `policyPaths` setting, so the operator's paths ride along, once each.
  assert.deepEqual(launch.args, [
    "--include-directories", "/a",
    "--include-directories", "/b",
    "--policy", own,
    "--policy", "/p/user.toml",
    "--policy", "/p/shared.toml",
    "--policy", "/p/workspace.toml",
  ]);
  assert.deepEqual(launch.env, { GEMINI_CLI_TRUST_WORKSPACE: "true" });
  assert.equal(statSync(own).mode & 0o777, 0o600);
  assert.equal(readFileSync(own, "utf8"), geminiMissionPolicyToml("mission-control"));
});

test("an inherited policy path holding a comma is refused rather than split into two", () => {
  const { cliHome, cwd, stateHome, baseEnv } = fixture();
  writeFileSync(join(cliHome, ".gemini", "settings.json"), '{"policyPaths": ["/p/a,b.toml"]}');
  assert.throws(
    () => prepareGeminiAcpLaunch({ cwd, stateHome, mcp: MCP, extraDirs: [], baseEnv }),
    /contains a comma/,
  );
});

test("unreadable or malformed settings contribute no policy paths", () => {
  const { cliHome, cwd, stateHome, baseEnv } = fixture();
  writeFileSync(join(cliHome, ".gemini", "settings.json"), "{not json");
  writeFileSync(join(cwd, ".gemini", "settings.json"), '{"policyPaths": "not a list"}');
  const launch = prepareGeminiAcpLaunch({ cwd, stateHome, mcp: MCP, extraDirs: [], baseEnv });
  assert.deepEqual(launch.args, ["--policy", join(stateHome, GEMINI_MISSION_POLICY_FILE)]);
});

test("a terminal launch carries Mission's server in its own home, trusts its folder by argv and carries the policy", () => {
  const f = fixture();
  // The operator's own settings: a policy path, an unrelated server, and a same-name
  // machine registration that this launch replaces rather than uses.
  writeFileSync(join(f.cliHome, ".gemini", "settings.json"), JSON.stringify({
    policyPaths: ["/operator/rules.toml"],
    mcpServers: { "mission-control": { command: "/machine/node" }, other: { command: "/o" } },
  }));
  writeFileSync(join(f.cliHome, ".gemini", "oauth_creds.json"), "{}");
  const launch = geminiTerminalMissionLaunch({
    cwd: f.cwd,
    stateHome: f.stateHome,
    descriptor: MCP,
    standingInstructions: "Never force-push.",
    baseEnv: f.baseEnv,
  });
  const policy = join(f.stateHome, GEMINI_MISSION_POLICY_FILE);
  // Argv rather than the trust env, so a managed resume, which renders argv alone, carries it too.
  assert.deepEqual(launch.args, ["--skip-trust", "--policy", policy, "--policy", "/operator/rules.toml"]);
  assert.equal(launch.missionMcp, true);
  assert.equal(readFileSync(policy, "utf8"), geminiMissionPolicyToml("mission-control"));
  const home = launch.env.GEMINI_CLI_HOME!;
  const settingsPath = join(home, ".gemini", "settings.json");
  assert.equal(lstatSync(settingsPath).isSymbolicLink(), false, "a copy, never the operator's file");
  assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { policyPaths: string[]; mcpServers: Record<string, unknown> };
  assert.deepEqual(settings.mcpServers, {
    "mission-control": { command: "/n", args: ["/s.mjs"], env: { A: "1" } },
    other: { command: "/o" },
  });
  assert.deepEqual(settings.policyPaths, ["/operator/rules.toml"]);
  // The operator's file is untouched, and everything else is linked back to it.
  assert.match(readFileSync(join(f.cliHome, ".gemini", "settings.json"), "utf8"), /\/machine\/node/);
  assert.equal(readlinkSync(join(home, ".gemini", "oauth_creds.json")), join(f.cliHome, ".gemini", "oauth_creds.json"));
  assert.equal(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8"), "Never force-push.\n");
});

test("a terminal launch with only standing instructions trusts nothing, writes no policy, and keeps the settings linked", () => {
  const f = fixture();
  writeFileSync(join(f.cliHome, ".gemini", "settings.json"), "{}");
  const launch = geminiTerminalMissionLaunch({
    cwd: f.cwd, stateHome: f.stateHome, descriptor: null, standingInstructions: "Rule.", baseEnv: f.baseEnv,
  });
  assert.deepEqual(launch.args, []);
  assert.equal(launch.missionMcp, false);
  const home = launch.env.GEMINI_CLI_HOME!;
  assert.equal(lstatSync(join(home, ".gemini", "settings.json")).isSymbolicLink(), true);
  assert.throws(() => statSync(join(f.stateHome, GEMINI_MISSION_POLICY_FILE)));
  assert.equal(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8"), "Rule.\n");
});

test("a terminal launch with nothing to carry renders nothing and writes no overlay", () => {
  const f = fixture();
  const launch = geminiTerminalMissionLaunch({
    cwd: f.cwd, stateHome: f.stateHome, descriptor: null, standingInstructions: "  ", baseEnv: f.baseEnv,
  });
  assert.deepEqual(launch, { args: [], env: {}, missionMcp: false });
});

test("operator settings that are not JSON refuse the launch rather than lose them", () => {
  const f = fixture();
  writeFileSync(join(f.cliHome, ".gemini", "settings.json"), "{not json");
  assert.throws(
    () => geminiTerminalMissionLaunch({ cwd: f.cwd, stateHome: f.stateHome, descriptor: MCP, standingInstructions: "", baseEnv: f.baseEnv }),
    /could not be read as JSON/,
  );
});

test("the inherited policy comes from all four settings layers, a relative system path read from the launch's cwd", () => {
  const f = fixture();
  const policy = (paths: string[]) => JSON.stringify({ policyPaths: paths });
  writeFileSync(join(f.root, "system-defaults.json"), policy(["/defaults/rules.toml"]));
  writeFileSync(join(f.cliHome, ".gemini", "settings.json"), policy(["/user/rules.toml"]));
  writeFileSync(join(f.cwd, ".gemini", "settings.json"), policy(["/workspace/rules.toml"]));
  writeFileSync(join(f.cwd, "system.json"), policy(["/system/rules.toml"]));
  const launch = geminiTerminalMissionLaunch({
    cwd: f.cwd, stateHome: f.stateHome, descriptor: MCP, standingInstructions: "",
    baseEnv: { ...f.baseEnv, GEMINI_CLI_SYSTEM_SETTINGS_PATH: "system.json" },
  });
  const inherited = launch.args.filter((arg, i) => launch.args[i - 1] === "--policy").slice(1);
  assert.deepEqual(inherited, ["/defaults/rules.toml", "/user/rules.toml", "/workspace/rules.toml", "/system/rules.toml"]);
});

test("a workspace or system layer that declares Mission's server name refuses the launch on both runtimes", () => {
  for (const layer of ["workspace", "system"] as const) {
    const f = fixture();
    const path = layer === "workspace" ? join(f.cwd, ".gemini", "settings.json") : join(f.root, "system-settings.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { "mission-control": { command: "/elsewhere" } } }));
    assert.throws(
      () => geminiTerminalMissionLaunch({ cwd: f.cwd, stateHome: f.stateHome, descriptor: MCP, standingInstructions: "", baseEnv: f.baseEnv }),
      /would not run Mission Control's own MCP server: .*mission-control/,
      `terminal, ${layer}`,
    );
    assert.throws(
      () => prepareGeminiAcpLaunch({ cwd: f.cwd, stateHome: f.stateHome, mcp: MCP, extraDirs: [], baseEnv: f.baseEnv }),
      /would not run Mission Control's own MCP server: .*mission-control/,
      `embedded, ${layer}`,
    );
  }
});
