import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_TYPES, SESSION_RUNTIMES } from "../src/shared/types.ts";
import { imageInputFor } from "../src/shared/harness-capabilities.ts";

// One capability says how a pasted image reaches each harness, per runtime (issue #2628).
// Copilot runs on Claude Code's SDK without the Read tool, so only "blocks" can show it a screenshot.

test("every harness declares how images reach it, for each runtime", () => {
  for (const agent of AGENT_TYPES) {
    for (const runtime of SESSION_RUNTIMES) {
      assert.ok(["blocks", "path", "none"].includes(imageInputFor(agent, runtime)), `${agent}/${runtime}`);
    }
  }
});

test("Claude's SDK sends image blocks and its terminal takes a path", () => {
  assert.equal(imageInputFor("claude", "sdk"), "blocks");
  assert.equal(imageInputFor("claude", "terminal"), "path");
});

test("Codex keeps the path and Pi maps images in its SDK", () => {
  assert.equal(imageInputFor("codex", "sdk"), "path");
  assert.equal(imageInputFor("pi", "sdk"), "blocks");
});

test("a composer refuses images only for a harness that takes none", async () => {
  const { imageRefusalFor } = await import("../src/web/components/ImageDrop.tsx");
  assert.equal(imageRefusalFor("blocks"), null);
  assert.equal(imageRefusalFor("path"), null);
  assert.match(imageRefusalFor("none") ?? "", /cannot receive images/);
});
