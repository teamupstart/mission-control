import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { openFeatureFlagsAdvanced } from "../fixtures/feature-flags-advanced.ts";

/** Settings > Display default-on overview hub, live flag opt-out, drill-in preview updates, saved summaries, navigation, and 720px layout. */

const EVIDENCE = artifactsDir("display-settings-hub");

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = "mouse" in target ? target : target.page();
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/display-settings-hub/${name}.png`);
}

test("Display opens on the overview hub by default and switches live when Display settings hub is toggled", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`${daemon.baseURL}/#/settings/display`);

  // Default-on: six-card overview hub renders without enabling the flag first.
  const hub = page.getByRole("region", { name: "Display sections" });
  await expect(hub).toBeVisible();
  const themeLayoutCard = hub.getByRole("button", { name: "Theme & layout", exact: true });
  await themeLayoutCard.click();
  await expect(page.getByRole("heading", { name: "Layout", exact: true })).toBeVisible();

  // Save Display preferences (Layout + Skin) while on the hub view.
  await page.getByRole("radiogroup", { name: "Dashboard layout" }).getByRole("radio", { name: /^Console/ }).check();
  await page.getByRole("radiogroup", { name: "Skin" }).getByRole("radio", { name: "Daylight", exact: true }).check();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "daylight");

  // Disable Display settings hub from Settings > Feature flags > Advanced -> Display switches live to stacked view.
  await page.getByRole("tab", { name: "Feature flags" }).click();
  await openFeatureFlagsAdvanced(page);
  const flagOn = page.getByRole("button", { name: "Display settings hub: on", exact: true });
  await expect(flagOn).toBeVisible();
  await flagOn.click();
  await expect(page.getByRole("button", { name: "Display settings hub: off", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await page.getByRole("tab", { name: "Display" }).click();
  await expect(hub).toHaveCount(0);
  await expect(page.locator('[data-anchor="display/layout"]')).toBeVisible();
  await expect(page.getByRole("heading", { name: "Layout", exact: true })).toBeVisible();
  await expect(page.locator('[data-anchor="display/board-card"]')).toBeVisible();
  await expect(page.locator('[data-anchor="display/board-card"]')).toContainText("Settings → Display → Residents");
  await expect(page.locator('[data-anchor="display/pause-controls"]')).toBeVisible();
  await expect(page.locator('[data-anchor="display/topbar"]')).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Dashboard layout" }).getByRole("radio", { name: /^Console/ })).toBeChecked();
  await expect(page.getByRole("radiogroup", { name: "Skin" }).getByRole("radio", { name: "Daylight", exact: true })).toBeChecked();

  // Switching the flag back on restores the overview hub live and keeps saved settings.
  await page.getByRole("tab", { name: "Feature flags" }).click();
  await openFeatureFlagsAdvanced(page);
  await page.getByRole("button", { name: "Display settings hub: off", exact: true }).click();
  await expect(page.getByRole("button", { name: "Display settings hub: on", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("tab", { name: "Display" }).click();
  await expect(hub).toBeVisible();
  await expect(themeLayoutCard).toContainText("Daylight");
  await expect(themeLayoutCard).toContainText("Console");
  await themeLayoutCard.click();
  await expect(page.getByRole("heading", { name: "Layout", exact: true })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Dashboard layout" }).getByRole("radio", { name: /^Console/ })).toBeChecked();
});

test("Display opens on a six-card overview hub, updates previews, and saves summaries", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`${daemon.baseURL}/#/settings/display`);

  const hub = page.getByRole("region", { name: "Display sections" });
  await expect(hub).toBeVisible();

  const expectedCards = [
    "Theme & layout",
    "Placement",
    "Board cards",
    "Conversation",
    "Pause controls",
    "Top bar & Line",
  ] as const;

  for (const label of expectedCards) {
    const card = hub.getByRole("button", { name: label, exact: true });
    await expect(card).toBeVisible();
    await expect(card).toBeInViewport();
  }

  // Live saved summaries on landing are visible AND exposed in each card's accessible description.
  const themeCard = hub.getByRole("button", { name: "Theme & layout", exact: true });
  const placementCard = hub.getByRole("button", { name: "Placement", exact: true });
  const boardCardsCard = hub.getByRole("button", { name: "Board cards", exact: true });
  const conversationCard = hub.getByRole("button", { name: "Conversation", exact: true });
  const pauseCard = hub.getByRole("button", { name: "Pause controls", exact: true });
  const topbarCard = hub.getByRole("button", { name: "Top bar & Line", exact: true });

  await expect(themeCard).toContainText("Default");
  await expect(themeCard).toContainText("Board");
  await expect(themeCard).toHaveAccessibleDescription(/Default.*Board.*Grouped by repo/);
  await expect(placementCard).toContainText("Residents: Drawer");
  await expect(placementCard).toContainText("Blocked: In Needs you");
  await expect(placementCard).toHaveAccessibleDescription(/Residents: Drawer.*Blocked: In Needs you/);
  await expect(boardCardsCard).toContainText("18 of 21 items");
  await expect(boardCardsCard).toHaveAccessibleDescription(/18 of 21 items.*Task type: Edge tab/);
  await expect(conversationCard).toContainText("Terminal");
  await expect(conversationCard).toContainText("Markdown on");
  await expect(conversationCard).toHaveAccessibleDescription(/Terminal.*Markdown on/);
  await expect(pauseCard).toContainText("Card: Run chip");
  await expect(pauseCard).toContainText("Console: 2 active");
  await expect(pauseCard).toHaveAccessibleDescription(/Card: Run chip.*Console: 2 active/);
  await expect(topbarCard).toContainText("All items shown");
  await expect(topbarCard).toContainText("Line: Disabled");
  await expect(topbarCard).toHaveAccessibleDescription(/All items shown.*Line: Disabled/);

  await shoot(page, "01-display-hub-desktop");

  // Drill into Board cards via keyboard (Enter): focus transfers to the selected sibling tab
  // once the card unmounts, and the real SessionTile preview updates live as checkboxes change.
  await boardCardsCard.focus();
  await expect(boardCardsCard).toBeFocused();
  await page.keyboard.press("Enter");
  const boardCardsTab = page
    .getByRole("tablist", { name: "Display sections" })
    .getByRole("tab", { name: "Board cards", exact: true });
  await expect(boardCardsTab).toHaveAttribute("aria-selected", "true");
  await expect(boardCardsTab).toBeFocused();

  // Every sibling tab's aria-controls resolves to an existing tabpanel in the DOM,
  // with only the active tabpanel visible (not hidden).
  const tabRelations = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('[role="tablist"][aria-label="Display sections"] [role="tab"]'));
    return tabs.map((tab) => {
      const controls = tab.getAttribute("aria-controls");
      const panel = controls ? document.getElementById(controls) : null;
      return {
        controls,
        selected: tab.getAttribute("aria-selected"),
        panelRole: panel?.getAttribute("role") ?? null,
        panelLabelledBy: panel?.getAttribute("aria-labelledby") ?? null,
        tabId: tab.id,
        panelHidden: panel ? panel.hasAttribute("hidden") : null,
      };
    });
  });
  expect(tabRelations).toHaveLength(6);
  for (const rel of tabRelations) {
    expect(rel.controls).toBeTruthy();
    expect(rel.panelRole).toBe("tabpanel");
    expect(rel.panelLabelledBy).toBe(rel.tabId);
    expect(rel.panelHidden).toBe(rel.selected !== "true");
  }

  const boardCardPanel = page.locator('[data-anchor="display/board-card"]');
  await expect(boardCardPanel).toBeVisible();
  await expect(boardCardPanel).toContainText("Settings → Display → Placement → Where residents live");
  const previewCard = boardCardPanel.locator(".board-card-preview-stage .tile");
  await expect(previewCard).toBeVisible();
  await expect(previewCard.locator(".tile-goal")).toBeVisible();
  await expect(previewCard.locator(".pause-chip")).toHaveCount(1);

  await boardCardPanel.getByRole("checkbox", { name: "Goal", exact: true }).uncheck();
  await expect(previewCard.locator(".tile-goal")).toHaveCount(0);
  await boardCardPanel
    .getByRole("radiogroup", { name: "Board card: Task type" })
    .getByRole("radio", { name: "Top band", exact: true })
    .check();
  await expect(previewCard.getByText("deliver a change")).toBeVisible();
  await page.locator("main.settings-page").evaluate((el) => el.scrollTo({ top: 0 }));
  await shoot(page, "02-board-cards-subpanel");

  // Return to hub: live summary and accessible description reflect both 17 of 21 items and Top band, focus returns.
  await page.getByRole("button", { name: "All Display", exact: true }).click();
  await expect(hub).toBeVisible();
  await expect(boardCardsCard).toBeFocused();
  await expect(boardCardsCard).toContainText("17 of 21 items");
  await expect(boardCardsCard).toContainText("Task type: Top band");
  await expect(boardCardsCard).toHaveAccessibleDescription(/17 of 21 items.*Task type: Top band/);

  // Drill into Conversation: rendering, Format messages, Conversation header & Working indicator previews.
  await conversationCard.click();
  await expect(page.getByRole("radiogroup", { name: "Conversation rendering" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Format messages", exact: true })).toBeChecked();

  const headerCustomizer = page.locator('[data-anchor="display/conversation-header"]');
  const headerPreview = headerCustomizer.locator(".conversation-header-preview");
  await expect(headerPreview.locator(".detail-sub")).toBeVisible();
  await headerCustomizer.getByRole("checkbox", { name: "Git branch", exact: true }).uncheck();
  await expect(headerPreview.locator(".detail-sub").getByText("branch", { exact: true })).toHaveCount(0);

  const workingCustomizer = page.locator('[data-anchor="display/working-indicator"]');
  const workingPreview = workingCustomizer.locator(".working-preview");
  await expect(workingPreview.locator(".working-preview-log.is-scrolled-back .turn-progress")).toHaveClass(/is-pinned/);
  await workingCustomizer.getByRole("checkbox", { name: "Pin the working row", exact: true }).uncheck();
  await expect(workingPreview.locator(".working-preview-log.is-scrolled-back .turn-progress")).not.toHaveClass(/is-pinned/);
  await shoot(page, "03-conversation-subpanel");

  // Switch via sibling tablist to Pause controls: verify Running & Paused examples and live selection effects.
  await openDisplaySection(page, "Pause controls");
  const pausePanel = page.locator('[data-anchor="display/pause-controls"]');
  await expect(pausePanel).toBeVisible();
  await expect(pausePanel.locator(".pause-card-preview")).toHaveCount(6);
  await expect(pausePanel.locator(".pause-card-preview .tile:not(.is-paused)")).toHaveCount(3);
  await expect(pausePanel.locator(".pause-card-preview .tile.is-paused")).toHaveCount(3);
  await expect(pausePanel.locator(".pause-console-preview")).toHaveCount(6);
  // Card examples mount the real reactive SessionTile (Goal stayed hidden from Board cards).
  await expect(pausePanel.locator(".pause-card-preview .tile-goal")).toHaveCount(0);
  // Each Run chip example draws its running vs paused chip state.
  const runChipPreview = pausePanel.getByRole("group", { name: "Preview: card run chip" });
  await expect(runChipPreview.locator(".pause-chip.is-running")).toHaveCount(1);
  await expect(runChipPreview.locator(".pause-chip.is-paused")).toHaveCount(1);

  // Uncheck the only card pause control -> option row turns off, Board card preview drops Run chip,
  // and hub card summary reflects "Card: None".
  const runChipCheckbox = pausePanel.getByRole("checkbox", { name: "Card: Run chip", exact: true });
  const cornerCheckbox = pausePanel.getByRole("checkbox", { name: "Card: Corner buttons", exact: true });
  const runChipRow = pausePanel.locator(".pause-control-option", {
    has: page.getByRole("checkbox", { name: "Card: Run chip", exact: true }),
  });
  const cornerRow = pausePanel.locator(".pause-control-option", {
    has: page.getByRole("checkbox", { name: "Card: Corner buttons", exact: true }),
  });
  await expect(runChipRow).toHaveClass(/is-on/);
  await expect(cornerRow).not.toHaveClass(/is-on/);

  await runChipCheckbox.uncheck();
  await expect(runChipRow).not.toHaveClass(/is-on/);
  await openDisplaySection(page, "Board cards");
  await expect(page.locator('[data-anchor="display/board-card"] .board-card-preview-stage .tile .pause-chip')).toHaveCount(0);

  // Return to hub briefly to confirm zero-control pause summary ("Card: None").
  await page.getByRole("button", { name: "All Display", exact: true }).click();
  await expect(pauseCard).toContainText("Card: None");
  await expect(pauseCard).toHaveAccessibleDescription(/Card: None/);

  // Re-open Pause controls and enable two card controls; verify Console toolbar selection treatment
  // and pinned Running/Paused console examples on disable and restore.
  await pauseCard.click();
  await runChipCheckbox.check();
  await cornerCheckbox.check();
  await expect(runChipRow).toHaveClass(/is-on/);
  await expect(cornerRow).toHaveClass(/is-on/);

  const consoleToolbarCheckbox = pausePanel.getByRole("checkbox", { name: "Console: Toolbar button", exact: true });
  const consoleToolbarRow = pausePanel.locator(".pause-control-option", {
    has: page.getByRole("checkbox", { name: "Console: Toolbar button", exact: true }),
  });
  const consoleToolbarToggle = consoleToolbarRow.locator(".settings-toggle");
  const consoleToolbarPreview = pausePanel.getByRole("group", { name: "Preview: console toolbar button" });
  await expect(consoleToolbarRow).toHaveClass(/is-on/);
  await expect(consoleToolbarToggle).toHaveClass(/is-on/);
  await expect(consoleToolbarPreview.locator(".pause-console-preview")).toHaveCount(2);
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-running")).toHaveCount(1);
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-paused")).toHaveCount(1);
  await consoleToolbarRow.scrollIntoViewIfNeeded();
  await shoot(consoleToolbarRow, "06-pause-toolbar-selected");

  await consoleToolbarCheckbox.uncheck();
  await expect(consoleToolbarRow).not.toHaveClass(/is-on/);
  await expect(consoleToolbarToggle).not.toHaveClass(/is-on/);
  // Pinned examples remain visible by design so the operator still sees what the control looks like.
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-running")).toHaveCount(1);
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-paused")).toHaveCount(1);
  await consoleToolbarRow.scrollIntoViewIfNeeded();
  await shoot(consoleToolbarRow, "07-pause-toolbar-deselected");

  await consoleToolbarCheckbox.check();
  await expect(consoleToolbarRow).toHaveClass(/is-on/);
  await expect(consoleToolbarToggle).toHaveClass(/is-on/);
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-running")).toHaveCount(1);
  await expect(consoleToolbarPreview.locator(".pause-toolbar-btn.is-paused")).toHaveCount(1);

  // Leave toolbar disabled so the hub summary checks the single-control console branch after reload.
  await consoleToolbarCheckbox.uncheck();
  await expect(consoleToolbarRow).not.toHaveClass(/is-on/);

  await openDisplaySection(page, "Board cards");
  await expect(page.locator('[data-anchor="display/board-card"] .board-card-preview-stage .tile .pause-chip')).toHaveCount(1);

  // Switch via sibling tablist to Top bar & Line and verify live Top bar & Line preview updates.
  await openDisplaySection(page, "Top bar & Line");
  const topbarPanel = page.locator('[data-anchor="display/topbar"]');
  const topbarPreview = topbarPanel.locator(".topbar-preview");
  await expect(topbarPreview).toBeVisible();
  await expect(topbarPreview.locator(".filter-box")).toHaveCount(1);

  // Hide Search -> preview removes it, hub reports partial count; restore Search -> preview restores it.
  const searchCheckbox = topbarPanel.getByRole("checkbox", { name: "Search", exact: true });
  await searchCheckbox.uncheck();
  await expect(topbarPreview.locator(".filter-box")).toHaveCount(0);

  await page.getByRole("button", { name: "All Display", exact: true }).click();
  await expect(topbarCard).toContainText(/\d+ of \d+ shown/);
  await expect(topbarCard).toHaveAccessibleDescription(/\d+ of \d+ shown/);

  await topbarCard.click();
  await searchCheckbox.check();
  await expect(topbarPreview.locator(".filter-box")).toHaveCount(1);

  // Minimize Recurring missions -> preview marks Missions compact and hub later reports "All shown, 1 minimized".
  await expect(topbarPreview.locator(".missions-btn")).not.toHaveClass(/tb-compact/);
  await topbarPanel.getByRole("radiogroup", { name: "Top bar: Recurring missions" }).getByRole("radio", { name: "Minimized", exact: true }).check();
  await expect(topbarPreview.locator(".missions-btn")).toHaveClass(/tb-compact/);

  // Line preview starts Disabled (the shipped default) and visibly changes between Disabled, Condensed, and Expanded.
  const lineStage = topbarPanel.locator(".line-preview-stage");
  const lineGroup = topbarPanel.getByRole("radiogroup", { name: "Line density" });
  await expect(lineGroup.getByRole("radio", { name: /^Disabled/ })).toBeChecked();
  await expect(lineStage.locator(".line")).toHaveCount(0);
  await expect(lineStage.locator(".line-preview-off")).toBeVisible();

  await lineGroup.getByRole("radio", { name: /^Condensed/ }).check();
  await expect(lineStage.locator(".line")).toHaveClass(/is-condensed/);
  await expect(lineStage.locator(".ls-sub")).toHaveCount(0);

  await lineGroup.getByRole("radio", { name: /^Expanded/ }).check();
  await expect(lineStage.locator(".line")).not.toHaveClass(/is-condensed/);
  await expect(lineStage.locator(".ls-sub")).toHaveCount(6);
  await shoot(page, "04-topbar-line-subpanel");

  await lineGroup.getByRole("radio", { name: /^Disabled/ }).check();
  await expect(lineStage.locator(".line")).toHaveCount(0);
  await expect(lineStage.locator(".line-preview-off")).toBeVisible();

  await lineGroup.getByRole("radio", { name: /^Expanded/ }).check();
  await expect(lineStage.locator(".line")).not.toHaveClass(/is-condensed/);
  await expect(lineStage.locator(".ls-sub")).toHaveCount(6);

  // Switch to Theme & layout and verify live skin repaint and conditional Board-only toggle.
  await openDisplaySection(page, "Theme & layout");
  await page.getByRole("radiogroup", { name: "Skin" }).getByRole("radio", { name: "Daylight", exact: true }).check();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "daylight");
  await expect(page.getByRole("checkbox", { name: "Show all sessions in sidebar" })).toBeVisible();
  await page.getByRole("radiogroup", { name: "Dashboard layout" }).getByRole("radio", { name: /^Console/ }).check();
  await expect(page.getByRole("checkbox", { name: "Show all sessions in sidebar" })).toHaveCount(0);

  // Switch to Placement and pick alternate choices for both residents and blocked sessions.
  await openDisplaySection(page, "Placement");
  await page.getByRole("radiogroup", { name: "Where residents live" }).getByRole("radio", { name: /^Board and Console/ }).check();
  await page.getByRole("radiogroup", { name: "Where blocked sessions appear" }).getByRole("radio", { name: /^Own column/ }).check();

  // Reloading keeps all persisted settings reflected visually and accessibly on the overview hub.
  await page.reload();
  await expect(hub).toBeVisible();
  await expect(themeCard).toContainText("Daylight");
  await expect(themeCard).toContainText("Console");
  await expect(placementCard).toContainText("Residents: Board and Console");
  await expect(placementCard).toContainText("Blocked: Own column");
  await expect(placementCard).toHaveAccessibleDescription(/Residents: Board and Console.*Blocked: Own column/);
  await expect(boardCardsCard).toContainText("17 of 21 items");
  await expect(boardCardsCard).toContainText("Task type: Top band");
  await expect(boardCardsCard).toHaveAccessibleDescription(/17 of 21 items.*Task type: Top band/);
  await expect(pauseCard).toContainText("Card: 2 active");
  await expect(pauseCard).toContainText("Console: State badge and band");
  await expect(pauseCard).toHaveAccessibleDescription(/Card: 2 active.*Console: State badge and band/);
  await expect(topbarCard).toContainText("All shown, 1 minimized");
  await expect(topbarCard).toContainText("Line: Expanded");
  await expect(topbarCard).toHaveAccessibleDescription(/All shown, 1 minimized.*Line: Expanded/);
});

test("keyboard navigation walks and wraps the sibling tablist, and deep links handle valid and unknown anchors", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });

  // Direct URL anchor deep link jumps straight into Conversation and flashes Working indicator.
  await page.goto(`${daemon.baseURL}/#/settings/display?anchor=display%2Fworking-indicator`);
  const working = page.locator('[data-anchor="display/working-indicator"]');
  await expect(working).toBeVisible();
  await expect(working).toHaveClass(/settings-flash/);

  const siblingTabs = page.getByRole("tablist", { name: "Display sections" });
  const convoTab = siblingTabs.getByRole("tab", { name: "Conversation", exact: true });
  await expect(convoTab).toHaveAttribute("aria-selected", "true");

  // Roving tabindex: Tab from All Display enters directly on the selected Conversation tab
  // (skipping earlier inactive tabs), and the next Tab skips later inactive tabs straight into
  // the first focusable control inside the active Conversation tabpanel.
  const allDisplayBtn = page.getByRole("button", { name: "All Display", exact: true });
  await allDisplayBtn.focus();
  await expect(allDisplayBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(convoTab).toBeFocused();

  await page.keyboard.press("Tab");
  const firstConversationControl = page
    .getByRole("radiogroup", { name: "Conversation rendering" })
    .getByRole("radio", { checked: true });
  await expect(firstConversationControl).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(convoTab).toBeFocused();

  await page.keyboard.press("ArrowRight");
  const pauseTab = siblingTabs.getByRole("tab", { name: "Pause controls", exact: true });
  await expect(pauseTab).toHaveAttribute("aria-selected", "true");
  await expect(pauseTab).toBeFocused();
  await expect(page.locator('[data-anchor="display/pause-controls"]')).toBeVisible();

  // End -> last tab, then ArrowRight wraps around to the first tab.
  await page.keyboard.press("End");
  const topbarTab = siblingTabs.getByRole("tab", { name: "Top bar & Line", exact: true });
  await expect(topbarTab).toHaveAttribute("aria-selected", "true");
  await expect(topbarTab).toBeFocused();
  await expect(page.locator('[data-anchor="display/topbar"]')).toBeVisible();

  await page.keyboard.press("ArrowRight");
  const themeTab = siblingTabs.getByRole("tab", { name: "Theme & layout", exact: true });
  await expect(themeTab).toHaveAttribute("aria-selected", "true");
  await expect(themeTab).toBeFocused();
  await expect(page.locator('[data-anchor="display/layout"]')).toBeVisible();

  // ArrowLeft from the first tab wraps around to the last tab.
  await page.keyboard.press("ArrowLeft");
  await expect(topbarTab).toHaveAttribute("aria-selected", "true");
  await expect(topbarTab).toBeFocused();
  await expect(page.locator('[data-anchor="display/topbar"]')).toBeVisible();

  // Home returns to the first tab.
  await page.keyboard.press("Home");
  await expect(themeTab).toHaveAttribute("aria-selected", "true");
  await expect(themeTab).toBeFocused();
  await expect(page.locator('[data-anchor="display/layout"]')).toBeVisible();

  // Palette jump from another sub-panel switches straight to the owning sub-panel and flashes it.
  await page.getByRole("button", { name: "Search everything" }).and(page.locator(".settings-rail-search")).click();
  const palette = page.getByRole("dialog", { name: "Search everything" });
  await palette.getByRole("combobox", { name: "Search everything" }).fill("Where residents live");
  await palette.getByRole("option", { name: /^Where residents live, setting$/ }).click();
  const residents = page.locator('[data-anchor="display/residents"]');
  const placementTab = siblingTabs.getByRole("tab", { name: "Placement", exact: true });
  await expect(residents).toBeVisible();
  await expect(residents).toHaveClass(/settings-flash/);
  await expect(placementTab).toHaveAttribute("aria-selected", "true");

  // Return to the overview hub and request the exact same Display anchor a second time:
  // proves jump deduplication tracks jumpRequestId rather than ignoring a repeated anchor string.
  await page.getByRole("button", { name: "All Display", exact: true }).click();
  await expect(page.getByRole("region", { name: "Display sections" })).toBeVisible();
  await page.getByRole("button", { name: "Search everything" }).and(page.locator(".settings-rail-search")).click();
  await palette.getByRole("combobox", { name: "Search everything" }).fill("Where residents live");
  await palette.getByRole("option", { name: /^Where residents live, setting$/ }).click();
  await expect(residents).toBeVisible();
  await expect(residents).toHaveClass(/settings-flash/);
  await expect(placementTab).toHaveAttribute("aria-selected", "true");

  // An unknown display anchor preserves the current view, and a subsequent valid anchor still jumps.
  await page.goto(`${daemon.baseURL}/#/settings/display?anchor=display%2Fnonexistent`);
  await expect(residents).toBeVisible();
  await expect(placementTab).toHaveAttribute("aria-selected", "true");

  await page.goto(`${daemon.baseURL}/#/settings/display?anchor=display%2Ftopbar`);
  const topbar = page.locator('[data-anchor="display/topbar"]');
  await expect(topbar).toBeVisible();
  await expect(topbar).toHaveClass(/settings-flash/);
  await expect(topbarTab).toHaveAttribute("aria-selected", "true");

  // Palette search routes both relocated Conversation controls directly into Conversation
  // (not Board cards) and highlights each control's own anchor.
  const searchBtn = page.getByRole("button", { name: "Search everything" }).and(page.locator(".settings-rail-search"));
  await searchBtn.click();
  await palette.getByRole("combobox", { name: "Search everything" }).fill("Conversation header");
  await palette.getByRole("option", { name: /^Conversation header, setting$/ }).click();
  const conversationHeader = page.locator('[data-anchor="display/conversation-header"]');
  await expect(conversationHeader).toBeVisible();
  await expect(conversationHeader).toHaveClass(/settings-flash/);
  await expect(convoTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="display/board-card"]')).toHaveCount(0);

  await openDisplaySection(page, "Board cards");
  await expect(page.locator('[data-anchor="display/board-card"]')).toBeVisible();
  await searchBtn.click();
  await palette.getByRole("combobox", { name: "Search everything" }).fill("Working indicator");
  await palette.getByRole("option", { name: /^Working indicator, setting$/ }).click();
  await expect(working).toBeVisible();
  await expect(working).toHaveClass(/settings-flash/);
  await expect(convoTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="display/board-card"]')).toHaveCount(0);
});

