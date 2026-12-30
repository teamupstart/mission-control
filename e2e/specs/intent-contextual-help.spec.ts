import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { dispatch, intentRead, openIntentCards, sendReplace, setFlag } from "../fixtures/intent.ts";

// Contextual help on task intent (`IntentHelp`, Variant A `?` popover) across both
// surfaces: Inbox intent cards (and the per-session review modal) and the session Intent tab.
// Verifies accurate Foreman completion/workflow-eligibility copy, viewport containment, keyboard
// interaction (Enter/Space, Tab to Close, Escape peeling only the popover), and touch tap/outside
// tap dismissal.

const OBJECTIVE = "Ship contextual help for task intent";
const PROPOSED = "Ship contextual help for task intent in Inbox cards and the Intent tab";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

async function capture(page: Page, target: Locator | Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("intent-contextual-help");
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${dir}${name}.png` });
}

async function expectInsideViewport(page: Page, locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, "popover should have a bounding box").not.toBeNull();
  const vp = page.viewportSize()!;
  expect(box!.x).toBeGreaterThanOrEqual(4);
  expect(box!.y).toBeGreaterThanOrEqual(4);
  expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width - 4);
  expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height - 4);
}

test("contextual help popover works by keyboard and mouse on Inbox intent cards, Review modal, and the Intent tab", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1360, height: 860 });
  await setFlag(dashboard, daemon, "inbox-title-bar", true);
  const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();

  await sendReplace(dashboard, daemon, sessionId, PROPOSED);
  await expect.poll(async () => openIntentCards(daemon, sessionId)).toBe(1);
  expect((await intentRead(daemon, sessionId)).goal.objective).toBe(OBJECTIVE);

  // 1. Inbox intent card surface
  await dashboard.locator("body").click({ position: { x: 5, y: 300 } });
  await dashboard.keyboard.press("i");
  const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  await inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: /Change this session's intent\?/ }).click();
  const card = inbox.getByRole("region", { name: "Selected item" }).locator(".review-intent");
  await expect(card).toHaveCount(1);

  const cardHelpBtn = card.getByRole("button", { name: "Why review task intent?" });
  await expect(cardHelpBtn).toBeVisible();
  await expect(cardHelpBtn).toHaveAttribute("aria-haspopup", "dialog");
  await expect(cardHelpBtn).toHaveAttribute("aria-expanded", "false");

  // Open via keyboard Enter; verify dialog is hosted inside the Inbox modal boundary, copy, viewport bounds, Tab to Close, Escape peels only popover.
  await cardHelpBtn.focus();
  await dashboard.keyboard.press("Enter");
  await expect(cardHelpBtn).toHaveAttribute("aria-expanded", "true");
  const cardPopover = inbox.getByRole("dialog", { name: "Why review task intent?" });
  await expect(cardPopover).toBeVisible();
  await expect(cardPopover).toContainText("Foreman uses task intent to judge when work is complete and whether it is eligible to submit to a workflow.");
  await expect(cardPopover).toContainText("Automatic wrap-up and workflow submission wait until you answer.");
  await expectInsideViewport(dashboard, cardPopover);
  await capture(dashboard, dashboard, "01-inbox-intent-help-open");

  // Forward Tab moves inside the portalled popover to its Close button (not hijacked by Overlay).
  await dashboard.keyboard.press("Tab");
  const cardCloseBtn = cardPopover.getByRole("button", { name: "Close task intent help" });
  await expect(cardCloseBtn).toBeFocused();

  // Escape closes ONLY the help popover and restores focus to `?`; the Inbox stays open.
  await dashboard.keyboard.press("Escape");
  await expect(cardPopover).toBeHidden();
  await expect(inbox).toBeVisible();
  await expect(cardHelpBtn).toBeFocused();
  await expect(cardHelpBtn).toHaveAttribute("aria-expanded", "false");

  // Close the Inbox with Escape now that the popover is gone.
  await dashboard.keyboard.press("Escape");
  await expect(inbox).toBeHidden();

  // 2. Session Intent tab surface
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const intentTab = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1);
  await intentTab.click();

  const intentSection = detail.getByRole("region", { name: "Intent" });
  const tabHelpBtn = intentSection.getByRole("button", { name: "Why task intent matters" });
  await expect(tabHelpBtn).toBeVisible();
  await expect(tabHelpBtn).toHaveAttribute("aria-expanded", "false");

  // Open via keyboard Space.
  await tabHelpBtn.focus();
  await dashboard.keyboard.press("Space");
  await expect(tabHelpBtn).toHaveAttribute("aria-expanded", "true");
  const tabPopover = dashboard.getByRole("dialog", { name: "Why task intent matters" });
  await expect(tabPopover).toBeVisible();
  await expect(tabPopover).toContainText("Foreman uses task intent to judge when work is complete and whether it is eligible to submit to a workflow.");
  await expect(tabPopover).toContainText("applies to active workflow runs on their next round");
  await expectInsideViewport(dashboard, tabPopover);
  await capture(dashboard, detail, "02-intent-tab-help-open");

  // Clicking outside dismisses the popover.
  await intentSection.locator(".intent-doc-body").click();
  await expect(tabPopover).toBeHidden();
  await expect(tabHelpBtn).toHaveAttribute("aria-expanded", "false");

  // Clicking `?` opens and clicking the dialog's Close button dismisses and restores focus.
  await tabHelpBtn.click();
  await expect(tabPopover).toBeVisible();
  await tabPopover.getByRole("button", { name: "Close task intent help" }).click();
  await expect(tabPopover).toBeHidden();
  await expect(tabHelpBtn).toBeFocused();

  // 3. Per-session ReviewModal (aria-modal Overlay): popover portals inside the modal host so it
  // stays inside the accessibility boundary and modal Tab order; Escape peels only the popover.
  await setFlag(dashboard, daemon, "inbox-title-bar", false);
  await detail.getByRole("button", { name: "Open the intent card" }).click();
  const modal = dashboard.getByRole("dialog", { name: "Review request" });
  await expect(modal).toBeVisible();
  const modalHelpBtn = modal.getByRole("button", { name: "Why review task intent?" });
  await modalHelpBtn.click();
  const modalPopover = modal.getByRole("dialog", { name: "Why review task intent?" });
  await expect(modalPopover).toBeVisible();
  await expectInsideViewport(dashboard, modalPopover);
  await capture(dashboard, dashboard, "03-review-modal-intent-help-open");

  const modalCloseBtn = modalPopover.getByRole("button", { name: "Close task intent help" });
  await dashboard.keyboard.press("Tab");
  await expect(modalCloseBtn).toBeFocused();
  // Forward Tab from `?` while open also reaches the popover inside the modal's Tab order.
  await modalHelpBtn.focus();
  await dashboard.keyboard.press("Tab");
  await expect(modalCloseBtn).toBeFocused();
  // Tabbing past the popover's Close button closes the popover and continues inside the modal.
  await dashboard.keyboard.press("Tab");
  await expect(modalPopover).toBeHidden();
  await expect(modal).toBeVisible();
  const activeInModal = await modal.evaluate((el) => el.contains(document.activeElement) && document.activeElement !== el);
  expect(activeInModal).toBe(true);

  // Re-open and verify Escape peels only the popover and restores focus to `?`.
  await modalHelpBtn.focus();
  await dashboard.keyboard.press("Enter");
  await expect(modalPopover).toBeVisible();
  await dashboard.keyboard.press("Escape");
  await expect(modalPopover).toBeHidden();
  await expect(modal).toBeVisible();
  await expect(modalHelpBtn).toBeFocused();
});

test.describe("touch accessibility", () => {
  test.use({ hasTouch: true, viewport: { width: 900, height: 780 } });

  test("touch taps open and dismiss the contextual help popover on both surfaces without hover", async ({ dashboard, daemon }) => {
    await setFlag(dashboard, daemon, "inbox-title-bar", true);
    const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);
    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().tap();
    await sendReplace(dashboard, daemon, sessionId, PROPOSED);
    await expect.poll(async () => openIntentCards(daemon, sessionId)).toBe(1);

    // Open Inbox and tap `?` on the intent card. Click clear of the 44px work-stream rail so
    // closing Inbox does not restore focus into the rail and open its flyout.
    await dashboard.locator("body").click({ position: { x: 400, y: 300 } });
    await dashboard.keyboard.press("i");
    const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
    await expect(inbox).toBeVisible();
    await inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: /Change this session's intent\?/ }).tap();
    const card = inbox.getByRole("region", { name: "Selected item" }).locator(".review-intent");
    const cardHelpBtn = card.getByRole("button", { name: "Why review task intent?" });

    await cardHelpBtn.tap();
    const cardPopover = dashboard.getByRole("dialog", { name: "Why review task intent?" });
    await expect(cardPopover).toBeVisible();
    await expectInsideViewport(dashboard, cardPopover);

    // Tapping outside on the card header dismisses the popover while keeping the Inbox open.
    await card.locator(".review-head h3").tap();
    await expect(cardPopover).toBeHidden();
    await expect(inbox).toBeVisible();

    // Tapping `?` again opens it, and tapping `?` a second time closes it cleanly.
    await cardHelpBtn.tap();
    await expect(cardPopover).toBeVisible();
    await cardHelpBtn.tap();
    await expect(cardPopover).toBeHidden();

    // Close Inbox and verify touch interaction on the Intent tab.
    await inbox.getByRole("button", { name: /Close/ }).tap();
    await expect(inbox).toBeHidden();

    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().tap();
    const detail = dashboard.locator(".console-detail");
    await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).tap();
    const tabHelpBtn = detail.getByRole("region", { name: "Intent" }).getByRole("button", { name: "Why task intent matters" });

    await tabHelpBtn.tap();
    const tabPopover = dashboard.getByRole("dialog", { name: "Why task intent matters" });
    await expect(tabPopover).toBeVisible();
    await expectInsideViewport(dashboard, tabPopover);

    await tabPopover.getByRole("button", { name: "Close task intent help" }).tap();
    await expect(tabPopover).toBeHidden();
  });
});
