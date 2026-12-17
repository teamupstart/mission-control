import { COPILOT_GREETING, COPILOT_STARTERS } from "../../src/shared/copilot-console.ts";
import { copilotRegion, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { expect, test } from "../fixtures/test.ts";

// The console's first run (Phase 3 of `docs/plans/copilot/`): before a person has said anything,
// the body is the static greeting, the privacy line and three starters; a starter is sent as the
// person's message and the fake Agent SDK's answer replaces the greeting with the conversation.

const capture = evidence("copilot-first-run");

test("the caret follows the composer when a slow transcript read swaps the body to the greeting", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1300, height: 860 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  // Until the transcript is read the body draws the conversation's box; a slow read makes the
  // open land there first, then the greeting replaces it.
  await page.route("**/api/sessions/*/transcript**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.continue();
  });

  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toBeVisible();
  await expect(console.getByRole("textbox", { name: "Message Copilot" })).toBeFocused();
});

test("the first run greets, and a starter chip sends a question the fake SDK answers", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1300, height: 860 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();

  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toBeVisible();
  // Read from the shipped profile: Daily wake on, a $10 spend cap.
  await expect(console.getByText(
    "Copilot reads Mission Control's own records, never the content of your sessions. It starts with Mission Control and checks in once a day, within a $10 cap per rolling 24 hours.",
    { exact: true },
  )).toBeVisible();
  const starters = console.getByRole("group", { name: "Starter questions" }).getByRole("button");
  await expect(starters).toHaveText([...COPILOT_STARTERS]);
  await expect(console.getByRole("textbox", { name: "Message Copilot" })).toBeFocused();
  await capture(page, "01-greeting");

  await starters.filter({ hasText: "What can you do?" }).click();
  await expect(console.getByText("Mock reply to: What can you do?")).toBeVisible({ timeout: 30_000 });
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toHaveCount(0);
  await capture(page, "02-starter-answered");

  // The greeting stays gone: the transcript now holds the person's own message.
  await page.reload();
  await expect(copilotRegion(page).getByText("Mock reply to: What can you do?")).toBeVisible();
  await expect(copilotRegion(page).getByText(COPILOT_GREETING, { exact: true })).toHaveCount(0);
});

test("a message that fails to send comes back to its box with a notice, and the greeting stays", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1300, height: 860 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();

  // The daemon refuses Copilot's messages until the spec lets them through.
  let refusing = true;
  await page.route(/\/api\/sessions\/[^/]+\/inject$/, async (route) => {
    if (refusing && route.request().method() === "POST") {
      await route.fulfill({ status: 503, json: { error: "Copilot is busy" } });
      return;
    }
    await route.fallback();
  });

  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  const box = console.getByRole("textbox", { name: "Message Copilot" });
  await box.fill("How do I add a repository?");
  await box.press("Enter");
  await expect(console.getByRole("status").filter({ hasText: "Copilot didn't get that message" })).toBeVisible();
  await expect(box).toHaveValue("How do I add a repository?");
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toBeVisible();

  // A starter that fails lands in the box too, so the person can send it again.
  await console.getByRole("button", { name: "Dismiss" }).click();
  await box.fill("");
  await console.getByRole("group", { name: "Starter questions" }).getByRole("button", { name: "What can you do?" }).click();
  await expect(console.getByRole("status").filter({ hasText: "Copilot didn't get that message" })).toBeVisible();
  await expect(box).toHaveValue("What can you do?");
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toBeVisible();

  // The palette's Ask Copilot says so as well, quoting the question back.
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("what is a workflow");
  await page.getByRole("option", { name: /Ask Copilot: what is a workflow/ }).click();
  await expect(console.getByRole("status").filter({ hasText: "Copilot couldn't take \"what is a workflow\"" })).toBeVisible();

  // Once the daemon takes messages again, the restored words send as they are.
  refusing = false;
  await console.getByRole("button", { name: "Dismiss" }).click();
  await console.getByRole("button", { name: "Send", exact: true }).click();
  await expect(console.getByText("Mock reply to: What can you do?")).toBeVisible({ timeout: 30_000 });
  await expect(console.getByText(COPILOT_GREETING, { exact: true })).toHaveCount(0);
  await capture(page, "03-send-recovered");
});
