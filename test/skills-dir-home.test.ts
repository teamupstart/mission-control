import assert from "node:assert/strict";
import { test } from "node:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { capabilitiesFor } from "../src/shared/harness-capabilities.ts";
import { skillsDirFor } from "../src/server/skills/reconcile.ts";
import { tempDir } from "./temp-root.mjs";

// Path resolution only: nothing here touches a skills directory.
const STATE_HOMES = ["MISSION_HOME", "FLEET_HOME", "HARNESS_HOME"] as const;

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
