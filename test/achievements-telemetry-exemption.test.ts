import assert from "node:assert/strict";
import test from "node:test";

import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { ACHIEVEMENTS_PALETTE_ROW_ID, paletteRows, searchPalette, type PaletteStores } from "../src/web/lib/palette-index.ts";
import { isAchievementsPaletteTarget, isAchievementsRoute } from "../src/web/achievements/telemetry.ts";

// Achievements are kept out of telemetry, experience records included (contract 8): the
// `#/achievements` page, Settings > Achievements and the palette's Achievements row cause no
// `featureVisit` and no `featureAction`. The predicates are pinned here; that App and the palette
// honour them is observed in `e2e/specs/achievements-page.spec.ts`, which watches what the
// dashboard posts to `/api/telemetry/ingress`.

const FLAGS_ON = { enableAll: false, overrides: { achievements: true } };
const FLAGS_OFF = { enableAll: false, overrides: { achievements: false } };

function stores(over: Partial<PaletteStores> = {}): PaletteStores {
  return {
    workflows: [],
    runs: [],
    ensembles: [],
    personas: [],
    sessionActions: [],
    schedules: [],
    sessionNames: new Map(),
    residents: [],
    settingsBindings: new Map(),
    featureFlags: FEATURE_FLAGS_DEFAULTS,
    ...over,
  };
}

test("the achievements page and its Settings category are the exempt routes", () => {
  assert.equal(isAchievementsRoute({ page: "achievements" }), true);
  assert.equal(isAchievementsRoute({ page: "achievements", item: "first-chat" }), true);
  assert.equal(isAchievementsRoute({ page: "settings", category: "achievements" }), true);
  for (const route of [
    { page: "fleet" }, { page: "settings", category: "display" }, { page: "shipped" }, { page: "runs" },
  ] as const) {
    assert.equal(isAchievementsRoute(route), false, JSON.stringify(route));
  }
});

test("the palette's Achievements row appears only while achievements are shown, and records nothing", () => {
  assert.ok(!paletteRows(stores()).some((row) => row.id === ACHIEVEMENTS_PALETTE_ROW_ID), "absent by default");
  assert.ok(!paletteRows(stores({ achievements: false })).some((row) => row.id === ACHIEVEMENTS_PALETTE_ROW_ID));
  const row = paletteRows(stores({ achievements: true })).find((candidate) => candidate.id === ACHIEVEMENTS_PALETTE_ROW_ID);
  assert.ok(row, "listed while shown");
  assert.equal(row.title, "Achievements");
  assert.equal(row.glyph, "✦");
  assert.deepEqual(row.target, { kind: "route", route: { page: "achievements" } });
  assert.equal(isAchievementsPaletteTarget(row.target), true);
  // Found by the word an operator would type.
  assert.ok(searchPalette("achiev", stores({ achievements: true })).rows.some((hit) => hit.id === ACHIEVEMENTS_PALETTE_ROW_ID));

  // The Settings > Achievements category and its controls lead to an exempt route too.
  const settingsRows = searchPalette("achievements", stores({ achievements: true, featureFlags: FLAGS_ON })).rows
    .filter((hit) => hit.target.kind === "route" && hit.target.route.page === "settings");
  assert.ok(settingsRows.length > 0, "the category and its controls are searchable while the flag is on");
  for (const hit of settingsRows) {
    if (hit.target.kind === "route" && hit.target.route.page === "settings" && hit.target.route.category === "achievements") {
      assert.equal(isAchievementsPaletteTarget(hit.target), true, hit.id);
    }
  }
  // Every other row still records its selection.
  assert.equal(isAchievementsPaletteTarget({ kind: "route", route: { page: "shipped" } }), false);
  assert.equal(isAchievementsPaletteTarget({ kind: "dispatch" }), false);
});

test("with the flag switched off, no Settings > Achievements row is offered", () => {
  const rows = searchPalette("achievements", stores({ featureFlags: FLAGS_OFF })).rows;
  assert.ok(!rows.some((hit) => hit.target.kind === "route" && hit.target.route.page === "settings"
    && hit.target.route.category === "achievements"));
  assert.ok(!rows.some((hit) => hit.id === ACHIEVEMENTS_PALETTE_ROW_ID));
});
