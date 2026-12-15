import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

// The Copilot console (Phase 3 of `docs/plans/copilot/`): Shift+C opens it, a question goes
// through its composer and the fake Agent SDK's reply renders, the size buttons change its height
// and survive a reload, it docks left and falls back to the bottom in a narrow window, navigation
// keeps it open, and Esc closes it and puts focus back. No model tokens are spent.

const capture = evidence("copilot-console");

test("Shift+C opens Copilot's console, which answers, resizes, docks and stays open", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();

  // Closed: the tab sits on the bottom edge, and nothing else of the console is drawn.
  const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
  await expect(tab).toBeVisible();
  await expect(copilotRegion(page)).toHaveCount(0);

  // Shift+C from a focused control opens a region named Copilot with the caret in its composer.
  const dispatch = page.getByRole("button", { name: "Dispatch", exact: true });
  await dispatch.focus();
  await page.keyboard.press("Shift+C");
  const console = copilotRegion(page);
  await expect(console).toBeVisible();
  const firstBox = console.getByRole("textbox", { name: "Message Copilot" });
  await expect(firstBox).toBeFocused();

  // A question goes through the composer and the fake reply renders in the conversation.
  await firstBox.fill("Where do I change the theme?");
  await firstBox.press("Enter");
  await expect(console.getByText("Mock reply to: Where do I change the theme?")).toBeVisible({ timeout: 30_000 });
  // Now the console holds the conversation, whose own box asks Copilot.
  const reply = console.getByPlaceholder("Ask Copilot…");
  await expect(reply).toBeVisible();
  await capture(page, "01-half-with-reply");

  // The size buttons change the height, and the choice survives a reload.
  const sizes = console.getByRole("group", { name: "Console size" });
  await expect(sizes.getByRole("button", { name: "Half" })).toHaveAttribute("aria-pressed", "true");
  const halfHeight = (await console.boundingBox())!.height;
  await sizes.getByRole("button", { name: "Tall" }).click();
  await expect.poll(async () => (await console.boundingBox())!.height).toBeGreaterThan(halfHeight + 200);
  await capture(page, "02-tall");
  await page.reload();
  await expect(copilotRegion(page)).toBeVisible();
  await expect(copilotRegion(page).getByRole("group", { name: "Console size" }).getByRole("button", { name: "Tall" }))
    .toHaveAttribute("aria-pressed", "true");
  const tallHeight = (await copilotRegion(page).boundingBox())!.height;
  expect(tallHeight).toBeGreaterThan(900 * 0.7);

  // Peek folds it to a bar the page makes room for, still holding a composer.
  await copilotRegion(page).getByRole("button", { name: "Peek" }).click();
  await expect.poll(async () => Math.round((await copilotRegion(page).boundingBox())!.height)).toBe(44);
  await expect(copilotRegion(page).getByRole("textbox", { name: "Message Copilot" })).toBeVisible();
  // The bar reads the last line of Copilot's latest reply.
  await expect(copilotRegion(page).getByRole("button", { name: "Mock reply to: Where do I change the theme?" })).toBeVisible();
  await capture(page, "03-peek");
  await copilotRegion(page).getByRole("button", { name: "Half" }).click();

  // The grab handle is a separator that moves in 5% steps with the arrow keys.
  const grab = copilotRegion(page).getByRole("separator", { name: "Resize Copilot" });
  await expect(grab).toHaveAttribute("aria-valuenow", "40");
  await grab.focus();
  await page.keyboard.press("ArrowUp");
  await expect(grab).toHaveAttribute("aria-valuenow", "45");

  // Navigation keeps the console open.
  await page.evaluate(() => { window.location.hash = "#/library"; });
  await expect(page).toHaveURL(/#\/library/);
  await expect(copilotRegion(page)).toBeVisible();

  // Docked left it runs the window's height beside the page; a narrow window falls back.
  await copilotRegion(page).getByRole("button", { name: "Dock left" }).click();
  await expect.poll(async () => {
    const box = (await copilotRegion(page).boundingBox())!;
    return box.x === 0 && box.width === 380 && box.height > 700;
  }).toBe(true);
  await capture(page, "04-left-dock");
  await page.setViewportSize({ width: 860, height: 900 });
  await expect.poll(async () => {
    const box = (await copilotRegion(page).boundingBox())!;
    return box.width === 860;
  }).toBe(true);
  await expect(copilotRegion(page).getByRole("button", { name: "Dock left" })).toHaveCount(0);
  await page.setViewportSize({ width: 1400, height: 900 });
  await copilotRegion(page).getByRole("button", { name: "Dock bottom" }).click();

  // Esc closes it and puts focus back where it was when it opened.
  await page.evaluate(() => { window.location.hash = "#/fleet"; });
  await copilotRegion(page).getByRole("button", { name: "Close Copilot" }).click();
  await expect(copilotRegion(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Dispatch", exact: true }).focus();
  await page.keyboard.press("Shift+C");
  await expect(copilotRegion(page).getByPlaceholder("Ask Copilot…")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(copilotRegion(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeFocused();
});

test("a narrow window draws a full-width sheet with Peek and Tall only, chips in the menu", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.setViewportSize({ width: 700, height: 800 });
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console).toBeVisible();
  const sizes = console.getByRole("group", { name: "Console size" });
  await expect(sizes.getByRole("button")).toHaveText(["Peek", "Tall"]);
  await expect(sizes.getByRole("button", { name: "Tall" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await console.boundingBox())!.width).toBe(700);
  await console.getByRole("button", { name: "Copilot menu" }).click();
  await expect(page.getByRole("menu", { name: "Copilot" }).getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await capture(page, "05-narrow-sheet");
});

test("the menu's Restart restarts Copilot through the supervisor and shows it starting again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console.getByRole("textbox", { name: "Message Copilot" })).toBeVisible();

  // The state between the old run ending and the new one's session arriving can be brief, so the
  // page records every supervisor state title it draws rather than racing a poll against it.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { copilotStates: string[] }).copilotStates = seen;
    new MutationObserver(() => {
      for (const title of document.querySelectorAll(".copilot-state-title")) {
        const text = title.textContent ?? "";
        if (seen.at(-1) !== text) seen.push(text);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });

  await console.getByRole("button", { name: "Copilot menu" }).click();
  const restarted = page.waitForResponse((response) => response.url().endsWith("/api/copilot/restart")
    && response.request().method() === "POST");
  await page.getByRole("menu", { name: "Copilot" }).getByRole("menuitem", { name: "Restart" }).click();
  expect((await restarted).status()).toBe(200);

  // A new run replaces the old one, and the console says Copilot is starting until it is back.
  await expect.poll(() => withDaemonDb(daemon, (db) => (db.prepare(
    "SELECT id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state != 'failed'",
  ).get(COPILOT_PROFILE_ID) as { id: string } | undefined)?.id ?? null), { timeout: 60_000 }).not.toBe(live.runId);
  await expect.poll(() => page.evaluate(() => (window as unknown as { copilotStates: string[] }).copilotStates
    .some((title) => title === "Restarting" || title === "Starting")), { timeout: 30_000 }).toBe(true);
  await expect(console.getByRole("textbox", { name: "Message Copilot" })).toBeVisible({ timeout: 60_000 });
  await expect(console.locator(".copilot-state")).toHaveCount(0);
  const status = await daemonApi<{ runId: string | null; stoppedReason: string | null }>(daemon, "/api/copilot/status");
  expect(status.stoppedReason).toBeNull();
  expect(status.runId).not.toBe(live.runId);
});

// The reported failure: with many native connectors, Copilot's launch had removed tool search, so
// every connector definition went out on every request and each turn ended "Prompt is too long".
// The fake CLI models the account's 1,500 claude.ai connector tools and the real CLI's rule: a
// `--tools` list without ToolSearch sends every definition, over the 1,000,000-token limit.
test.describe("with a large native connector set", () => {
  test.use({ daemonEnv: { MC_E2E_NATIVE_CONNECTOR_TOOLS: "1500" } });

  test("Copilot's console answers a docs question instead of 'Prompt is too long'", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const live = await startCopilot(daemon);
    await waitForCopilotIdle(daemon, live.sessionId);
    await page.reload();
    await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
    const console = copilotRegion(page);
    const box = console.getByRole("textbox", { name: "Message Copilot" });
    await box.fill("How do I turn off Copilot's daily wake?");
    await box.press("Enter");
    await expect(console.getByText("Mock reply to: How do I turn off Copilot's daily wake?")).toBeVisible({ timeout: 30_000 });
    await expect(console.getByText(/Prompt is too long/)).toHaveCount(0);
    await capture(page, "05-large-connector-set-answers");
  });
});
