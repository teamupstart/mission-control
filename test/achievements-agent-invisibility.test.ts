import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COPILOT_MISSION_MCP_TOOLS, COPILOT_WAKE_REFUSED_TOOLS, MISSION_MCP_TOOLS } from "../src/server/mission-mcp.ts";
import { MISSION_MCP_RESTRICTED_ONLY_TOOLS, missionMcpToolOffered } from "../src/shared/mission-mcp-calls.ts";
import { BUILTIN_RESIDENTS } from "../src/server/residents/builtin-residents.ts";
import { BUILTIN_PERSONAS } from "../src/server/workflows/builtin-personas.ts";
import { ACTION_EXCLUSIONS } from "../src/shared/telemetry-sources/action-exclusions.ts";
import { baseSessionSettings } from "../src/server/session-settings.ts";
import { typedSettings } from "../src/server/session-settings-owners.ts";
import { specializedSettings } from "../src/server/session-settings-specialized.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { setUiConfig } from "../src/server/ui-config.ts";
import { ACHIEVEMENTS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { TOPBAR_ITEMS, topbarItemAvailable } from "../src/shared/topbar-items-settings.ts";

// Agents see nothing about achievements: no prompt, standing instruction, MCP tool or skill names
// them. Two exceptions, each named here and nowhere else:
//
// - The `mission_settings` listing may carry the Achievements flag and the achievements setting
//   rows (the off switch, the chime, and the glyph's title-bar visibility row).
// - Copilot, and only Copilot, reads the person's progress through one tool,
//   `copilot_get_achievements` (Phase 4 of `docs/plans/copilot/`). Its name may appear in Copilot's
//   own Persona, its wake prompt, its tool list and the MCP server that offers it only to Copilot;
//   no other agent's server lists it, and the daemon refuses every other caller
//   (`test/copilot-memory-routes.test.ts`).
//
// Every later achievements phase keeps this passing.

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
  // Every Persona's guidance, as written and as shipped: a Persona reaches whichever agent runs it.
  "personas",
  "src/server/workflows/builtin-personas.generated.ts",
];

/** The one tool through which Copilot reads the person's progress. */
const COPILOT_EXCEPTION = "copilot_get_achievements";
/** The only files that may name it: Copilot's tool lists, its Persona and its wake prompt. */
const EXCEPTION_FILES = [
  "personas/copilot.md",
  "src/mcp/server.ts",
  "src/server/mission-mcp.ts",
  "src/server/residents/builtin-residents.ts",
  "src/server/workflows/builtin-personas.generated.ts",
];

function files(path: string): string[] {
  const absolute = join(root, path);
  if (!statSync(absolute).isDirectory()) return [absolute];
  return readdirSync(absolute, { recursive: true, encoding: "utf8" })
    .map((entry) => join(absolute, entry))
    .filter((entry) => statSync(entry).isFile());
}

test("no prompt, instruction, harness, MCP source, Persona or skill mentions achievements, but for Copilot's one tool", () => {
  const scanned = AGENT_SURFACES.flatMap(files);
  assert.ok(scanned.length > 100, "the surfaces resolve to real files");
  const read = (file: string) => readFileSync(file, "utf8");
  const mentions = scanned
    .filter((file) => ACHIEVEMENT.test(read(file).replaceAll(COPILOT_EXCEPTION, "")))
    .map((file) => relative(root, file));
  assert.deepEqual(mentions, []);
  const naming = scanned.filter((file) => read(file).includes(COPILOT_EXCEPTION)).map((file) => relative(root, file)).sort();
  assert.deepEqual(naming, EXCEPTION_FILES);
});

