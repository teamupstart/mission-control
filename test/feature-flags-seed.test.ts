// MISSION_FEATURE_FLAGS_SEED: the feature-flag choices a fresh state database starts with.
import assert from "node:assert/strict";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-feature-flags-seed-");
process.env.HARNESS_HOME = home;
process.env.MISSION_FEATURE_FLAGS_SEED = JSON.stringify({ overrides: { copilot: false, achievements: false } });

const { freshFeatureFlagsSeed } = await import("../src/server/feature-flags/seed.ts");
const { closeDb, getAppConfig, openDb } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { resolveFeatureFlag } = await import("../src/shared/feature-flags.ts");

test("the seed is read only when it is a valid feature-flag config", () => {
  // With no argument it reads `MISSION_FEATURE_FLAGS_SEED`, set above.
  assert.deepEqual(freshFeatureFlagsSeed(), { enableAll: false, overrides: { copilot: false, achievements: false } });
  assert.equal(freshFeatureFlagsSeed(""), null);
  assert.equal(freshFeatureFlagsSeed("  "), null);
  assert.equal(freshFeatureFlagsSeed("{"), null, "not JSON");
  assert.equal(freshFeatureFlagsSeed("[]"), null, "not an object");
  assert.equal(freshFeatureFlagsSeed("7"), null, "not an object");
  assert.equal(freshFeatureFlagsSeed(JSON.stringify({ overrides: { copilot: "off" } })), null, "a choice that is not a boolean");
  assert.deepEqual(freshFeatureFlagsSeed(JSON.stringify({ overrides: { copilot: false } })), { enableAll: false, overrides: { copilot: false } });
  // Only offs: a seed can never switch a flag on, and never Enable all.
  assert.equal(freshFeatureFlagsSeed(JSON.stringify({ enableAll: true, overrides: {} })), null, "Enable all");
  assert.equal(freshFeatureFlagsSeed(JSON.stringify({ overrides: { "trusted-folders": true } })), null, "a flag switched on");
  assert.equal(freshFeatureFlagsSeed(JSON.stringify({ overrides: { copilot: false, "voice-form-fill": true } })), null, "an on beside an off");
});

test("a fresh database stores the seed, and an existing one never takes a later seed", () => {
  openDb();
  const seeded = getAppConfig(APP_CONFIG_ENTRIES.featureFlags);
  assert.deepEqual(seeded, { enableAll: false, overrides: { copilot: false, achievements: false } });
  // Stored as explicit choices: the default-on flags resolve off, as an operator's off would.
  assert.equal(resolveFeatureFlag("copilot", seeded!), false);
  assert.equal(resolveFeatureFlag("achievements", seeded!), false);
  assert.equal(resolveFeatureFlag("setup-tours", seeded!), true, "a flag the seed does not name keeps its stage");

  closeDb();
  process.env.MISSION_FEATURE_FLAGS_SEED = JSON.stringify({ overrides: { "setup-tours": false } });
  openDb();
  assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.featureFlags), seeded, "the existing database keeps its choices");
  closeDb();
});
