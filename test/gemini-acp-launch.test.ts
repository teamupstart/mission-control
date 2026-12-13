import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGY_GEMINI_DIR_FLAG,
  AGY_SKIP_PERMISSIONS_FLAG,
  agySessionParams,
  agySystemPromptMeta,
  geminiAcpMcpServers,
  prepareGeminiAcpLaunch,
} from "../src/server/harness/gemini/acp-launch.ts";
import {
  AGY_GEMINI_DIR,
  AGY_MCP_CONFIG_FILE,
  agyMcpConfigPath,
  prepareAgyGeminiDir,
  refreshAgySessionSkills,
} from "../src/server/harness/gemini/agy-home.ts";
import type { MissionMcpDescriptor } from "../src/server/mission-mcp.ts";
import { tempDir } from "./temp-root.mjs";

// What one Gemini launch adds to `agy acp --disable-telemetry` (decision D4): Mission's server and
// a Resident's pinned set in `session/new` `mcpServers`, secondary worktrees as
// `additionalDirectories`, standing instructions as `_meta.antigravity.systemPrompt.append`, and a
// private `--gemini-dir` of links only when the operator's own MCP servers must stay out or a
// session carries its own skills. Fixture homes only: the operator's `~/.gemini` is never read.

const DESCRIPTOR: MissionMcpDescriptor = {
  serverName: "mission-control",
  command: "node",
  args: ["dist/mcp.mjs"],
  env: { MISSION_HOME: "/state", MISSION_SESSION_ID: "s-1" },
} as MissionMcpDescriptor;

test("the descriptor becomes ACP's stdio server shape, env as name/value pairs", () => {
  assert.deepEqual(geminiAcpMcpServers(DESCRIPTOR), [{
    name: "mission-control",
    command: "node",
    args: ["dist/mcp.mjs"],
    env: [{ name: "MISSION_HOME", value: "/state" }, { name: "MISSION_SESSION_ID", value: "s-1" }],
  }]);
  assert.deepEqual(geminiAcpMcpServers(null), []);
});

test("a bare launch adds nothing to agy acp", () => {
  const launch = prepareGeminiAcpLaunch({ mcp: null, extraDirs: [] });
  assert.deepEqual(launch, { args: [], mcpServers: [], additionalDirectories: [], sessionMeta: undefined });
  assert.deepEqual(agySessionParams(launch, "/repo", []), { cwd: "/repo", mcpServers: [] });
});

test("standing instructions ride agy's system-prompt append; blank text sends none", () => {
  assert.deepEqual(agySystemPromptMeta("  Follow the rules.  "), { antigravity: { systemPrompt: { append: "Follow the rules." } } });
  assert.equal(agySystemPromptMeta("   "), undefined);
  assert.equal(agySystemPromptMeta(null), undefined);
});

test("every session carries Mission's server, the secondary worktrees and the standing instructions", () => {
  const launch = prepareGeminiAcpLaunch({
    mcp: DESCRIPTOR,
    extraDirs: ["/wt/b", "/wt/c"],
    standingInstructions: "Keep it short.",
  });
  // No `--include-directories`, `--policy`, trust env or allowlist: those were Gemini CLI's.
  assert.deepEqual(launch.args, []);
  const params = agySessionParams(launch, "/wt/a", launch.mcpServers);
  assert.deepEqual(params, {
    cwd: "/wt/a",
    mcpServers: geminiAcpMcpServers(DESCRIPTOR),
    additionalDirectories: ["/wt/b", "/wt/c"],
    _meta: { antigravity: { systemPrompt: { append: "Keep it short." } } },
  });
  // Fresh arrays: a caller that edits one session's params cannot reach the next one's.
  params.additionalDirectories!.push("/elsewhere");
  params.mcpServers.length = 0;
  assert.deepEqual(agySessionParams(launch, "/wt/a", launch.mcpServers).additionalDirectories, ["/wt/b", "/wt/c"]);
  assert.equal(launch.mcpServers.length, 1);
});

test("bypass is agy's launch flag, never an ACP mode, and a private dir is passed by flag", () => {
  assert.deepEqual(prepareGeminiAcpLaunch({ mcp: null, extraDirs: [], permissionMode: "bypassPermissions" }).args, [AGY_SKIP_PERMISSIONS_FLAG]);
  for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) {
    assert.deepEqual(prepareGeminiAcpLaunch({ mcp: null, extraDirs: [], permissionMode: mode }).args, [], mode);
  }
  assert.deepEqual(prepareGeminiAcpLaunch({ mcp: null, extraDirs: [], geminiDir: "/state/agy-gemini-dir" }).args, [AGY_GEMINI_DIR_FLAG, "/state/agy-gemini-dir"]);
});

/** A fixture operator home with agy's store, an MCP config, a settings file and one skill. */
function operatorHome(): { home: string; gemini: string; stateHome: string; env: NodeJS.ProcessEnv } {
  const root = tempDir("agy-home-");
  const home = join(root, "home");
  const gemini = join(home, ".gemini");
  mkdirSync(join(gemini, "antigravity-cli", "brain"), { recursive: true });
  mkdirSync(join(gemini, "config"), { recursive: true });
  writeFileSync(join(gemini, "config", AGY_MCP_CONFIG_FILE), JSON.stringify({ mcpServers: { native: { command: "x" } } }));
  writeFileSync(join(gemini, "config", "settings.json"), "{}");
  mkdirSync(join(gemini, "skills", "operator-skill"), { recursive: true });
  writeFileSync(join(gemini, "skills", "operator-skill", "SKILL.md"), "---\nname: operator-skill\n---\n");
  writeFileSync(join(gemini, "GEMINI.md"), "operator memory\n");
  const stateHome = join(root, "state");
  mkdirSync(stateHome);
  return { home, gemini, stateHome, env: { HOME: home } };
}