test("Display hub switches between one and two columns at its 720px breakpoint with no horizontal overflow", async ({
  page,
  daemon,
}) => {
  const measure = () =>
    page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll(".display-hub-card"));
      const a = cards[0]!.getBoundingClientRect();
      const b = cards[1]!.getBoundingClientRect();
      return {
        first: { x: a.x, y: a.y, width: a.width, height: a.height },
        second: { x: b.x, y: b.y, width: b.width, height: b.height },
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });

  await page.setViewportSize({ width: 640, height: 900 });
  await page.goto(`${daemon.baseURL}/#/settings/display`);

  const hub = page.getByRole("region", { name: "Display sections" });
  await expect(hub).toBeVisible();

  for (const width of [640, 719, 720]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(async () => {
        const boxes = await measure();
        return {
          singleColumn:
            boxes.second.y > boxes.first.y + boxes.first.height - 2 &&
            Math.abs(boxes.second.x - boxes.first.x) < 2,
          overflow: boxes.overflow,
        };
      })
      .toEqual({ singleColumn: true, overflow: 0 });
    if (width === 640) await shoot(page, "05-display-hub-narrow");
  }

  // At 721px (1px above the @media (max-width: 720px) breakpoint), the grid switches to two columns.
  await page.setViewportSize({ width: 721, height: 900 });
  await expect
    .poll(async () => {
      const boxes = await measure();
      return {
        twoColumns:
          boxes.second.x > boxes.first.x + boxes.first.width - 2 &&
          Math.abs(boxes.second.y - boxes.first.y) < 2,
        overflow: boxes.overflow,
      };
    })
    .toEqual({ twoColumns: true, overflow: 0 });

  // At 640px, drilling into a sub-panel keeps the sibling tablist within the settings pane
  // with zero horizontal overflow, and activating the last tab (Top bar & Line) opens its panel.
  await page.setViewportSize({ width: 640, height: 900 });
  await hub.getByRole("button", { name: "Board cards", exact: true }).click();
  await expect(page.locator('[data-anchor="display/board-card"]')).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const pane = document.querySelector(".settings-pane")!.getBoundingClientRect();
        const nav = document.querySelector(".display-sibling-nav")!.getBoundingClientRect();
        const tabs = Array.from(document.querySelectorAll(".display-sibling-tab")).map((el) =>
          el.getBoundingClientRect(),
        );
        return {
          tabCount: tabs.length,
          navFitsPane: nav.left >= pane.left - 1 && nav.right <= pane.right + 1,
          allTabsFitPane: tabs.every((t) => t.left >= pane.left - 1 && t.right <= pane.right + 1),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      }),
    )
    .toEqual({ tabCount: 6, navFitsPane: true, allTabsFitPane: true, overflow: 0 });

  const narrowTopbarTab = page
    .getByRole("tablist", { name: "Display sections" })
    .getByRole("tab", { name: "Top bar & Line", exact: true });
  await narrowTopbarTab.click();
  await expect(narrowTopbarTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="display/topbar"]')).toBeVisible();
});

