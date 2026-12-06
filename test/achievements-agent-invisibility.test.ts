import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MISSION_MCP_TOOLS } from "../src/server/mission-mcp.ts";
import { ACTION_EXCLUSIONS } from "../src/shared/telemetry-sources/action-exclusions.ts";
import { baseSessionSettings } from "../src/server/session-settings.ts";
import { typedSettings } from "../src/server/session-settings-owners.ts";
import { specializedSettings } from "../src/server/session-settings-specialized.ts";

// Agents see nothing about achievements: no prompt, standing instruction, MCP tool or skill names
// them. The one operator-approved exception is the `mission_settings` listing, which may carry the
// Achievements flag and the achievements setting rows (the off switch, the chime, and the glyph's
// title-bar visibility row). Every later achievements phase keeps this passing.

const root = fileURLToPath(new URL("..", import.meta.url));
const ACHIEVEMENT = /achievement/i;

/**
 * Every source that reaches an agent: the MCP server and its tools, standing instructions and
 * the instructions composer, harness adapters and their prompts, Foreman's and the LLM jobs'
 * prompts, residents, skills, and the dispatch prompt builders.
 */
const AGENT_SURFACES = [
  "src/mcp",
  "src/server/instructions",
  "src/server/harness",
  "src/server/foreman",
  "src/server/llm",
  "src/server/residents",
  "src/server/skills",
  "src/server/mission-mcp.ts",
  "src/server/mission-tools.ts",
  "src/server/task-contract.ts",
  "src/server/ask-channel-prompt.ts",
  "src/server/report-guidance.ts",
  "src/server/retro-tool.ts",
  "src/server/standards.ts",
  "skills",
];

function files(path: string): string[] {
  const absolute = join(root, path);
  if (!statSync(absolute).isDirectory()) return [absolute];
  return readdirSync(absolute, { recursive: true, encoding: "utf8" })
    .map((entry) => join(absolute, entry))
    .filter((entry) => statSync(entry).isFile());
}

test("no prompt, instruction, harness, MCP source or skill mentions achievements", () => {
  const scanned = AGENT_SURFACES.flatMap(files);
  assert.ok(scanned.length > 100, "the surfaces resolve to real files");
  const mentions = scanned.filter((file) => ACHIEVEMENT.test(readFileSync(file, "utf8"))).map((file) => relative(root, file));
  assert.deepEqual(mentions, []);
});

test("no Mission MCP tool is named for achievements", () => {
  assert.deepEqual(MISSION_MCP_TOOLS.filter((tool) => ACHIEVEMENT.test(tool)), []);
});

/** The keys the `mission_settings` listing may carry for achievements, and nothing else. */
const ALLOWED_SETTING = [
  /^featureFlags\.achievements$/,
  /^ui\.achievementsEnabled$/,
  /^ui\.achievementsChime$/,
  // The glyph's title-bar visibility row, published like every optional title-bar item.
  /^ui\.hiddenTopbarItems\.achievements$/,
];

test("the mission_settings listing names achievements only in the flag and its setting rows", () => {
  const neverWrite = (): never => assert.fail("the listing must not write");
  const catalog = [
    ...baseSessionSettings,
    ...typedSettings({
      harnesses: neverWrite, foreman: neverWrite, inspector: neverWrite, llm: neverWrite, shipping: neverWrite,
      skills: neverWrite, cost: neverWrite, worktrees: neverWrite, storageLimits: neverWrite, backups: neverWrite,
      workflows: neverWrite,
    })(),
    ...specializedSettings({ away: neverWrite, repoIndex: neverWrite }),
  ];
  const mentioning = catalog.filter((setting) => ACHIEVEMENT.test(JSON.stringify(setting, (_key, value: unknown) =>
    typeof value === "function" ? undefined : value)));
  assert.ok(mentioning.some((setting) => setting.key === "featureFlags.achievements"), "the flag is listed");
  // Phase 4 gave the settings their owners, so the off switch, the chime and the glyph's Display
  // > Title bar row are listed now, and they are the only rows beside the flag.
  assert.deepEqual(mentioning.map((setting) => setting.key).sort(), [
    "featureFlags.achievements", "ui.achievementsChime", "ui.achievementsEnabled", "ui.hiddenTopbarItems.achievements",
  ]);
  for (const setting of mentioning) {
    assert.ok(ALLOWED_SETTING.some((allowed) => allowed.test(setting.key)), `${setting.key} may not mention achievements`);
  }
});

test("every achievements route is listed in ACTION_EXCLUSIONS, reads included", () => {
  const source = readFileSync(join(root, "src/server/routes.ts"), "utf8");
  const routes = [...source.matchAll(/app\.(get|post|put|patch|delete)\(\s*"(\/api\/achievements[^"]*)"/g)]
    .map((match) => `${match[1]!.toUpperCase()} ${match[2]!}`);
  assert.ok(routes.includes("GET /api/achievements"), "the read route is registered");
  const excluded = new Set(ACTION_EXCLUSIONS.map(([method, path]) => `${method} ${path}`));
  assert.deepEqual(routes.filter((route) => !excluded.has(route)), []);
});
