import { copilotRegion, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { expect, test } from "../fixtures/test.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { beListener, sayAccepted } from "../fixtures/voice.ts";

// Reaching Copilot without the mouse (Phase 3 of `docs/plans/copilot/`): "Copilot, ..." spoken
// delivers the message to Copilot's console, "focus Copilot" opens the console with the caret in
// its box, and the palette's Ask Copilot opens it with the query sent. No model tokens are spent.

const capture = evidence("copilot-voice");

test("voice and the palette reach Copilot's console", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  // A short cancel window, so the spoken message is sent within the spec's wait.
  await setupCards(page, daemon, 2);
  const listener = await beListener(daemon);
  try {
    const live = await startCopilot(daemon);
    await waitForCopilotIdle(daemon, live.sessionId);
    await page.reload();
    await expect(page.getByRole("button", { name: "Open Copilot", exact: true })).toBeVisible();

    await test.step("focus Copilot opens the console with the caret in its box", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "focus Copilot");
      await expect(copilotRegion(page)).toBeVisible();
      await expect(copilotRegion(page).getByRole("textbox", { name: "Message Copilot" })).toBeFocused();
      // Focus moves nothing: the page did not change.
      await expect(page).toHaveURL(/#\/fleet/);
      await capture(page, "01-focus-copilot");
      await page.keyboard.press("Escape");
      await expect(copilotRegion(page)).toHaveCount(0);
    });

    await test.step("Copilot, ... delivers the message, and its answer counts on the tab", async () => {
      await sayAccepted(daemon, "Copilot, how do I add a repository?");
      const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
      await expect(tab).toContainText(/1 new reply/, { timeout: 30_000 });
      await capture(page, "02-unread-tab");
      await tab.click();
      await expect(copilotRegion(page).getByText(/Mock reply to: how do I add a repository\?/i)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Open Copilot", exact: true })).toHaveCount(0);
      await copilotRegion(page).getByRole("button", { name: "Close Copilot" }).click();
      await expect(page.getByRole("button", { name: "Open Copilot", exact: true })).not.toContainText("new");
    });

    await test.step("the palette's Ask Copilot opens the console with the query sent", async () => {
      await waitForCopilotIdle(daemon, live.sessionId);
      await page.keyboard.press("Meta+k");
      const field = page.getByRole("combobox", { name: "Search everything" });
      await field.fill("what is a workflow");
      const row = page.getByRole("option", { name: /Ask Copilot: what is a workflow/ });
      await expect(row).toBeVisible();
      await capture(page, "03-palette-row");
      await row.click();
      await expect(copilotRegion(page)).toBeVisible();
      await expect(copilotRegion(page).getByText("Mock reply to: what is a workflow")).toBeVisible({ timeout: 30_000 });
      await capture(page, "04-palette-answered");
    });
  } finally {
    listener.stop();
  }
});
