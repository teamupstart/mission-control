import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVE_SETUP_DEPENDENCY_IDS,
  ENVIRONMENT_ROW_METADATA,
  RETIRED_SETUP_DEPENDENCY_IDS,
  SETUP_DEPENDENCY_DISPLAY_ORDER,
  SETUP_DEPENDENCY_IDS,
  SETUP_DEPENDENCY_INFO,
  SETUP_FLAG_INPUTS,
  GH_AUTH_SIGN_IN_REMEDY,
  setupFlagsKey,
  setupReadingFlags,
  setupRemedyFor,
  TERMINAL_PAIR_INFO,
} from "../src/shared/setup-catalog.ts";

test("the setup catalog is exhaustive, append-only, and carries usable remedies", () => {
  assert.deepEqual(Object.keys(SETUP_DEPENDENCY_INFO), [...ACTIVE_SETUP_DEPENDENCY_IDS]);
  assert.deepEqual(SETUP_DEPENDENCY_IDS.slice(-18), ["coderabbit-cli", "claude-mcp-trust", "codex-mcp-trust", "acli-cli", "acli-auth", "coderabbit-auth", "voice-previews", "voice-model", "voice-microphone", "macos-terminal", "factory-droid-cli", "factory-droid-key", "gemini-cli", "gemini-mcp-trust", "agy-cli", "agy-auth", "agy-mcp-trust", "herdr-app"], "new persisted ids append after existing entries");
  // The speech model and the microphone are optional Voice rows, with remedies the dashboard
  // runs itself rather than a command.
  for (const id of ["voice-model", "voice-microphone"] as const) {
    assert.equal(SETUP_DEPENDENCY_INFO[id].family, "voice", id);
    assert.equal(SETUP_DEPENDENCY_INFO[id].requirement, "optional", id);
  }
  assert.equal(SETUP_DEPENDENCY_INFO["voice-model"].remedy.kind, "voice-model-download");
  assert.equal(SETUP_DEPENDENCY_INFO["voice-microphone"].remedy.kind, "microphone-access");
  // The previews row stays in the append-only tuple only as a retired id.
  // A retired id keeps its place in the append-only tuple and nothing else: no entry, no row.
  assert.ok((RETIRED_SETUP_DEPENDENCY_IDS as readonly string[]).includes("voice-previews"));
  assert.equal((ACTIVE_SETUP_DEPENDENCY_IDS as readonly string[]).includes("voice-previews"), false);
  assert.equal(Object.hasOwn(SETUP_DEPENDENCY_INFO, "voice-previews"), false);
  assert.deepEqual(Object.keys(SETUP_DEPENDENCY_INFO).sort(), [...ACTIVE_SETUP_DEPENDENCY_IDS].sort());
  assert.equal(SETUP_DEPENDENCY_INFO["gh-cli"].requirement, "required");
  assert.equal(SETUP_DEPENDENCY_INFO["gh-auth"].requirement, "required");
  assert.deepEqual(SETUP_DEPENDENCY_INFO.iterm.remedy, {
    kind: "command",
    purpose: "install",
    argv: ["brew", "install", "--cask", "iterm2"],
    note: "Install iTerm2 with Homebrew.",
  });
  // Homebrew, like the other terminal and CLI installs, rather than a documentation link.
  assert.deepEqual(SETUP_DEPENDENCY_INFO.herdr.remedy, {
    kind: "command",
    purpose: "install",
    argv: ["brew", "install", "herdr"],
    note: "Install Herdr with Homebrew.",
  });
  const codeRabbit = SETUP_DEPENDENCY_INFO["coderabbit-cli"].remedy;
  assert.equal(codeRabbit.kind, "command");
  assert.deepEqual(codeRabbit.kind === "command" && [codeRabbit.purpose, codeRabbit.argv], ["install", ["brew", "install", "--cask", "coderabbit"]]);
  // Sign-in follows the install as its own row, the way acli's does.
  const signIn = SETUP_DEPENDENCY_INFO["coderabbit-auth"];
  assert.equal(signIn.family, SETUP_DEPENDENCY_INFO["coderabbit-cli"].family);
  assert.equal(signIn.remedy.kind, "command");
  assert.deepEqual(signIn.remedy.kind === "command" && [signIn.remedy.purpose, signIn.remedy.argv], ["sign-in", ["coderabbit", "auth", "login"]]);
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const remedy = SETUP_DEPENDENCY_INFO[id].remedy;
    if (remedy.kind === "command") {
      assert.ok(remedy.argv.length > 0, id);
      assert.ok(remedy.argv.every((part) => part.trim() === part && part.length > 0), id);
    }
  }
});

test("a follow-up step renders directly beneath the row it follows, in its family", () => {
  assert.deepEqual([...SETUP_DEPENDENCY_DISPLAY_ORDER].sort(), [...ACTIVE_SETUP_DEPENDENCY_IDS].sort());
  const at = SETUP_DEPENDENCY_DISPLAY_ORDER.indexOf("coderabbit-cli");
  assert.equal(SETUP_DEPENDENCY_DISPLAY_ORDER[at + 1], "coderabbit-auth");
  const codexTrustAt = SETUP_DEPENDENCY_DISPLAY_ORDER.indexOf("codex-mcp-trust");
  assert.equal(SETUP_DEPENDENCY_DISPLAY_ORDER[codexTrustAt + 1], "agy-mcp-trust");
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const after = SETUP_DEPENDENCY_INFO[id].after;
    if (after) assert.equal(SETUP_DEPENDENCY_INFO[after].family, SETUP_DEPENDENCY_INFO[id].family, id);
  }
});

test("each source owns the requirement projected onto a row", () => {
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    assert.ok(["required", "recommended", "optional"].includes(SETUP_DEPENDENCY_INFO[id].requirement));
  }
  assert.equal(ENVIRONMENT_ROW_METADATA["upstartclaw-core-setup"].requirement, "optional");
  assert.equal(TERMINAL_PAIR_INFO.requirement, "required");
});

test("the gh-auth remedy is the guide link until repository-clone is on, then a one-click sign-in", () => {
  const off = setupRemedyFor("gh-auth", () => false);
  assert.equal(off, SETUP_DEPENDENCY_INFO["gh-auth"].remedy);
  assert.equal(off.kind, "link");
  const on = setupRemedyFor("gh-auth", (flag) => flag === "repository-clone");
  assert.equal(on, GH_AUTH_SIGN_IN_REMEDY);
  assert.deepEqual(on.kind === "command" && [on.purpose, on.argv], ["sign-in", ["gh", "auth", "login", "--web", "--hostname", "github.com"]]);
  // Only gh-auth follows the flag.
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    if (id !== "gh-auth") assert.equal(setupRemedyFor(id, () => true), SETUP_DEPENDENCY_INFO[id].remedy, id);
  }
});

test("a Setup reading is stamped with repository-clone, so a flag switch makes the dashboard re-read", () => {
  assert.ok(SETUP_FLAG_INPUTS.includes("repository-clone"));
  assert.equal(setupReadingFlags(() => false), undefined);
  const on = setupReadingFlags((flag) => flag === "repository-clone");
  assert.equal(on, setupFlagsKey((flag) => flag === "repository-clone"));
  assert.notEqual(on, setupFlagsKey(() => false));
});
