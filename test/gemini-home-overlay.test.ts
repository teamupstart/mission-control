import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { homedir } from "node:os";
import { GEMINI_HOME_OVERLAY_DIR, operatorGeminiHome, prepareGeminiHomeOverlay } from "../src/server/harness/gemini/home-overlay.ts";
import { geminiCliHome, geminiUserSettingsPath } from "../src/server/harness/gemini/settings-path.ts";
import { geminiTmpDir } from "../src/server/harness/gemini/transcript.ts";

// The overlay that carries standing instructions to an embedded Gemini CLI. Fixture homes only:
// the operator's home is `GEMINI_CLI_HOME` passed as `baseEnv`, never the host's `~/.gemini`.

function fixture() {
  const root = tempDir("gemini-home-overlay-");
  const operatorHome = join(root, "operator");
  const stateHome = join(root, "state");
  mkdirSync(join(operatorHome, ".gemini"), { recursive: true });
  return { root, operatorHome, operatorDir: join(operatorHome, ".gemini"), stateHome, baseEnv: { GEMINI_CLI_HOME: operatorHome } };
}

test("the overlay links every operator entry back and appends the block to the global memory", () => {
  const f = fixture();
  writeFileSync(join(f.operatorDir, "settings.json"), JSON.stringify({ model: { name: "gemini-2.5-pro" } }));
  writeFileSync(join(f.operatorDir, "oauth_creds.json"), "{}");
  writeFileSync(join(f.operatorDir, "GEMINI.md"), "Prefer tabs.\n\n");
  mkdirSync(join(f.operatorDir, "skills"));
  mkdirSync(join(f.operatorHome, ".agents", "skills"), { recursive: true });

  const overlay = prepareGeminiHomeOverlay({ stateHome: f.stateHome, standingInstructions: "Run the linter.", baseEnv: f.baseEnv });
  const home = join(f.stateHome, GEMINI_HOME_OVERLAY_DIR);
  assert.deepEqual(overlay, { home, env: { GEMINI_CLI_HOME: home } });
  const dir = join(home, ".gemini");
  // Credentials, settings, skills and the chat store are the operator's own, through links.
  for (const entry of ["settings.json", "oauth_creds.json", "skills", "tmp"]) {
    assert.ok(lstatSync(join(dir, entry)).isSymbolicLink(), entry);
    assert.equal(readlinkSync(join(dir, entry)), join(f.operatorDir, entry));
  }
  assert.ok(existsSync(join(f.operatorDir, "tmp")), "the chat store is created in the operator's home");
  assert.equal(readlinkSync(join(home, ".agents")), join(f.operatorHome, ".agents"));
  // The one file that is the overlay's own: the operator's memory, then the block.
  assert.ok(!lstatSync(join(dir, "GEMINI.md")).isSymbolicLink());
  assert.equal(readFileSync(join(dir, "GEMINI.md"), "utf8"), "Prefer tabs.\n\nRun the linter.\n");
  assert.equal(readFileSync(join(f.operatorDir, "GEMINI.md"), "utf8"), "Prefer tabs.\n\n", "the operator's file is untouched");
});

test("the global memory file is the one the operator's settings name", () => {
  const f = fixture();
  writeFileSync(join(f.operatorDir, "settings.json"), '{ // jsonc\n "context": { "fileName": ["AGENTS.md", "GEMINI.md"] } }');
  writeFileSync(join(f.operatorDir, "AGENTS.md"), "Operator agents memory.");
  writeFileSync(join(f.operatorDir, "GEMINI.md"), "Second memory file.");
  prepareGeminiHomeOverlay({ stateHome: f.stateHome, standingInstructions: "Run the linter.", baseEnv: f.baseEnv });
  const dir = join(f.stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini");
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), "Operator agents memory.\n\nRun the linter.\n");
  assert.ok(lstatSync(join(dir, "GEMINI.md")).isSymbolicLink(), "the other names stay the operator's own");
});

