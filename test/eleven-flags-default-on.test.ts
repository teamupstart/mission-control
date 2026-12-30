import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// Eleven preview flags promoted to `default-on` together: an install that never chose gets every
// one of them without Enable all, and an explicit off stays off, including after an upgrade
// (reopening SQLite with the stored choice) and under Enable all / Alpha updates.

const home = tempDir("mission-eleven-flags-default-on-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb } = await import("../src/server/db.ts");
const {
  applyFeatureFlagIntent,
  featureEnabled,
  getFeatureFlagsConfig,
  reloadFeatureFlags,
} = await import("../src/server/feature-flags/index.ts");
const {
  BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID,
  CODE_BLOCK_COPY_FLAG_ID,
  FEATURE_FLAGS,
  GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
  INBOX_SETTINGS_HUB_FLAG_ID,
  REPLY_BRIEFS_FLAG_ID,
  REPORT_BRIEFS_FLAG_ID,
  RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
  TASK_SOURCE_SYNC_REVIEW_FLAG_ID,
  WORK_STREAMS_FLAG_ID,
  WORKFLOW_MCP_AUTHORING_FLAG_ID,
  WORKTREES_SPLIT_VIEW_FLAG_ID,
} = await import("../src/shared/feature-flag-registry.ts");
const { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag } = await import("../src/shared/feature-flags.ts");

const PROMOTED_FLAGS = [
  CODE_BLOCK_COPY_FLAG_ID,
  WORKTREES_SPLIT_VIEW_FLAG_ID,
  INBOX_SETTINGS_HUB_FLAG_ID,
  REPORT_BRIEFS_FLAG_ID,
  REPLY_BRIEFS_FLAG_ID,
  WORK_STREAMS_FLAG_ID,
  TASK_SOURCE_SYNC_REVIEW_FLAG_ID,
  GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
  BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID,
  RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
  WORKFLOW_MCP_AUTHORING_FLAG_ID,
] as const;

test("all eleven flags are default-on and none is opt-in", () => {
  assert.equal(PROMOTED_FLAGS.length, 11);
  for (const id of PROMOTED_FLAGS) {
    const definition = FEATURE_FLAGS.find((flag) => flag.id === id);
    assert.ok(definition, `${id} exists in FEATURE_FLAGS`);
    assert.equal(definition.stage, "default-on", id);
    assert.equal("optIn" in definition && definition.optIn, false, `${id} is not opt-in`);
  }
});

test("an untouched install gets all eleven flags on without Enable all", () => {
  assert.deepEqual(getFeatureFlagsConfig(), FEATURE_FLAGS_DEFAULTS, "a fresh state home stores no flag choice");
  for (const id of PROMOTED_FLAGS) {
    assert.equal(featureEnabled(id), true, `${id} resolves on without Enable all`);
    assert.equal(resolveFeatureFlag(id, { enableAll: false, overrides: {} }), true, `${id} default-on without Enable all`);
    assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: {} }), true, `${id} default-on with Enable all`);
  }
});

test("an explicit off stays off across Enable all, upgrade reopen, and reload, and a later on restores it", () => {
  for (const id of PROMOTED_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: false }).ok);
    assert.equal(featureEnabled(id), false, `${id} off once switched off`);
  }
  // Simulate reopening the database after an upgrade with Enable all off.
  closeDb();
  reloadFeatureFlags();
  for (const id of PROMOTED_FLAGS) {
    assert.equal(featureEnabled(id), false, `${id} stays off after upgrade reopen`);
  }
  // Enable all without "Turn them on too" (Alpha updates path) keeps every explicit off.
  assert.ok(applyFeatureFlagIntent({ kind: "master", enabled: true }).ok);
  closeDb();
  reloadFeatureFlags();
  for (const id of PROMOTED_FLAGS) {
    assert.equal(featureEnabled(id), false, `${id} stays off under Enable all and after reload`);
  }
  // Turning each flag back on restores it cleanly.
  for (const id of PROMOTED_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: true }).ok);
    assert.equal(featureEnabled(id), true, `${id} on again`);
  }
});
