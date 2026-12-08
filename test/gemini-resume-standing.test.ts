import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// A resumed Gemini terminal conversation gets back the standing instructions it launched with:
// the stored snapshot, not an empty block and not the rules as they read now.
const home = tempDir("gemini-resume-standing-");
process.env.MISSION_HOME = home;
const { insertStandingInstructions } = await import("../src/server/db.ts");
const { standingInstructionsForResume } = await import("../src/server/instructions/resume.ts");
const { geminiResumeTools } = await import("../src/server/harness/resume-tools.ts");

const MCP = { serverName: "mission-control", command: "/n", args: ["/s.mjs"], env: {} };

test("only an out-of-band snapshot is replayed on resume", () => {
  const at = Date.now();
  insertStandingInstructions({ noteKey: "g-home", text: "Never force-push.", mechanism: "gemini-home-memory", sources: [], createdAt: at });
  insertStandingInstructions({ noteKey: "g-prose", text: "In the transcript already.", mechanism: "prompt-prefix", sources: [], createdAt: at });
  assert.equal(standingInstructionsForResume("g-home"), "Never force-push.");
  assert.equal(standingInstructionsForResume("g-prose"), "");
  assert.equal(standingInstructionsForResume("g-missing"), "");
});

test("the Gemini resume overlay carries the launch's snapshot into its memory file", async () => {
  const root = tempDir("gemini-resume-overlay-");
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const rendered = await geminiResumeTools({ descriptor: MCP, stateHome: join(root, "lease"), cwd,
    requiredTools: [], standingInstructions: "Never force-push." });
  const overlay = rendered.env?.GEMINI_CLI_HOME;
  assert.ok(overlay, "the resume launches under a private Gemini home");
  assert.match(readFileSync(join(overlay, ".gemini", "GEMINI.md"), "utf8"), /Never force-push\./);
});