test("an operator with no Gemini home yet gets one holding only the chat store, and the block alone", () => {
  const root = tempDir("gemini-home-overlay-fresh-");
  const operatorHome = join(root, "never-ran");
  const stateHome = join(root, "state");
  prepareGeminiHomeOverlay({ stateHome, standingInstructions: "  Run the linter.  ", baseEnv: { GEMINI_CLI_HOME: operatorHome } });
  assert.ok(existsSync(join(operatorHome, ".gemini", "tmp")));
  assert.equal(readFileSync(join(stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini", "GEMINI.md"), "utf8"), "Run the linter.\n");
});

test("a pinned Resident's overlay declares none of the operator's servers, links no extension, and carries the backstop", () => {
  const f = fixture();
  const operatorSettings = JSON.stringify({ mcpServers: { github: { command: "gh" } }, mcp: { allowed: ["github"] }, model: { name: "gemini-2.5-pro" } });
  writeFileSync(join(f.operatorDir, "settings.json"), operatorSettings);
  mkdirSync(join(f.operatorDir, "extensions", "ext"), { recursive: true });
  writeFileSync(join(f.operatorDir, "oauth_creds.json"), "{}");

  const { home } = prepareGeminiHomeOverlay({ stateHome: f.stateHome, isolateMcp: true, compressionThreshold: 0.7, baseEnv: f.baseEnv });
  const dir = join(home, ".gemini");
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.deepEqual(settings, { model: { name: "gemini-2.5-pro", compressionThreshold: 0.7 } });
  assert.equal(lstatSync(join(dir, "settings.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(dir, "extensions")), false);
  assert.equal(readlinkSync(join(dir, "oauth_creds.json")), join(f.operatorDir, "oauth_creds.json"));
  assert.equal(readFileSync(join(f.operatorDir, "settings.json"), "utf8"), operatorSettings, "the operator's file is untouched");
  assert.throws(() => prepareGeminiHomeOverlay({ stateHome: f.stateHome, compressionThreshold: 1.2, baseEnv: f.baseEnv }), /between 0 and 1/);
});

test("a later launch from the same state home replaces a link with its generated file, never writing through it", () => {
  const f = fixture();
  const operatorSettings = JSON.stringify({ mcpServers: { github: { command: "gh" } } });
  writeFileSync(join(f.operatorDir, "settings.json"), operatorSettings);
  writeFileSync(join(f.operatorDir, "GEMINI.md"), "Operator memory.\n");
  mkdirSync(join(f.operatorDir, "extensions"));
  // A plain launch links everything.
  const { home } = prepareGeminiHomeOverlay({ stateHome: f.stateHome, baseEnv: f.baseEnv });
  const dir = join(home, ".gemini");
  assert.ok(lstatSync(join(dir, "settings.json")).isSymbolicLink());
  // A Resident (or a terminal launch) from the same state home generates its own copies.
  prepareGeminiHomeOverlay({ stateHome: f.stateHome, standingInstructions: "Block.", isolateMcp: true, baseEnv: f.baseEnv });
  assert.ok(!lstatSync(join(dir, "settings.json")).isSymbolicLink());
  assert.ok(!lstatSync(join(dir, "GEMINI.md")).isSymbolicLink());
  assert.equal(existsSync(join(dir, "extensions")), false);
  assert.equal(readFileSync(join(f.operatorDir, "settings.json"), "utf8"), operatorSettings);
  assert.equal(readFileSync(join(f.operatorDir, "GEMINI.md"), "utf8"), "Operator memory.\n");
  // And a plain launch after that links the operator's own files again.
  prepareGeminiHomeOverlay({ stateHome: f.stateHome, baseEnv: f.baseEnv });
  for (const entry of ["settings.json", "GEMINI.md", "extensions"]) {
    assert.equal(readlinkSync(join(dir, entry)), join(f.operatorDir, entry), entry);
  }
});

test("one Gemini home rule: the overlay, the chat store and the settings readers agree on every spelling", () => {
  // Pure path arithmetic: nothing here is read, so no host `~/.gemini` is touched.
  const root = tempDir("gemini-home-rule-");
  const cases: Array<{ env: NodeJS.ProcessEnv; home: string }> = [
    { env: { GEMINI_CLI_HOME: join(root, "plain") }, home: join(root, "plain") },
    { env: { GEMINI_CLI_HOME: `  ${join(root, "padded")}\n` }, home: join(root, "padded") },
    { env: { GEMINI_CLI_HOME: "~/gemini-alt" }, home: join(homedir(), "gemini-alt") },
    { env: { GEMINI_CLI_HOME: "~" }, home: homedir() },
    { env: { GEMINI_CLI_HOME: "   ", HOME: join(root, "home") }, home: join(root, "home") },
    { env: { HOME: join(root, "home") }, home: join(root, "home") },
  ];
  for (const { env, home } of cases) {
    const label = JSON.stringify(env);
    assert.equal(geminiCliHome(env), home, label);
    assert.equal(operatorGeminiHome(env), home, label);
    assert.equal(geminiUserSettingsPath(env), join(home, ".gemini", "settings.json"), label);
    assert.equal(geminiTmpDir(env), join(home, ".gemini", "tmp"), label);
  }
});

test("an operator settings file that exists but cannot be read refuses the overlay instead of dropping it", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const f = fixture();
  const settings = join(f.operatorDir, "settings.json");
  writeFileSync(settings, JSON.stringify({ model: { name: "gemini-2.5-pro" } }));
  chmodSync(settings, 0o000);
  try {
    assert.throws(
      () => prepareGeminiHomeOverlay({ stateHome: f.stateHome, standingInstructions: "Block.", isolateMcp: true, baseEnv: f.baseEnv }),
      /settings at .* could not be read/,
    );
  } finally {
    chmodSync(settings, 0o600);
  }
});

test("both skill directories are linked before they exist, so skills enabled later are found", () => {
  const f = fixture();
  const overlay = prepareGeminiHomeOverlay({ stateHome: f.stateHome, standingInstructions: "Block.", baseEnv: f.baseEnv });
  const skills = join(overlay.home, ".gemini", "skills");
  const agents = join(overlay.home, ".agents");
  assert.equal(readlinkSync(skills), join(f.operatorDir, "skills"));
  assert.equal(readlinkSync(agents), join(f.operatorHome, ".agents"));
  assert.equal(existsSync(skills), false, "a dangling link until the operator has skills");
  mkdirSync(join(f.operatorDir, "skills", "later"), { recursive: true });
  mkdirSync(join(f.operatorHome, ".agents", "skills", "shared"), { recursive: true });
  assert.ok(existsSync(join(skills, "later")), "a skill created afterwards resolves through the link");
  assert.ok(existsSync(join(agents, "skills", "shared")));
});
