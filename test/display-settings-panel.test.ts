import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DISPLAY_SETTINGS_HUB_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { UI_CONFIG_DEFAULTS } from "../src/shared/protocol.ts";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import {
  DISPLAY_SETTINGS_SECTIONS,
  DisplaySettingsPanel,
  displaySectionForAnchor,
  summarizeDisplaySections,
  type DisplaySectionId,
} from "../src/web/components/DisplaySettingsPanel.tsx";
import { ResidentDrawerInertNote } from "../src/web/components/ResidentPlacementPanel.tsx";
import { TOPBAR_ITEMS } from "../src/web/lib/topbar-items.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

function renderPanel(jumpAnchor: string | null = null): string {
  return renderToStaticMarkup(
    createElement(DisplaySettingsPanel, {
      layout: "board",
      onLayoutChange: () => {},
      jumpAnchor,
      jumpRequestId: jumpAnchor ? 1 : null,
    }),
  );
}

test("every display settings control anchor maps to exactly one Display sub-panel", () => {
  const seen = new Set<string>();
  for (const section of DISPLAY_SETTINGS_SECTIONS) {
    for (const anchor of section.anchors) {
      assert.ok(!seen.has(anchor), `anchor "${anchor}" appears in multiple Display sections`);
      seen.add(anchor);
      assert.equal(displaySectionForAnchor(anchor), section.id);
    }
  }
  const displayControls = ALL_SETTINGS_CONTROLS.filter((c) => c.category === "display");
  assert.ok(displayControls.length > 0);
  for (const control of displayControls) {
    assert.ok(
      displaySectionForAnchor(control.anchor) !== null,
      `control "${control.id}" anchor "${control.anchor}" is not mapped to any Display sub-panel`,
    );
  }
  assert.equal(displaySectionForAnchor("keyboard/shortcuts"), null);
  assert.equal(displaySectionForAnchor("display/nonexistent"), null);
});

