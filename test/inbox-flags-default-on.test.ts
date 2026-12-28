import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// The inbox previews that moved to `default-on`: an install that never chose gets the title-bar
// Inbox mark, inbox file previews, the Did not start section, Focused Inbox and Scout reports in
// Inbox, and an explicit off
// stays off, whatever Enable all says. Read through the daemon's own reader on a fresh state home,
// which is what an upgraded install that never touched Settings > Feature flags has.

const home = tempDir("mission-inbox-flags-default-on-");
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent, featureEnabled, getFeatureFlagsConfig, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { FEATURE_FLAGS, FOCUSED_INBOX_FLAG_ID, INBOX_FILE_PREVIEWS_FLAG_ID, INBOX_LAUNCH_FAILURES_FLAG_ID, INBOX_SCOUT_REPORTS_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag } = await import("../src/shared/feature-flags.ts");

const INBOX_FLAGS = [INBOX_TITLE_BAR_FLAG_ID, INBOX_FILE_PREVIEWS_FLAG_ID, INBOX_LAUNCH_FAILURES_FLAG_ID, FOCUSED_INBOX_FLAG_ID, INBOX_SCOUT_REPORTS_FLAG_ID] as const;

test("the inbox flags are default-on and none of them is opt-in", () => {
  for (const id of INBOX_FLAGS) {
    const definition = FEATURE_FLAGS.find((flag) => flag.id === id);
    assert.equal(definition?.stage, "default-on", id);
    assert.equal("optIn" in definition! && definition.optIn, false, `${id} is not opt-in`);
  }
});

test("an untouched install resolves every inbox flag on, with or without Enable all", () => {
  assert.deepEqual(getFeatureFlagsConfig(), FEATURE_FLAGS_DEFAULTS, "a fresh state home stores no flag choice");
  for (const id of INBOX_FLAGS) {
    assert.equal(featureEnabled(id), true, `${id} on with no stored choice`);
    assert.equal(resolveFeatureFlag(id, { enableAll: true, overrides: {} }), true, `${id} on under Enable all`);
  }
});

test("an explicit off resolves off, survives Enable all and a reload, and a later on restores it", () => {
  for (const id of INBOX_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: false }).ok);
    assert.equal(featureEnabled(id), false, `${id} off once switched off`);
  }
  // Enable all without "Turn them on too" keeps every explicit off.
  assert.ok(applyFeatureFlagIntent({ kind: "master", enabled: true }).ok);
  reloadFeatureFlags();
  for (const id of INBOX_FLAGS) assert.equal(featureEnabled(id), false, `${id} stays off under Enable all and after a reload`);
  for (const id of INBOX_FLAGS) {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: true }).ok);
    assert.equal(featureEnabled(id), true, `${id} on again`);
  }
});