/** Every file under `dir`, as `rel -> content`, following no links. */
function snapshot(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, rel))) {
    const path = join(dir, rel, entry);
    const key = join(rel, entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) Object.assign(out, snapshot(dir, key));
    else out[key] = stat.isSymbolicLink() ? `link:${readlinkSync(path)}` : `${readFileSync(path, "utf8")}@${stat.mtimeMs}`;
  }
  return out;
}

test("the operator's agy MCP config is read from ~/.gemini/config/mcp_config.json", () => {
  assert.equal(agyMcpConfigPath({ HOME: "/h" }), join("/h", ".gemini", "config", "mcp_config.json"));
});

test("a Resident's private dir leaves out the operator's MCP servers and links everything else back", () => {
  const fixture = operatorHome();
  const before = snapshot(fixture.gemini);
  const dir = prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: true, sessionSkills: null, baseEnv: fixture.env });
  assert.equal(dir, join(fixture.stateHome, AGY_GEMINI_DIR));
  // The conversation store is the operator's own, so transcripts and resume find it.
  assert.equal(readlinkSync(join(dir, "antigravity-cli")), join(fixture.gemini, "antigravity-cli"));
  assert.equal(readlinkSync(join(dir, "GEMINI.md")), join(fixture.gemini, "GEMINI.md"));
  assert.equal(readlinkSync(join(dir, "skills")), join(fixture.gemini, "skills"));
  // `config` is a real folder: settings linked, the MCP server file absent.
  assert.ok(lstatSync(join(dir, "config")).isDirectory() && !lstatSync(join(dir, "config")).isSymbolicLink());
  assert.equal(readlinkSync(join(dir, "config", "settings.json")), join(fixture.gemini, "config", "settings.json"));
  assert.equal(existsSync(join(dir, "config", AGY_MCP_CONFIG_FILE)), false);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // Nothing in the operator's `~/.gemini` was written.
  assert.deepEqual(snapshot(fixture.gemini), before);
});

test("a non-Resident private dir links the operator's whole config, MCP servers included", () => {
  const fixture = operatorHome();
  const dir = prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: false, sessionSkills: null, baseEnv: fixture.env });
  assert.equal(readlinkSync(join(dir, "config")), join(fixture.gemini, "config"));
});

test("a rebuilt Resident dir drops a stale link to the operator's MCP config", () => {
  const fixture = operatorHome();
  prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: false, sessionSkills: null, baseEnv: fixture.env });
  const dir = prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: true, sessionSkills: null, baseEnv: fixture.env });
  assert.equal(lstatSync(join(dir, "config")).isSymbolicLink(), false);
  assert.equal(existsSync(join(dir, "config", AGY_MCP_CONFIG_FILE)), false);
});

test("a session's skills sit beside the operator's in the private dir, and a skills change reaches them", () => {
  const fixture = operatorHome();
  const bundle = tempDir("agy-session-skills-");
  mkdirSync(join(bundle, "mission-alpha"), { recursive: true });
  writeFileSync(join(bundle, "mission-alpha", "SKILL.md"), "---\nname: mission-alpha\n---\n");
  const before = snapshot(fixture.gemini);
  const dir = prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: false, sessionSkills: bundle, baseEnv: fixture.env });
  const skills = join(dir, "skills");
  assert.ok(lstatSync(skills).isDirectory() && !lstatSync(skills).isSymbolicLink());
  assert.deepEqual(readdirSync(skills).sort(), ["mission-alpha", "operator-skill"]);

  mkdirSync(join(bundle, "mission-beta"), { recursive: true });
  writeFileSync(join(bundle, "mission-beta", "SKILL.md"), "---\nname: mission-beta\n---\n");
  assert.equal(refreshAgySessionSkills(fixture.stateHome, bundle, fixture.env), true);
  assert.deepEqual(readdirSync(skills).sort(), ["mission-alpha", "mission-beta", "operator-skill"]);
  assert.deepEqual(snapshot(fixture.gemini), before, "the operator's skills folder is untouched");
  rmSync(bundle, { recursive: true, force: true });
});

test("a skills refresh for a launch with no private skills folder does nothing", () => {
  const fixture = operatorHome();
  assert.equal(refreshAgySessionSkills(fixture.stateHome, "/nowhere", fixture.env), false);
});

test("a private dir is refused before agy has ever run, so no conversation is born in a disposable folder", () => {
  const fixture = operatorHome();
  rmSync(join(fixture.gemini, "antigravity-cli"), { recursive: true, force: true });
  assert.throws(
    () => prepareAgyGeminiDir({ stateHome: fixture.stateHome, isolateMcp: true, sessionSkills: null, baseEnv: fixture.env }),
    /agy acp --login/,
  );
  assert.equal(existsSync(join(fixture.stateHome, AGY_GEMINI_DIR)), false);
});
