import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ForemanSettingsPanel } from "../src/web/components/ForemanSettingsPanel.tsx";
import {
  FOREMAN_FLAGGED_ANCHORS,
  FOREMAN_SETTINGS_TABS,
  foremanAnchorVisible,
  foremanTabForAnchor,
  foremanVisibleAnchors,
} from "../src/web/lib/foreman-settings-tabs.ts";
import { ALL_SETTINGS_CONTROLS as SETTINGS_CONTROLS } from "../src/web/lib/settings-search.ts";
import type { ForemanState } from "../src/web/useForeman.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { WORKFLOW_AUTO_SUBMIT_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const OUTSIDE_TABS = new Set([
  "foreman/live-repos",
  "foreman/health",
  "foreman/episodes",
  "foreman/intent-changes",
]);

function renderPanel(): string {
  const state: ForemanState = {
    config: null,
    status: null,
    backlogPlan: null,
    episodes: [],
    update: async () => true,
    refresh: async () => {},
    error: null,
  };
  // A preview-gated row is grouped too, so the panel renders with those previews on: the
  // auto-submit setting draws only under its flag, and search hides it with the flag off.
  const flags = { enableAll: false, overrides: { [WORKFLOW_AUTO_SUBMIT_FLAG_ID]: true } };
  return renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flags },
      createElement(ForemanSettingsPanel, { state, onNavigate: () => {} })),
  );
}

function renderedAnchors(): Set<string> {
  const html = renderPanel();
  return new Set([...html.matchAll(/data-anchor="([^"]+)"/g)].map((match) => match[1]!));
}

test("every grouped Foreman anchor has exactly one owner", () => {
  const seen = new Set<string>();
  for (const group of FOREMAN_SETTINGS_TABS) {
    for (const anchor of group.anchors) {
      assert.ok(!seen.has(anchor), `${anchor} appears in more than one Foreman tab`);
      seen.add(anchor);
      assert.equal(foremanTabForAnchor(anchor), group.id);
    }
  }
});

test("the group table and the panel's rendered anchors cannot drift", () => {
  const rendered = renderedAnchors();
  for (const group of FOREMAN_SETTINGS_TABS) {
    for (const anchor of group.anchors) {
      assert.ok(rendered.has(anchor), `${anchor} is grouped but no longer rendered`);
    }
  }
  for (const anchor of rendered) {
    assert.ok(
      foremanTabForAnchor(anchor) !== null || OUTSIDE_TABS.has(anchor),
      `${anchor} renders without a tab owner or deliberate outside placement`,
    );
  }
});

test("every searchable Foreman control resolves to a tab or a deliberate outsider", () => {
  for (const control of SETTINGS_CONTROLS.filter((candidate) => candidate.category === "foreman")) {
    assert.ok(
      foremanTabForAnchor(control.anchor) !== null || OUTSIDE_TABS.has(control.anchor),
      `${control.id} points at ${control.anchor}, which cannot select a Foreman tab`,
    );
  }
});

test("the read-only and ledger anchors stay outside the configuration tabs", () => {
  for (const anchor of OUTSIDE_TABS) assert.equal(foremanTabForAnchor(anchor), null);
});

test("each tab states how many settings it holds, derived from the group table", () => {
  const html = renderPanel();
  for (const group of FOREMAN_SETTINGS_TABS) {
    // The visible badge, out of the accessible name so the tab still announces as its
    // group; the tooltip description below is what carries the count to a screen reader.
    assert.match(
      html,
      new RegExp(
        `${group.label}<span class="sc-tab-count" aria-hidden="true">${group.anchors.length}</span>`,
      ),
    );
    const spelled = group.anchors.length === 1 ? "1 setting" : `${group.anchors.length} settings`;
    assert.ok(
      html.includes(`Show Foreman ${group.label} settings - ${spelled}`),
      `the ${group.id} tab's description does not announce its count`,
    );
  }
});

test("a tab counts a preview-gated row only while its flag draws it", () => {
  const safety = FOREMAN_SETTINGS_TABS.find((group) => group.id === "safety")!;
  const gated = Object.keys(FOREMAN_FLAGGED_ANCHORS);
  assert.ok(gated.includes("foreman/auto-submit-unstarted-workflows"));
  assert.equal(foremanVisibleAnchors(safety, () => true).length, safety.anchors.length);
  assert.deepEqual(
    foremanVisibleAnchors(safety, () => false),
    safety.anchors.filter((anchor) => !gated.includes(anchor)),
  );
  const off = renderToStaticMarkup(createElement(ForemanSettingsPanel, {
    state: { config: null, status: null, backlogPlan: null, episodes: [], update: async () => true, refresh: async () => {}, error: null },
    onNavigate: () => {},
  }));
  assert.ok(!off.includes('data-anchor="foreman/auto-submit-unstarted-workflows"'), "the row drew with its preview off");
  assert.match(off, new RegExp(`Safety<span class="sc-tab-count" aria-hidden="true">${safety.anchors.length - 1}</span>`));
});

test("every preview-gated anchor draws its row and counts in its tab under the same flag answer", () => {
  const state: ForemanState = { config: null, status: null, backlogPlan: null, episodes: [], update: async () => true, refresh: async () => {}, error: null };
  for (const [anchor, flag] of Object.entries(FOREMAN_FLAGGED_ANCHORS)) {
    const group = FOREMAN_SETTINGS_TABS.find((tab) => (tab.anchors as readonly string[]).includes(anchor));
    assert.ok(group && flag, `${anchor} is gated but grouped in no tab`);
    for (const on of [true, false]) {
      const html = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider,
        { value: { enableAll: false, overrides: { [flag]: on } } },
        createElement(ForemanSettingsPanel, { state, onNavigate: () => {} })));
      assert.equal(html.includes(`data-anchor="${anchor}"`), on, `${anchor} row with ${flag} ${on ? "on" : "off"}`);
      assert.equal(foremanAnchorVisible(anchor, (id) => id === flag && on), on);
      const shown = foremanVisibleAnchors(group, (id) => id === flag && on).length;
      assert.match(html, new RegExp(`${group.label}<span class="sc-tab-count" aria-hidden="true">${shown}</span>`));
    }
  }
});
