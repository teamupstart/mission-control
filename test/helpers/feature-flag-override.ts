import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { APP_CONFIG_ENTRIES } from "../../src/shared/app-config-entries.ts";
import type { FeatureFlagId } from "../../src/shared/feature-flags.ts";
import { deleteAppConfig, getAppConfig, setAppConfig } from "../../src/server/db.ts";
import { applyFeatureFlagIntent, reloadFeatureFlags } from "../../src/server/feature-flags/index.ts";

export function overrideFeatureFlag(t: TestContext, id: FeatureFlagId, enabled: boolean): (enabled: boolean) => void {
  const entry = APP_CONFIG_ENTRIES.featureFlags;
  const previous = getAppConfig(entry);
  t.after(() => {
    if (previous === undefined) deleteAppConfig(entry);
    else setAppConfig(entry, previous);
    reloadFeatureFlags();
  });
  const set = (value: boolean) => {
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id, enabled: value }).ok, true);
  };
  set(enabled);
  return set;
}
