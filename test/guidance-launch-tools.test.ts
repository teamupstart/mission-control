import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { mkTask } from "./helpers/session-fixture.ts";

// A setup task pre-approves the two guidance setup tools, and no other task's launch changes.

const home = tempDir("mission-guidance-launch-tools-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { guidanceSetupLaunchTools, withGuidanceSetupTools } = await import("../src/server/shaping/guidance/launch-tools.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { GUIDANCE_MATCHING_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

after(() => rmSync(home, { recursive: true, force: true }));

const setupTask = mkTask({ id: "t-setup", repoRoot: "/work/repo" });
db.openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(setupTask.id, "/work/repo", 1);

test("a setup task pre-approves the read tool even with the feature off, and the save tool only with it on", () => {
  assert.deepEqual(guidanceSetupLaunchTools("t-setup"), ["guidance_setup_read"]);
  applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: GUIDANCE_MATCHING_FLAG_ID, enabled: true });
  assert.deepEqual(guidanceSetupLaunchTools("t-setup"), ["guidance_setup_read", "guidance_setup_save"]);
});

test("any other task keeps its requirement, the very same object", () => {
  const requirement = { tools: ["request_input" as const] };
  assert.equal(withGuidanceSetupTools(requirement, "t-other"), requirement);
  assert.equal(withGuidanceSetupTools(null, "t-other"), null);
  assert.deepEqual(withGuidanceSetupTools(requirement, "t-setup")?.tools, ["request_input", "guidance_setup_read", "guidance_setup_save"]);
});
