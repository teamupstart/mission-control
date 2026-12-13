import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./temp-root.mjs";

// The session launch path an operator reaches when they dispatch a Gemini session on agy acp
// with session-scoped skills on: the real `SdkSupervisor`, the real registry, the shipped agy
// ACP driver, and the browser suite's fake `agy` binary in place of the CLI (no model, no
// tokens). The launch's private `--gemini-dir` cannot be written. The session's skill folder
// rides only in that dir, so the launch has to fail instead of starting a session without it.

const home = tempDir("gemini-acp-skill-folder-launch-");
const catalogDir = join(home, "catalog");
const operatorGemini = join(home, "operator-gemini");
const recordDir = join(home, "records");
process.env.MISSION_HOME = home;
process.env.FLEET_SKILLS_DIR = catalogDir;
process.env.CLAUDE_SKILLS_DIR = join(home, "claude-skills");
process.env.CODEX_SKILLS_DIR = join(operatorGemini, ".agents", "skills");
process.env.GEMINI_SKILLS_DIR = join(operatorGemini, ".gemini", "skills");
process.env.PI_SKILLS_DIR = join(home, "pi-skills");
// The operator's agy has run here, so only the unwritable private dir can refuse the launch.
process.env.HOME = operatorGemini;
mkdirSync(join(operatorGemini, ".gemini", "antigravity-cli"), { recursive: true });
process.env.MC_E2E_RECORD_DIR = recordDir;
// The browser suite's fake `agy`, behind a wrapper so the locator finds an executable.
const fakeAgy = join(home, "bin", "agy");
mkdirSync(join(home, "bin"), { recursive: true });
writeFileSync(fakeAgy, `#!/bin/sh\nexec "${process.execPath}" "${resolve("e2e/fixtures/fake-agy.mjs")}" "$@"\n`);
chmodSync(fakeAgy, 0o755);
process.env.MISSION_AGY_BIN = fakeAgy;

const { Registry } = await import("../src/server/registry.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { setSkillsConfig } = await import("../src/server/skills/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { closeDb } = await import("../src/server/db.ts");

// The refused launch writes Gemini's global links back and records the operator notice, so the
// database has been written: close it before removing its home, or the checkpoint worker can
// still be writing the WAL there when the tree is removed (ENOTEMPTY).
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

mkdirSync(join(catalogDir, "alpha"), { recursive: true });
writeFileSync(
  join(catalogDir, "alpha", "SKILL.md"),
  "---\nname: alpha\ndescription: alpha skill\nmetadata:\n  mission:\n    category: c\n    enforcement: triggered\n---\nSay alpha.\n",
);
setSkillsConfig({ enabled: true, defaultSkillEnabled: true, skills: { alpha: true } } as Parameters<typeof setSkillsConfig>[0]);
assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled: true }).ok, true);

function acpRequests(): string[] {
  const dir = join(recordDir, "agy-acp");
  return existsSync(dir) ? readdirSync(dir) : [];
}

test("a Gemini launch whose private --gemini-dir cannot be written fails, and no session starts without its skill folder", async () => {
  // A state home holding a FILE where the private `--gemini-dir` belongs: the dir, and so the
  // session's skill folder, cannot be made.
  const stateHome = join(home, "agent-state");
  mkdirSync(stateHome, { recursive: true });
  writeFileSync(join(stateHome, "agy-gemini-dir"), "");
  const cwd = tempDir("gemini-acp-skill-folder-cwd-");
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    let outcome: string;
    try {
      const session = await supervisor.start({
        agent: "gemini",
        name: "Gemini with skills",
        cwd,
        prompt: "hello",
        model: null,
        effort: null,
        permissionMode: null,
        mcp: { serverName: "mission-control", command: process.execPath, args: ["-e", ""], env: { MISSION_HOME: stateHome } },
        taskId: null,
      });
      outcome = `the launch resolved and session ${session.id} started (state ${session.state}) without its skill folder`;
    } catch (err) {
      outcome = `rejected: ${err instanceof Error ? err.message : String(err)}`;
    }
    assert.match(outcome, /^rejected: agy's private configuration could not be written, so this session's skill folder cannot reach it/);
    assert.deepEqual(registry.sessionList().filter((s) => s.agent === "gemini").map((s) => s.id), [], "no Gemini session is registered");
    assert.deepEqual(acpRequests(), [], "agy was never asked to start a session");
  } finally {
    await supervisor.stopAll(50);
  }
});
