import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { ACHIEVEMENTS_PALETTE_ROW_ID, paletteRows, searchPalette, type PaletteStores } from "../src/web/lib/palette-index.ts";
import { isAchievementsPaletteTarget, isAchievementsRoute } from "../src/web/achievements/telemetry.ts";

// Achievements are kept out of telemetry, experience records included (contract 8): the
// `#/achievements` page, Settings > Achievements and the palette's Achievements row cause no
// `featureVisit` and no `featureAction`. The predicates are pinned here, and so is that the two
// callers that would otherwise record one consult them.

const FLAGS_ON = { enableAll: false, overrides: { achievements: true } };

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

test("App's route effect records no page visit on an achievements route", () => {
  const app = readFileSync(new URL("../src/web/App.tsx", import.meta.url), "utf8");
  const effect = app.slice(app.indexOf('if (route.page === "voice-card") return;'));
  const guard = effect.indexOf("if (isAchievementsRoute(route)) { endFeatureVisit(\"page\"); return; }");
  assert.ok(guard > 0, "the route effect skips achievements routes");
  assert.ok(guard < effect.indexOf('featureVisit("page"'), "the skip comes before the visit is recorded");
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

  const palette = readFileSync(new URL("../src/web/components/Palette.tsx", import.meta.url), "utf8");
  assert.match(palette, /if \(!isAchievementsPaletteTarget\(row\.target\)\) featureAction\("search", "select"\);/);
  assert.equal(palette.match(/featureAction\("search", "select"\)/g)?.length, 1, "no other unguarded select record");
});

test("with the flag off, no Settings > Achievements row is offered", () => {
  const rows = searchPalette("achievements", stores()).rows;
  assert.ok(!rows.some((hit) => hit.target.kind === "route" && hit.target.route.page === "settings"
    && hit.target.route.category === "achievements"));
  assert.ok(!rows.some((hit) => hit.id === ACHIEVEMENTS_PALETTE_ROW_ID));
});
