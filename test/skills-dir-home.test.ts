import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { capabilitiesFor, HARNESS_CAPABILITIES } from "../src/shared/harness-capabilities.ts";
import { AGENT_TYPES } from "../src/shared/types.ts";
import { extensionsDirFor, skillsDirFor } from "../src/server/skills/reconcile.ts";
import { globalSkillFoldersReadBy } from "../src/server/skills/session-bundle.ts";
import { tempDir } from "./temp-root.mjs";

// Path resolution only: nothing here touches a skills directory.
const STATE_HOMES = ["MISSION_HOME", "FLEET_HOME", "HARNESS_HOME"] as const;
const PINS = ["CLAUDE_SKILLS_DIR", "CODEX_SKILLS_DIR", "PI_SKILLS_DIR", "GEMINI_SKILLS_DIR", "PI_EXTENSIONS_DIR", "GEMINI_CLI_HOME"] as const;
const SKILL_SPECS = AGENT_TYPES.flatMap((agent) => HARNESS_CAPABILITIES[agent].skills ?? []);

function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const saved = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try { body(); } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("Gemini's skills directory follows a moved GEMINI_CLI_HOME, after the override and isolation", () => {
  const spec = capabilitiesFor("gemini").skills!;
  const moved = tempDir("gemini-cli-home-");
  const unisolated = Object.fromEntries(STATE_HOMES.map((name) => [name, undefined]));
  withEnv({ ...unisolated, GEMINI_SKILLS_DIR: undefined, GEMINI_CLI_HOME: moved }, () => {
    assert.equal(skillsDirFor(spec), join(moved, ".gemini", "skills"));
  });
  withEnv({ ...unisolated, GEMINI_SKILLS_DIR: undefined, GEMINI_CLI_HOME: " ~/elsewhere " }, () => {
    assert.equal(skillsDirFor(spec), join(homedir(), "elsewhere", ".gemini", "skills"));
  });
  withEnv({ ...unisolated, GEMINI_SKILLS_DIR: undefined, GEMINI_CLI_HOME: " " }, () => {
    assert.equal(skillsDirFor(spec), join(homedir(), ".gemini", "skills"));
  });
  // An isolated daemon keeps its own directory, and the named override still wins over both.
  withEnv({ ...unisolated, MISSION_HOME: moved, GEMINI_SKILLS_DIR: undefined, GEMINI_CLI_HOME: moved }, () => {
    assert.equal(skillsDirFor(spec), join(moved, "gemini-skills"));
  });
  withEnv({ GEMINI_SKILLS_DIR: join(moved, "named") }, () => {
    assert.equal(skillsDirFor(spec), join(moved, "named"));
  });
});

test("a harness that declares no home variable ignores GEMINI_CLI_HOME", () => {
  const spec = capabilitiesFor("claude").skills!;
  const unisolated = Object.fromEntries(STATE_HOMES.map((name) => [name, undefined]));
  withEnv({ ...unisolated, CLAUDE_SKILLS_DIR: undefined, GEMINI_CLI_HOME: tempDir("gemini-cli-home-") }, () => {
    assert.equal(skillsDirFor(spec), join(homedir(), ".claude", "skills"));
  });
});

/**
 * Every state home alias and every directory pin cleared, then `home` as the account's home and
 * `values` on top. `homedir()` reads `HOME`, so a fake one stands in for the operator's.
 */
function underHome(home: string, values: Record<string, string>, body: () => void): void {
  const cleared = Object.fromEntries([...STATE_HOMES, ...PINS].map((name) => [name, undefined]));
  withEnv({ ...cleared, HOME: home, ...values }, body);
}

/** Where every declaring harness's skills, Claude's bundle reads and Pi's extension resolve. */
function resolved(): { skills: string[]; claudeReads: string[]; piExtensions: string } {
  return {
    skills: SKILL_SPECS.map((spec) => skillsDirFor(spec)),
    claudeReads: globalSkillFoldersReadBy("claude"),
    piExtensions: extensionsDirFor(capabilitiesFor("pi").extensions!),
  };
}

function realLayout(home: string) {
  return {
    skills: SKILL_SPECS.map((spec) => join(home, ...spec.homeDir)),
    claudeReads: [join(home, ".claude", "skills")],
    piExtensions: join(home, ...capabilitiesFor("pi").extensions!.homeDir),
  };
}

function isolatedLayout(stateHome: string) {
  return {
    skills: SKILL_SPECS.map((spec) => join(stateHome, spec.isolatedDirName)),
    claudeReads: [join(stateHome, "claude-skills")],
    piExtensions: join(stateHome, capabilitiesFor("pi").extensions!.isolatedDirName),
  };
}

test("an explicit home that is the default state dir resolves to the harnesses' real folders", () => {
  // The packaged app is launched with MISSION_HOME naming ~/.mission-control. Its DB is the
  // operator's real config, so the reconciler and the session bundle must both see the folders
  // the harnesses read, in every spelling the launchers hand over.
  const home = tempDir("skills-default-home-");
  const state = join(home, ".mission-control");
  mkdirSync(state);
  const alias = join(home, "state-alias");
  symlinkSync(state, alias, "dir");
  for (const [spelling, values] of Object.entries<Record<string, string>>({
    exact: { MISSION_HOME: state },
    trailingSlash: { MISSION_HOME: `${state}/` },
    symlinked: { MISSION_HOME: alias },
    olderAlias: { FLEET_HOME: state },
  })) {
    underHome(home, values, () => assert.deepEqual(resolved(), realLayout(home), spelling));
  }

  // A first launch, before the daemon has created the state dir, names the same home.
  const fresh = tempDir("skills-default-home-fresh-");
  underHome(fresh, { MISSION_HOME: join(fresh, ".mission-control") }, () => {
    assert.deepEqual(resolved(), realLayout(fresh));
  });

  // An install still under an older name is the default while nothing newer exists.
  const legacy = tempDir("skills-default-home-legacy-");
  mkdirSync(join(legacy, ".fleet-control"));
  underHome(legacy, { MISSION_HOME: join(legacy, ".fleet-control") }, () => {
    assert.deepEqual(resolved(), realLayout(legacy));
  });

  // A named directory still wins over the default home, as it does over an isolated one.
  underHome(home, { MISSION_HOME: state, CLAUDE_SKILLS_DIR: join(home, "named") }, () => {
    assert.equal(skillsDirFor(capabilitiesFor("claude").skills!), join(home, "named"));
  });
});

test("an explicit home that is not the default state dir stays isolated", () => {
  // The protection `skillsDirFor` exists for: a second daemon has its own config and must not
  // reconcile, or count as delivered, the links of the install it is not.
  const home = tempDir("skills-isolated-home-");
  mkdirSync(join(home, ".mission-control"));
  const other = join(home, "second-daemon-state");
  mkdirSync(other);
  const stale = join(home, ".fleet-control");
  mkdirSync(stale);
  const lookalike = join(home, ".mission-control-dev");
  const elsewhere = tempDir("skills-isolated-elsewhere-");
  for (const [name, stateHome] of Object.entries({
    other,
    // An older-named dir beside the current one is not the install the account resolves to.
    staleOlderName: stale,
    lookalike,
    // A temp home, as every test and e2e daemon runs on.
    elsewhere,
  })) {
    underHome(home, { MISSION_HOME: stateHome }, () => assert.deepEqual(resolved(), isolatedLayout(stateHome), name));
  }
});