test("deep link replays into the stacked Display layout when an explicit off override flips display-settings-hub on hydration", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const disable = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "display-settings-hub", enabled: false },
  });
  expect(disable.ok()).toBe(true);

  // Hold the first SSE snapshot so the initial render deterministically consumes the deep link
  // under the default-on registry value (true), then release it to trigger the true -> false flip.
  const releaseEvents = Promise.withResolvers<void>();
  await page.route(
    "**/events",
    async (route) => {
      await releaseEvents.promise;
      await route.continue();
    },
    { times: 1 },
  );

  try {
    await page.goto(`${daemon.baseURL}/#/settings/display?anchor=display%2Ftopbar`);

    // Pre-hydration: the hub mounts the Top bar & Line sub-panel and consumes the initial flash.
    const siblingTabs = page.getByRole("tablist", { name: "Display sections" });
    await expect(siblingTabs).toBeVisible();
    await expect(siblingTabs.getByRole("tab", { name: "Top bar & Line", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const topbar = page.locator('[data-anchor="display/topbar"]');
    await expect(topbar).toBeVisible();
    await expect(topbar).toHaveClass(/settings-flash/);
    await expect(page.locator('[data-anchor="display/layout"]')).toHaveCount(0);

    // Release hydration: the stored false override flips display-settings-hub true -> false,
    // replacing the hub sub-panel with the stacked Display layout and replaying the deep link.
    releaseEvents.resolve();

    await expect(siblingTabs).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Display sections" })).toHaveCount(0);
    await expect(page.locator('[data-anchor="display/layout"]')).toBeVisible();
    await expect(topbar).toBeVisible();
    await expect(topbar).toHaveClass(/settings-flash/);
    await expect(topbar).toBeInViewport();
  } finally {
    releaseEvents.resolve();
    await page.unroute("**/events");
  }
});
