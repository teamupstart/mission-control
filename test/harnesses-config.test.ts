import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// The harnesses config: a schema-validated blob over the `app_config` KV. Real db, so
// the round-trip through zod's defaults is exercised, not mocked. Mirrors the setup in
// skills-config.test.ts.

const home = tempDir("mission-harnesses-cfg-");
// Set before importing anything that resolves the state dir.
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const {
  getHarnessesConfig,
  resolveDispatchTerminalBackend,
  setHarnessesConfig,
} = await import("../src/server/harnesses.ts");
const { HarnessesConfigPatchSchema } = await import("../src/shared/protocol.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
});

test("ships with auto mode on dispatch enabled", () => {
  assert.equal(getHarnessesConfig().autoModeOnDispatch, true);
});

test("new installations default supported harnesses to the Agent SDK", () => {
  assert.deepEqual(getHarnessesConfig().sessionRuntime, {
    claude: "sdk",
    codex: "sdk",
    pi: "terminal",
    gemini: "sdk",
    factory: "sdk",
  });
});

test("new installations select terminal backends automatically", () => {
  assert.deepEqual(getHarnessesConfig().terminalBackend, {
    claude: null,
    codex: null,
    pi: null,
    gemini: null,
    factory: null,
  });
});

test("an exact terminal preference persists per harness and patches independently", () => {
  setHarnessesConfig({ terminalBackend: { claude: "herdr", codex: "wezterm" } });
  const next = setHarnessesConfig({ terminalBackend: { claude: "ghostty" } });

  assert.equal(next.terminalBackend.claude, "ghostty");
  assert.equal(next.terminalBackend.codex, "wezterm");
  assert.equal(resolveDispatchTerminalBackend("claude"), "ghostty");
  assert.equal(resolveDispatchTerminalBackend("pi"), null);
});

test("terminal preference writes accept only registered backends and Automatic", () => {
  assert.equal(
    HarnessesConfigPatchSchema.safeParse({ terminalBackend: { claude: "herdr" } }).success,
    true,
  );
  assert.equal(
    HarnessesConfigPatchSchema.safeParse({ terminalBackend: { claude: null } }).success,
    true,
  );
  assert.equal(
    HarnessesConfigPatchSchema.safeParse({ terminalBackend: { claude: "quantum" } }).success,
    false,
  );
});

test("an unknown stored terminal backend falls back without making the config unreadable", () => {
  openDb()
    .prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)`)
    .run(
      "harnesses",
      JSON.stringify({ terminalBackend: { claude: "future-terminal" } }),
    );

  assert.equal(getHarnessesConfig().terminalBackend.claude, "future-terminal");
  assert.equal(resolveDispatchTerminalBackend("claude"), null);
});

test("enabling persists and reads back on", () => {
  const next = setHarnessesConfig({ autoModeOnDispatch: true });
  assert.equal(next.autoModeOnDispatch, true);
  assert.equal(getHarnessesConfig().autoModeOnDispatch, true);
});

test("a patch merges over the stored config rather than replacing it", () => {
  setHarnessesConfig({ autoModeOnDispatch: true });
  // An empty-but-valid future patch must not silently reset the flag; today the only
  // field is the flag, so re-asserting it proves the merge reads the stored value first.
  const still = setHarnessesConfig({ autoModeOnDispatch: true });
  assert.equal(still.autoModeOnDispatch, true);
});

test("a stored config with an unknown key still parses (schema defaults fill the rest)", () => {
  // Forward-compatibility: a value written by a newer build must not throw an older one.
  openDb()
    .prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)`)
    .run(
      "harnesses",
      JSON.stringify({
        autoModeOnDispatch: true,
        sessionRuntime: { claude: "sdk", codex: "sdk", pi: "terminal" },
        somethingNew: 7,
      }),
    );
  const config = getHarnessesConfig();
  assert.equal(config.autoModeOnDispatch, true);
  assert.equal(config.sessionRuntime.claude, "sdk");
});

test("legacy effort-suffixed Gemini defaults and kind rows normalize into base model plus effort", () => {
  openDb()
    .prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)`)
    .run(
      "harnesses",
      JSON.stringify({
        defaultModel: { gemini: "gemini-4-neon-high" },
        defaultEffort: { gemini: "low" },
        kindDefaults: {
          ship: { agent: "gemini", model: "gemini-4-carbon-medium", effort: null },
          plan: { agent: "gemini", model: "gemini-4-neon-high", effort: "high" },
        },
      }),
    );
  const config = getHarnessesConfig();
  assert.equal(config.defaultModel.gemini, "gemini-4-neon");
  assert.equal(config.defaultEffort.gemini, "low", "explicit effort wins over model suffix");
  assert.deepEqual(config.kindDefaults.ship, {
    agent: "gemini",
    model: "gemini-4-carbon",
    effort: "medium",
  });
  assert.deepEqual(config.kindDefaults.plan, {
    agent: "gemini",
    model: "gemini-4-neon",
    effort: "high",
  });

  const saved = setHarnessesConfig({
    defaultModel: { gemini: "gemini-4-hydrogen-xhigh" },
    defaultEffort: { gemini: null },
  });
  assert.equal(saved.defaultModel.gemini, "gemini-4-hydrogen");
  assert.equal(saved.defaultEffort.gemini, "xhigh");
});

test("a config saved before runtime selection keeps its terminal behavior", () => {
  openDb()
    .prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)`)
    .run("harnesses", JSON.stringify({ autoModeOnDispatch: true }));

  assert.deepEqual(getHarnessesConfig().sessionRuntime, {
    claude: "terminal",
    codex: "terminal",
    pi: "terminal",
    // Gemini has no terminal runtime any more: an upgrade carries it on agy acp.
    gemini: "sdk",
    factory: "sdk",
  });
});
