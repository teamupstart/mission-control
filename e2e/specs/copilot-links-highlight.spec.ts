import type { Page } from "@playwright/test";
import { copilotRegion, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { expect, test } from "../fixtures/test.ts";
import { enableVoice } from "../fixtures/voice.ts";

// Copilot pointing at things (Phase 3 of `docs/plans/copilot/`): a `#/` link in its answer
// navigates in place and keeps the console open; a fake turn calls `copilot_show` through the
// real Mission Control MCP server, and the page navigates and highlights the setting; an unknown
// target shows the visible not-found line. No model tokens are spent.

const capture = evidence("copilot-links-highlight");

async function ask(page: Page, text: string): Promise<void> {
  const box = copilotRegion(page).getByPlaceholder("Ask Copilot…");
  await box.fill(text);
  await box.press("Enter");
}

test("links navigate in place, copilot_show highlights, and an unknown target says so", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await enableVoice(daemon);
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();

  // The person speaks first, so the console holds the conversation and Copilot is on a human turn.
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const first = copilotRegion(page).getByRole("textbox", { name: "Message Copilot" });
  await first.fill("E2E_COPILOT_LINK where are the voice settings?");
  await first.press("Enter");
  const link = copilotRegion(page).getByRole("link", { name: "Voice settings" });
  await expect(link).toBeVisible({ timeout: 30_000 });

  // A `#/` link opens the screen in this window and leaves the console open.
  await link.click();
  await expect(page).toHaveURL(/#\/settings\/voice$/);
  await expect(copilotRegion(page)).toBeVisible();
  await expect(page.locator('[data-anchor="voice/mode"]')).toHaveClass(/settings-flash/);
  await capture(page, "01-link-opened-settings");

  // copilot_show: the page navigates and points at the setting, and the tool returns it.
  await page.evaluate(() => { window.location.hash = "#/fleet"; });
  await waitForCopilotIdle(daemon, live.sessionId);
  await ask(page, 'E2E_COPILOT_SHOW {"target":"settings:voice/mode"}');
  await expect(page).toHaveURL(/#\/settings\/voice$/, { timeout: 30_000 });
  const pointer = page.getByRole("status", { name: "Copilot is pointing" });
  await expect(pointer).toContainText("Here is");
  await expect(page.locator('[data-anchor="voice/mode"]')).toHaveClass(/copilot-highlight-target/);
  await expect(copilotRegion(page).getByText(/copilot_show answered: The dashboard opened it and pointed at/)).toBeVisible({ timeout: 30_000 });
  await capture(page, "02-show-highlight");
  // A status notice: Dismiss hides it.
  await pointer.getByRole("button", { name: "Dismiss" }).click();
  await expect(pointer).toHaveCount(0);

  // An unknown target is refused to Copilot and shown to the person.
  await waitForCopilotIdle(daemon, live.sessionId);
  await ask(page, 'E2E_COPILOT_SHOW {"target":"the-moon"}');
  await expect(copilotRegion(page).getByRole("status").filter({ hasText: "Copilot couldn't find that on this screen." })).toBeVisible({ timeout: 30_000 });
  await expect(copilotRegion(page).getByText(/copilot_show answered: .*the-moon/)).toBeVisible({ timeout: 30_000 });
  await capture(page, "03-not-found");

  // A route the dashboard does not have leaves the window where it is and is reported as not found,
  // rather than landing on the router's fallback page and telling Copilot it opened.
  const notice = copilotRegion(page).getByRole("status").filter({ hasText: "Copilot couldn't find that on this screen." });
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  await waitForCopilotIdle(daemon, live.sessionId);
  await ask(page, 'E2E_COPILOT_SHOW {"route":"#/settings/wizard"}');
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(copilotRegion(page).getByText(/copilot_show answered: Copilot couldn't find that on this screen\. Tell the person/))
    .toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/#\/settings\/voice$/);
});
