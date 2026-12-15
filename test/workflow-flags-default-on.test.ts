import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// The six workflow previews moved to `default-on` together: an install that never chose gets
// them, and an explicit off stays off, whatever Enable all says. Inspector review recovery was
// the one opt-in preview of the six; at default-on it is an ordinary flag, so its Settings row no
// longer says Enable all leaves it off. Read through the daemon's own reader on a fresh state home,
// which is what an upgraded install that never touched Settings > Feature flags has.

const home = tempDir("mission-workflow-flags-default-on-");
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent, featureEnabled, getFeatureFlagsConfig, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const {
  ENSEMBLE_LIVE_REVIEW_FLAG_ID, FEATURE_FLAGS, INSPECTOR_REVIEW_RECOVERY_FLAG_ID, PERSONA_REPOSITORY_ACCESS_FLAG_ID,
  WORKFLOW_DECISION_RECORDING_FLAG, WORKFLOW_SESSION_RECOVERY_FLAG_ID,
} = await import("../src/shared/feature-flag-registry.ts");
const { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag } = await import("../src/shared/feature-flags.ts");

const WORKFLOW_FLAGS = [
  ENSEMBLE_LIVE_REVIEW_FLAG_ID, WORKFLOW_DECISION_RECORDING_FLAG, WORKFLOW_SESSION_RECOVERY_FLAG_ID,
  "workflow-persona-model-fallback", PERSONA_REPOSITORY_ACCESS_FLAG_ID, INSPECTOR_REVIEW_RECOVERY_FLAG_ID,
] as const;

test("the workflow flags are default-on and none of them is opt-in", () => {
  for (const id of WORKFLOW_FLAGS) {
    const definition = FEATURE_FLAGS.find((flag) => flag.id === id);
    assert.equal(definition?.stage, "default-on", id);
    assert.equal("optIn" in definition! && definition.optIn, false, `${id} is not opt-in`);
  }
});

test("an untouched install resolves every workflow flag on, with or without Enable all", () => {
  assert.deepEqual(getFeatureFlagsConfig(), FEATURE_FLAGS_DEFAULTS, "a fresh state home stores no flag choice");
  for (const id of WORKFLOW_FLAGS) {
    assert.equal(featureEnabled(id), true, `${id} on with no stored choice`);
    assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: {} }), true, `${id} on under Enable all`);
  }
});

test("an explicit off resolves off, survives Enable all and a reload, and a later on restores it", () => {
  for (const id of WORKFLOW_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: false }).ok);
    assert.equal(featureEnabled(id), false, `${id} off once switched off`);
  }
  // Enable all without "Turn them on too" keeps every explicit off.
  assert.ok(applyFeatureFlagIntent({ kind: "master", enabled: true }).ok);
  reloadFeatureFlags();
  for (const id of WORKFLOW_FLAGS) assert.equal(featureEnabled(id), false, `${id} stays off under Enable all and after a reload`);
  for (const id of WORKFLOW_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: true }).ok);
    assert.equal(featureEnabled(id), true, `${id} on again`);
  }
});
