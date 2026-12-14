import assert from "node:assert/strict";
import { after, test } from "node:test";
import { WHATS_NEW_CARDS } from "../src/server/whats-new-registry.ts";
import { releasedCards } from "../src/server/whats-new-release.ts";
import { freshUiConfigSeed, readUiConfigSeed } from "../src/server/ui-config-seed.ts";
import { parseReleaseVersion } from "../src/shared/update.ts";
import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import type { WhatsNewCard } from "../src/shared/whats-new.ts";
import { tempDir } from "./temp-root.mjs";

process.env.MISSION_HOME = tempDir("mission-whats-new-");
const { closeDb, setAppConfig } = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, uiConfigView } = await import("../src/server/ui-config.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { UiConfigPatchSchema, UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
after(closeDb);

test("shipped cards have unique ids, valid release and flag references, and bounded reconnect copy", () => {
  assert.ok(Buffer.byteLength(JSON.stringify(WHATS_NEW_CARDS)) < 64 * 1024);
  const ids = new Set<string>();
  for (const card of WHATS_NEW_CARDS) {
    assert.match(card.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.ok(!ids.has(card.id), card.id);
    ids.add(card.id);
    assert.ok(parseReleaseVersion(card.introducedIn));
    assert.ok(card.title.trim() && card.body.trim());
    if (card.featureFlag) assert.ok(FEATURE_FLAGS.some(flag => flag.id === card.featureFlag));
    if (card.action) assert.ok(card.action.label.trim());
  }
});

test("release eligibility includes the installed version, preserves order and compares numeric components", () => {
  const cards: WhatsNewCard[] = ["1.9.0", "1.11.0", "1.10.0", "1.10.1", "invalid"].map(
    version => ({ id: version, introducedIn: version, title: "Title", body: "Details." }),
  );
  assert.deepEqual(releasedCards(cards, "v1.10.0").map(card => card.id), ["1.9.0", "1.10.0"]);
  assert.deepEqual(releasedCards(cards, "unknown"), []);
});

test("only a record containing just whatsNewSeen is a fresh UI seed", () => {
  const seed = freshUiConfigSeed(["board"]);
  assert.deepEqual(readUiConfigSeed(seed), { whatsNewSeen: ["board"] });
  assert.equal(readUiConfigSeed({}), undefined);
  assert.equal(readUiConfigSeed({ richText: false }), undefined);
  assert.equal(readUiConfigSeed({ ...seed, richText: false }), undefined);
});

test("fresh card history preserves unconfigured onboarding and stale writes cannot erase seen ids", () => {
  setAppConfig(APP_CONFIG_ENTRIES.ui, freshUiConfigSeed(["old"]));
  assert.equal(uiConfigView().configured, false);
  assert.equal(getUiConfig().guidedTour, UI_CONFIG_DEFAULTS.guidedTour);
  assert.deepEqual(getUiConfig().announcedTours, UI_CONFIG_DEFAULTS.announcedTours);
  setUiConfig({ richText: false });
  assert.equal(uiConfigView().configured, true);
  assert.deepEqual(getUiConfig().whatsNewSeen, ["old"]);
  setUiConfig({ whatsNewSeen: ["first"] });
  setUiConfig({ whatsNewSeen: ["second", "first"] });
  setUiConfig({ whatsNewSeen: [] });
  assert.equal(UiConfigPatchSchema.safeParse({ whatsNewSeen: ["future"] }).success, false);
  setUiConfig(UiConfigPatchSchema.parse({ whatsNewSeen: [], showToursOnStartup: false }));
  closeDb();
  assert.deepEqual(getUiConfig().whatsNewSeen, ["old", "first", "second"]);
  assert.equal(getUiConfig().showToursOnStartup, false);
});

test("malformed seed history keeps first-run defaults and preserves any valid seen ids", () => {
  for (const [history, expected] of [[null, []], ["broken", []], [["old", null, 42], ["old"]]] as const) {
    setAppConfig(APP_CONFIG_ENTRIES.ui, { whatsNewSeen: history } as never);
    const config = getUiConfig(false);
    assert.deepEqual(config.whatsNewSeen, expected);
    assert.equal(config.guidedTour, UI_CONFIG_DEFAULTS.guidedTour);
    assert.deepEqual(config.announcedTours, UI_CONFIG_DEFAULTS.announcedTours);
    assert.equal(uiConfigView().configured, false);
    setUiConfig({ whatsNewSeen: ["new"] });
    assert.deepEqual(getUiConfig().whatsNewSeen, [...expected, "new"]);
  }
});