test("exactly one Mission MCP tool is named for achievements, and only Copilot has it", () => {
  assert.deepEqual(MISSION_MCP_TOOLS.filter((tool) => ACHIEVEMENT.test(tool)), [COPILOT_EXCEPTION]);
  assert.ok((COPILOT_MISSION_MCP_TOOLS as readonly string[]).includes(COPILOT_EXCEPTION));
  // An ordinary session's server never offers it; Copilot's restricted server does.
  assert.ok((MISSION_MCP_RESTRICTED_ONLY_TOOLS as readonly string[]).includes(COPILOT_EXCEPTION));
  assert.equal(missionMcpToolOffered(null, COPILOT_EXCEPTION), false);
  // Only the daemon's own probe of a bundle sees it on an unrestricted server.
  assert.equal(missionMcpToolOffered(null, COPILOT_EXCEPTION, true), true);
  assert.equal(missionMcpToolOffered(COPILOT_MISSION_MCP_TOOLS, COPILOT_EXCEPTION), true);
  assert.equal(missionMcpToolOffered(["list_tasks"], COPILOT_EXCEPTION), false);
  // Reading progress is suggesting, so a wake may do it.
  assert.equal((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(COPILOT_EXCEPTION), false);
});

// Copilot's Phase 2 and 3 tools, offered to every server and refused by the daemon for any caller
// but Copilot. Every later `copilot_*` tool is restricted-only, so no other agent sees its name.
const COPILOT_TOOLS_OFFERED_TO_ALL = ["copilot_search_docs", "copilot_read_doc", "copilot_show"];

test("every Copilot-only tool Copilot's server names is one only a restricted server offers", () => {
  for (const tool of MISSION_MCP_RESTRICTED_ONLY_TOOLS) {
    assert.ok((COPILOT_MISSION_MCP_TOOLS as readonly string[]).includes(tool), `${tool} is in Copilot's tool list`);
  }
  for (const tool of COPILOT_MISSION_MCP_TOOLS) {
    if (!tool.startsWith("copilot_") || COPILOT_TOOLS_OFFERED_TO_ALL.includes(tool)) continue;
    assert.ok((MISSION_MCP_RESTRICTED_ONLY_TOOLS as readonly string[]).includes(tool),
      `${tool} is Copilot-only, so add it to MISSION_MCP_RESTRICTED_ONLY_TOOLS or every agent's server lists it`);
  }
});

test("among Personas and residents, only Copilot's are told about the tool", () => {
  for (const persona of BUILTIN_PERSONAS) {
    assert.equal(ACHIEVEMENT.test(persona.guidanceMarkdown), persona.id === "builtin:copilot", persona.id);
  }
  for (const resident of BUILTIN_RESIDENTS) {
    const text = JSON.stringify(resident.settings);
    assert.equal(text.includes(COPILOT_EXCEPTION), resident.id === "builtin:copilot", resident.id);
    assert.equal(ACHIEVEMENT.test(text.replaceAll(COPILOT_EXCEPTION, "")), false, resident.id);
  }
});

/** The keys the `mission_settings` listing may carry for achievements, and nothing else. */
const ALLOWED_SETTING = [
  /^featureFlags\.achievements$/,
  /^ui\.achievementsEnabled$/,
  /^ui\.achievementsChime$/,
  // The glyph's title-bar visibility row, published like every optional title-bar item.
  /^ui\.hiddenTopbarItems\.achievements$/,
];

/** Every setting `mission_settings` lists, with owners that refuse to write. */
function listedSettings() {
  const neverWrite = (): never => assert.fail("the listing must not write");
  return [
    ...baseSessionSettings,
    ...typedSettings({
      harnesses: neverWrite, foreman: neverWrite, inspector: neverWrite, llm: neverWrite, shipping: neverWrite,
      skills: neverWrite, cost: neverWrite, costDashboard: neverWrite, worktrees: neverWrite, storageLimits: neverWrite, backups: neverWrite,
      workflows: neverWrite,
    })(),
    ...specializedSettings({ away: neverWrite, repoIndex: neverWrite }),
  ];
}

test("the mission_settings listing names achievements only in the flag and its setting rows", () => {
  const catalog = listedSettings();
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

test("mission_settings offers the glyph's Title bar row exactly when the panel lists it", () => {
  const row = listedSettings().find((setting) => setting.key === "ui.hiddenTopbarItems.achievements");
  assert.ok(row?.available, "the row is gated");
  const item = TOPBAR_ITEMS.find((candidate) => candidate.id === "achievements")!;
  try {
    for (const flagOn of [false, true]) {
      for (const achievementsEnabled of [false, true]) {
        applyFeatureFlagIntent({ kind: "flag", id: ACHIEVEMENTS_FLAG_ID, enabled: flagOn });
        setUiConfig({ achievementsEnabled });
        // The panel's answer for the same flag and switch: one predicate, on the registry entry.
        const panel = topbarItemAvailable(item, { flagOn: () => flagOn, achievementsEnabled });
        assert.equal(panel, flagOn && achievementsEnabled);
        assert.equal(row.available(), panel, JSON.stringify({ flagOn, achievementsEnabled }));
      }
    }
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: ACHIEVEMENTS_FLAG_ID, enabled: false });
    setUiConfig({ achievementsEnabled: true });
  }
});