test("DisplaySettingsPanel opens on the six-card overview hub with live saved summaries and accessible descriptions", () => {
  const html = renderPanel();
  assert.match(html, /class="display-hub"/);
  assert.doesNotMatch(html, /class="display-drill"/);
  for (const section of DISPLAY_SETTINGS_SECTIONS) {
    const escaped = section.label.replaceAll("&", "&amp;");
    const buttonMatch = html.match(
      new RegExp(`<button[^>]*aria-label="${escaped}"[^>]*aria-describedby="([^"]+)"[^>]*>`),
    );
    assert.ok(buttonMatch, `hub button missing accessible label or aria-describedby for "${section.label}"`);
    const describedIds = buttonMatch[1]!.split(/\s+/);
    assert.ok(
      describedIds.includes(`display-hub-desc-${section.id}`),
      `${section.id} aria-describedby must reference its description`,
    );
    assert.ok(
      describedIds.some((id) => id.startsWith(`display-hub-pill-${section.id}-`)),
      `${section.id} aria-describedby must reference its saved-value summary pills`,
    );
    for (const id of describedIds) {
      assert.ok(
        html.includes(`id="${id}"`),
        `${section.id} aria-describedby target "${id}" does not exist in rendered markup`,
      );
    }
  }
  assert.equal(
    (html.match(/class="display-hub-card-icon" aria-hidden="true"><svg[^>]*class="lucide /g) ?? []).length,
    DISPLAY_SETTINGS_SECTIONS.length,
    "each Display hub card renders its registry Lucide icon",
  );
  // Live default summary pills are rendered right on the hub cards.
  assert.match(html, /Default/);
  assert.match(html, /Board/);
  assert.match(html, /Grouped by repo/);
  assert.match(html, /Residents: Drawer/);
  assert.match(html, /Blocked: In Needs you/);
  assert.match(html, /Terminal/);
  assert.match(html, /Markdown on/);
  assert.match(html, /Line: Disabled/);
});

test("unknown jumpAnchor leaves DisplaySettingsPanel on the overview hub", () => {
  const html = renderPanel("display/nonexistent");
  assert.match(html, /class="display-hub"/);
  assert.doesNotMatch(html, /class="display-drill"/);
});

test("summarizeDisplaySections covers zero, one, and multiple pause controls, topbar modes, placement, and conversation branches", () => {
  const optionalCount = TOPBAR_ITEMS.filter((item) => item.kind === "optional" && !item.available).length;
  const baseContext = { flagOn: () => false, achievementsEnabled: false };

  const zeroPauseAndMinimizedTopbar = summarizeDisplaySections({
    config: {
      ...UI_CONFIG_DEFAULTS,
      skin: "daylight",
      groupBoardByRepo: false,
      residentPlacement: "fleet",
      blockedPlacement: "column",
      pauseCardControls: [],
      pauseConsoleControls: [],
      hiddenDisplayItems: ["workingProgressBar"],
    },
    layout: "console",
    conversationView: "chat",
    richText: false,
    lineChoice: "hidden",
    topbarLayout: { hidden: [], compact: ["missions", "foreman"] },
    topbarContext: baseContext,
  });

  assert.deepEqual(
    zeroPauseAndMinimizedTopbar["theme-layout"].map((p) => p.text),
    ["Daylight", "Console", "Flat list"],
  );
  assert.deepEqual(
    zeroPauseAndMinimizedTopbar.placement.map((p) => p.text),
    ["Residents: Board and Console", "Blocked: Own column"],
  );
  assert.deepEqual(
    zeroPauseAndMinimizedTopbar.conversation.map((p) => p.text),
    ["Chat", "Literal text", "Pinned status"],
  );
  assert.deepEqual(
    zeroPauseAndMinimizedTopbar["pause-controls"].map((p) => p.text),
    ["Card: None", "Console: None"],
  );
  assert.deepEqual(
    zeroPauseAndMinimizedTopbar.topbar.map((p) => p.text),
    ["All shown, 2 minimized", "Line: Disabled"],
  );

  const singlePauseAndPartialTopbar = summarizeDisplaySections({
    config: {
      ...UI_CONFIG_DEFAULTS,
      residentPlacement: "drawer",
      blockedPlacement: "idle",
      pauseCardControls: ["chip"],
      pauseConsoleControls: ["composer"],
      hiddenDisplayItems: ["workingPinned"],
    },
    layout: "board",
    conversationView: "terminal",
    richText: true,
    lineChoice: "expanded",
    topbarLayout: { hidden: ["search", "cost"], compact: ["missions"] },
    topbarContext: baseContext,
  });

  assert.deepEqual(
    singlePauseAndPartialTopbar.placement.map((p) => p.text),
    ["Residents: Drawer", "Blocked: At the top of Idle"],
  );
  assert.deepEqual(
    singlePauseAndPartialTopbar.conversation.map((p) => p.text),
    ["Terminal", "Markdown on", "Progress bar"],
  );
  assert.deepEqual(
    singlePauseAndPartialTopbar["pause-controls"].map((p) => p.text),
    ["Card: Run chip", "Console: Message box button"],
  );
  assert.deepEqual(
    singlePauseAndPartialTopbar.topbar.map((p) => p.text),
    [`${optionalCount - 2} of ${optionalCount} shown`, "Line: Expanded"],
  );

  const multiPauseAndAllTopbar = summarizeDisplaySections({
    config: {
      ...UI_CONFIG_DEFAULTS,
      pauseCardControls: ["corner", "chip"],
      pauseConsoleControls: ["toolbar", "composer", "badge"],
      hiddenDisplayItems: ["workingPinned", "workingProgressBar"],
    },
    layout: "board",
    conversationView: "terminal",
    richText: true,
    lineChoice: "condensed",
    topbarLayout: { hidden: [], compact: [] },
    topbarContext: baseContext,
  });

  assert.deepEqual(
    multiPauseAndAllTopbar.conversation.map((p) => p.text),
    ["Terminal", "Markdown on", "Minimal status"],
  );
  assert.deepEqual(
    multiPauseAndAllTopbar["pause-controls"].map((p) => p.text),
    ["Card: 2 active", "Console: 3 active"],
  );
  assert.deepEqual(
    multiPauseAndAllTopbar.topbar.map((p) => p.text),
    ["All items shown", "Line: Condensed"],
  );
});

test("Top bar summary counts Achievements only when available", () => {
  const withoutAchievements = TOPBAR_ITEMS.filter(
    (item) => item.kind === "optional" && !item.available,
  ).length;
  const baseInput = {
    config: UI_CONFIG_DEFAULTS,
    layout: "board" as const,
    conversationView: "terminal" as const,
    richText: true,
    lineChoice: "condensed" as const,
    topbarLayout: { hidden: ["search"], compact: [] },
  };

  const unavailable = summarizeDisplaySections({
    ...baseInput,
    topbarContext: { flagOn: () => false, achievementsEnabled: false },
  });
  const flagOnly = summarizeDisplaySections({
    ...baseInput,
    topbarContext: { flagOn: (id) => id === "achievements", achievementsEnabled: false },
  });
  const available = summarizeDisplaySections({
    ...baseInput,
    topbarContext: { flagOn: (id) => id === "achievements", achievementsEnabled: true },
  });
  const availableAndHidden = summarizeDisplaySections({
    ...baseInput,
    topbarLayout: { hidden: ["search", "achievements"], compact: [] },
    topbarContext: { flagOn: (id) => id === "achievements", achievementsEnabled: true },
  });

  assert.equal(unavailable.topbar[0]!.text, `${withoutAchievements - 1} of ${withoutAchievements} shown`);
  assert.equal(flagOnly.topbar[0]!.text, `${withoutAchievements - 1} of ${withoutAchievements} shown`);
  assert.equal(available.topbar[0]!.text, `${withoutAchievements} of ${withoutAchievements + 1} shown`);
  assert.equal(
    availableAndHidden.topbar[0]!.text,
    `${withoutAchievements - 1} of ${withoutAchievements + 1} shown`,
  );
});

test("each Display sub-panel renders its back button, sibling tablist, controls, and live previews", () => {
  const expectedMarkers: Record<DisplaySectionId, RegExp[]> = {
    "theme-layout": [
      /data-anchor="display\/skin"/,
      /data-anchor="display\/layout"/,
      /data-anchor="display\/board-grouping"/,
      /Show all sessions in sidebar/,
    ],
    placement: [
      /data-anchor="display\/residents"/,
      /data-anchor="display\/blocked"/,
    ],
    "board-cards": [
      /data-anchor="display\/board-card"/,
      /class="board-card-preview-stage"/,
      /class="tile /,
    ],
    conversation: [
      /data-anchor="display\/conversation-view"/,
      /data-anchor="display\/format-messages"/,
      /data-anchor="display\/conversation-header"/,
      /data-anchor="display\/working-indicator"/,
      /class="conversation-header-preview"/,
      /class="working-preview"/,
    ],
    "pause-controls": [
      /data-anchor="display\/pause-controls"/,
      /class="pause-card-preview /,
      /class="pause-console-preview /,
    ],
    topbar: [
      /data-anchor="display\/topbar"/,
      /data-anchor="display\/line-density"/,
      /class="board-card-preview-stage topbar-preview-stage"/,
      /class="line-preview-stage"/,
    ],
  };

  for (const section of DISPLAY_SETTINGS_SECTIONS) {
    const html = renderPanel(section.anchors[0]);
    assert.match(html, /class="display-drill"/);
    assert.match(html, /All Display/);
    assert.match(html, /role="tablist" aria-label="Display sections"/);
    assert.match(
      html,
      new RegExp(`id="display-tab-${section.id}"[^>]*aria-selected="true"`),
      `${section.id} tab is not selected`,
    );
    // Every tab's aria-controls target must exist in the DOM as a role="tabpanel",
    // with only the active tabpanel visible (not hidden).
    for (const candidate of DISPLAY_SETTINGS_SECTIONS) {
      const panelId = `display-panel-${candidate.id}`;
      assert.ok(
        html.includes(`aria-controls="${panelId}"`),
        `missing aria-controls="${panelId}"`,
      );
      const panelMatch = html.match(
        new RegExp(`<div class="display-subpanel" role="tabpanel" id="${panelId}" aria-labelledby="display-tab-${candidate.id}"([^>]*)>`),
      );
      assert.ok(panelMatch, `tab "${candidate.id}" aria-controls target "${panelId}" missing from DOM`);
      if (candidate.id === section.id) {
        assert.doesNotMatch(panelMatch[1]!, /hidden/, `active panel "${panelId}" must not be hidden`);
      } else {
        assert.match(panelMatch[1]!, /hidden/, `inactive panel "${panelId}" must be hidden`);
      }
    }
    for (const marker of expectedMarkers[section.id]) {
      assert.match(html, marker, `${section.id} missing expected control or live preview ${marker}`);
    }
  }
});

test("ResidentDrawerInertNote points to Placement by default and Residents when display-settings-hub is off", () => {
  const hubHtml = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: { enableAll: false, overrides: {} } },
      createElement(ResidentDrawerInertNote, { what: "Resident name with call sign" }),
    ),
  );
  assert.match(hubHtml, /Settings → Display → Placement → Where residents live\)/);

  const stackedHtml = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: { enableAll: false, overrides: { [DISPLAY_SETTINGS_HUB_FLAG_ID]: false } } },
      createElement(ResidentDrawerInertNote, { what: "Resident name with call sign" }),
    ),
  );
  assert.match(stackedHtml, /Settings → Display → Residents\)/);
  assert.doesNotMatch(stackedHtml, /Placement/);
});
