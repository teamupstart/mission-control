import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import {
  geminiResidentAcpServers,
  geminiResidentAllowlistArgs,
  geminiServerNameProblem,
  geminiResidentMcpProblem,
  geminiSystemDefaultsPath,
  geminiSystemSettingsPath,
  geminiUnsupportedRemoteServers,
} from "../src/server/harness/gemini/resident-mcp.ts";
import type { ResidentMcpEntry } from "../src/server/harness/types.ts";

// A Gemini Resident's pinned set: what it renders, the allowlist it runs under, and the layers
// that refuse it. Fixture files only; the system paths are always overridden.

const ENTRIES: ResidentMcpEntry[] = [
  { name: "plain", options: {}, shape: "stdio", command: "node", args: ["a.mjs"], env: { A: "1" } },
  { name: "launched", options: {}, shape: "launcher", command: "node", args: ["l.mjs", "--credential", "/c"], env: {} },
  { name: "remote", options: {}, shape: "http", transport: "http", url: "https://x.example/mcp", headers: { H: "v" } },
];

test("pinned entries render as ACP servers: stdio for local and launcher entries, the configured transport for remote ones", () => {
  assert.deepEqual(geminiResidentAcpServers(ENTRIES), [
    { name: "plain", command: "node", args: ["a.mjs"], env: [{ name: "A", value: "1" }] },
    { name: "launched", command: "node", args: ["l.mjs", "--credential", "/c"], env: [] },
    { type: "http", name: "remote", url: "https://x.example/mcp", headers: [{ name: "H", value: "v" }] },
  ]);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, { http: true, sse: false }), []);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, { sse: true }), ["remote"]);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, undefined), ["remote"]);
});

test("the allowlist names Mission's server and the pinned set, and is never empty", () => {
  assert.deepEqual(geminiResidentAllowlistArgs("mission-control", ["a", "b", "a"]), ["--allowed-mcp-server-names", "mission-control,a,b"]);
  const [, none] = geminiResidentAllowlistArgs(null, []);
  assert.ok(none && none.length > 0);
});

test("a name the allowlist cannot match is refused, and a dotted name is not", () => {
  assert.equal(geminiServerNameProblem("foo.bar"), null);
  assert.match(geminiServerNameProblem("a,b")!, /comma/);
  assert.match(geminiServerNameProblem(" a")!, /whitespace/);
  assert.match(geminiServerNameProblem("a\t")!, /whitespace/);
  assert.throws(() => geminiResidentAllowlistArgs("mission-control", ["ok", "bad "]), /cannot be allowlisted/);
  assert.deepEqual(geminiResidentAllowlistArgs(null, ["foo.bar"]), ["--allowed-mcp-server-names", "foo.bar"]);
});

test("the system paths follow Gemini CLI's own resolution", () => {
  assert.equal(geminiSystemSettingsPath({}, "darwin"), "/Library/Application Support/GeminiCli/settings.json");
  assert.equal(geminiSystemSettingsPath({}, "linux"), "/etc/gemini-cli/settings.json");
  assert.equal(geminiSystemDefaultsPath({}, "linux"), "/etc/gemini-cli/system-defaults.json");
  assert.equal(geminiSystemDefaultsPath({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: "/x/s.json" }, "linux"), "/x/system-defaults.json");
  assert.equal(geminiSystemDefaultsPath({ GEMINI_CLI_SYSTEM_DEFAULTS_PATH: "/y/d.json" }, "linux"), "/y/d.json");
});

test("a workspace, system or system-defaults layer declaring an allowed name refuses the launch; other names pass", () => {
  const root = tempDir("gemini-resident-layers-");
  const cwd = join(root, "work");
  mkdirSync(join(cwd, ".gemini"), { recursive: true });
  const env = { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "system.json"), GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "defaults.json") };
  const check = () => geminiResidentMcpProblem({ cwd, missionServer: "mission-control", names: ["pinned"], env });
  assert.equal(check(), null, "no layer declares anything");
  writeFileSync(join(cwd, ".gemini", "settings.json"), '{ // comments are allowed\n "mcpServers": { "other": {} } }');
  assert.equal(check(), null, "the allowlist keeps other names from starting");
  writeFileSync(join(root, "system.json"), JSON.stringify({ mcpServers: { pinned: { command: "x" } } }));
  assert.match(check()!, /Gemini CLI's system settings .* also declare the MCP server pinned/);
  writeFileSync(join(root, "system.json"), "{}");
  writeFileSync(join(root, "defaults.json"), JSON.stringify({ mcpServers: { "mission-control": { command: "x" } } }));
  assert.match(check()!, /system defaults .* mission-control/);
  writeFileSync(join(root, "defaults.json"), "not json");
  assert.match(check()!, /is not valid JSON/, "an unreadable layer is not one known to declare nothing");
});
