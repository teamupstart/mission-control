import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, holdToTalk, runningAgent } from "../fixtures/voice-cards.ts";

// The reported path: a push-to-talk hold with nothing addressed in it ("Thank you." is what a
// silent hold tends to transcribe as) asks "Who is this for?", the operator cancels, and the
// Cancelled card that replaces it must close on a click, like a Sent or Queued receipt.

const SILENT_HOLD = "Thank you.";

const status = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

async function cancelledHold(page: Page, hold: (text: string) => Promise<void>) {
  await hold(SILENT_HOLD);
  const picker = status(page, "Who is this for?");
  await expect(picker).toContainText(SILENT_HOLD);
  await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  const cancelled = status(page, "Cancelled");
  await expect(cancelled).toBeVisible();
  return cancelled;
}

test("a cancelled push-to-talk card dismisses on a click or a key press, and leaves on its own when left alone", async ({ dashboard: page, daemon }) => {
  await runningAgent(page, daemon, "Steve");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    const cancelled = await cancelledHold(page, hold);
    const dismiss = cancelled.getByRole("button", { name: "Dismiss: Cancelled" });
    await expect(dismiss).toHaveAccessibleDescription("Dismiss this confirmation");
    await page.mouse.move(0, 0);
    await captureCard(cancelled, "cancelled-hold-before-click");
    const clicked = Date.now();
    await cancelled.click({ position: { x: 24, y: 12 } });
    await expect(cancelled).toHaveCount(0, { timeout: 2000 });
    expect(Date.now() - clicked).toBeLessThan(2000);

    // The keyboard reaches the same Dismiss button.
    const again = await cancelledHold(page, hold);
    await again.getByRole("button", { name: "Dismiss: Cancelled" }).focus();
    await page.keyboard.press("Space");
    await expect(again).toHaveCount(0);

    // Left alone, a Cancelled card leaves after the reading interval every settled card gets.
    const untouched = await cancelledHold(page, hold);
    await page.mouse.move(0, 0);
    await expect(untouched).toHaveCount(0, { timeout: 10_000 });
  } finally {
    stop();
  }
});

for (const surface of ["pill", "popover"] as const) {
  test(`the ${surface} dismisses a cancelled push-to-talk card on a click and on Return`, async ({ dashboard: page, daemon }) => {
    await runningAgent(page, daemon, "Steve");
    const { hold, stop } = await holdToTalk(page, daemon);
    try {
      await page.goto(daemon.baseURL + "/#/voice/" + surface);
      const cancelled = await cancelledHold(page, hold);
      await page.mouse.move(0, 400);
      await captureCard(page.locator(".voice-standalone"), "cancelled-hold-" + surface);
      await cancelled.click();
      await expect(cancelled).toHaveCount(0, { timeout: 2000 });

      const again = await cancelledHold(page, hold);
      await again.getByRole("button", { name: "Dismiss: Cancelled" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status")).toHaveCount(0);
    } finally {
      stop();
    }
  });
}

test("a Who is this for card a resend closed reads Resent to Luna and still dismisses on a click", async ({ dashboard: page, daemon }) => {
  await runningAgent(page, daemon, "Steve");
  await runningAgent(page, daemon, "Luna");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    await hold(SILENT_HOLD);
    const picker = status(page, "Who is this for?");
    await expect(picker).toContainText(SILENT_HOLD);
    await hold("send that to Luna");
    const source = page.getByRole("status").filter({ hasText: "Resent to Luna" });
    await expect(source).toBeVisible();
    const dismiss = source.getByRole("button", { name: /^Dismiss: Cancelled · Resent to Luna/ });
    await expect(dismiss).toHaveCount(1);
    await page.mouse.move(0, 0);
    await captureCard(page.locator(".voice-card-stack"), "cancelled-resent-to-luna");
    await source.click({ position: { x: 24, y: 12 } });
    await expect(source).toHaveCount(0, { timeout: 2000 });
    // The resend card itself is a countdown: it ignores the click and keeps its controls.
    const resend = status(page, "Resend to");
    await expect(resend.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await resend.getByRole("button", { name: "Cancel", exact: true }).click();
  } finally {
    stop();
  }
});
