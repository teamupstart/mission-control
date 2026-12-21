import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { CopilotLearnerView } from "../../src/shared/copilot.ts";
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

test("the menu's Restart explains why a busy Copilot cannot restart", async ({ dashboard: page, daemon }) => {
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const panel = copilotRegion(page);
  const box = panel.getByRole("textbox", { name: "Message Copilot" });
  await box.fill("E2E_HOLD_TURN_UNTIL_RELEASED");
  await box.press("Enter");
  const current = async () => (await daemonApi<Array<{ id: string; state: string }>>(daemon, "/api/sessions"))
    .find(session => session.id === live.sessionId);
  await expect.poll(async () => (await current())?.state).toBe("working");
  await panel.getByRole("button", { name: "Copilot menu" }).click();
  await page.getByRole("menu", { name: "Copilot" }).getByRole("menuitem", { name: "Restart" }).click();
  await expect(panel.getByText(/Wait for Copilot to finish its current turn before restarting/)).toBeVisible();
  expect((await current())?.state).toBe("working");
  expect((await daemonApi<{ runId: string }>(daemon, "/api/copilot/status")).runId).toBe(live.runId);
  await capture(panel, "busy-restart");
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
  await expect.poll(async () => (await daemonApi<Array<{ id: string }>>(daemon, "/api/sessions"))
    .some(session => session.id === live.sessionId), { timeout: 30_000 }).toBe(false);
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

// The second half of the same failure: connectors the operator's configuration marks always-load,
// so tool search defers none of them and the request still overflows. Before its first turn the
// preflight measures the request (`get_context_usage`), starts Copilot with Mission Control's
// tools only for that launch, and says why and what to change, in the console and on its page.
test.describe("with connectors that would not fit even with tool search", () => {
  test.use({ daemonEnv: { MC_E2E_NATIVE_CONNECTOR_TOOLS: "1500", MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD: "1" } });

  test("Copilot starts with Mission Control's tools only and its console and Residents page say which connectors and what to change", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const live = await startCopilot(daemon);
    await waitForCopilotIdle(daemon, live.sessionId);
    // The opening turn waited for the preflight, so no turn was refused and the loop runs on.
    const run = withDaemonDb(daemon, (db) => db.prepare("SELECT loop_state, pause_reason FROM resident_runs WHERE id = ?").get(live.runId)) as { loop_state: string; pause_reason: string | null };
    expect(run.pause_reason).toBeNull();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
    const console = copilotRegion(page);
    await console.getByRole("button", { name: "Half", exact: true }).click();

    // The banner: what happened, the three largest connectors by name, and the fix.
    const banner = console.getByRole("status", { name: "Connectors off" });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Copilot started with Mission Control's tools only: its connectors would not fit in the context window");
    await expect(banner).toContainText("claude.ai Datadog, claude.ai Vercel and claude.ai Slack are the largest");
    await expect(banner).toContainText("Under Residents → Copilot → MCP servers, choose Pinned at launch");
    await expect(banner).toContainText("then restart Copilot.");
    await expect(banner.getByRole("button", { name: "Open Copilot settings" })).toBeVisible();
    // The header says so too, which is all a Peek bar shows.
    const chip = console.locator("header.copilot-head").getByText("Connectors off", { exact: true });
    await expect(chip).toBeVisible();

    // Pixel layout: the banner spans the console's full inner width directly under its header,
    // above the conversation body, and neither its text nor its button spill out of it.
    const strip = console.locator(".copilot-bands");
    const [region, head, band, body, text, button, bands] = await Promise.all([
      console.boundingBox(),
      console.locator("header.copilot-head").boundingBox(),
      banner.boundingBox(),
      console.locator(".copilot-body").boundingBox(),
      banner.locator(".copilot-context-text").boundingBox(),
      banner.getByRole("button", { name: "Open Copilot settings" }).boundingBox(),
      strip.boundingBox(),
    ]);
    if (!region || !head || !band || !body || !text || !button || !bands) throw new Error("the console's parts were not laid out");
    // The strip of bands spans the console; the banner spans the strip's inner width, which a
    // scrollbar narrows when the strip holds more than its share of the console.
    expect(Math.abs(bands.x - region.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(bands.width - region.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(band.x - region.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(band.width - await strip.evaluate((node) => node.clientWidth))).toBeLessThanOrEqual(1);
    expect(Math.abs(band.y - (head.y + head.height))).toBeLessThanOrEqual(1);
    expect(bands.height).toBeLessThanOrEqual(Math.min(region.height * 0.45, region.height - 190) + 1);
    // The next band (a waiting tip card, or else the conversation) starts at its bottom edge.
    const gap = await banner.evaluate((node) => {
      // A waiting tip card in the same strip, or else the conversation after the strip.
      const next = node.nextElementSibling ?? node.parentElement?.nextElementSibling ?? null;
      return next ? next.getBoundingClientRect().top - node.getBoundingClientRect().bottom : null;
    });
    expect(gap).not.toBeNull();
    expect(Math.abs(gap!)).toBeLessThanOrEqual(1);
    expect(body.y).toBeGreaterThanOrEqual(bands.y + bands.height - 1);
    for (const inner of [text, button]) {
      expect(inner.x).toBeGreaterThanOrEqual(band.x + 13);
      expect(inner.x + inner.width).toBeLessThanOrEqual(band.x + band.width - 13);
      expect(inner.y + inner.height).toBeLessThanOrEqual(band.y + band.height - 9);
    }
    expect(await banner.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await capture(console, "06-connectors-off-banner");

    // Copilot still answers, on Mission Control's tools, and nothing says "Prompt is too long".
    const box = console.getByRole("textbox", { name: "Message Copilot" });
    await box.fill("How do I turn off Copilot's daily wake?");
    await box.press("Enter");
    await expect(console.getByText("Mock reply to: How do I turn off Copilot's daily wake?")).toBeVisible({ timeout: 30_000 });
    await expect(console.getByText(/Prompt is too long/)).toHaveCount(0);
    await expect(banner).toBeVisible();

    // Its Residents page section says the same, under the line on what Mission Control is doing.
    await banner.getByRole("button", { name: "Open Copilot settings" }).click();
    const editor = page.getByRole("region", { name: "Resident profile Copilot" });
    await expect(editor.getByRole("status").filter({ hasText: /^Running with Mission Control's tools only, for this run\./ })).toBeVisible();
    const notice = editor.getByRole("alert").filter({ hasText: "Connectors off" });
    await expect(notice).toContainText("claude.ai Datadog, claude.ai Vercel and claude.ai Slack are the largest");
    await capture(page, "07-residents-page-connectors-off");
  });
});

// The two notices together: Copilot started without its connectors, and then one of its turns was
// refused as too long. Both explanations stand side by side; a turn that fits clears only the
// turn's, because Copilot is still running without its connectors.
test.describe("with connectors off and then a turn refused as too long", () => {
  const REFUSED = "Summarize every task you can see, in full.";
  test.use({ daemonEnv: { MC_E2E_NATIVE_CONNECTOR_TOOLS: "1500", MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD: "1", MC_E2E_REFUSE_PROMPT: REFUSED } });

  test("the console and Residents page show both notices, and a turn that fits clears only the turn's", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const live = await startCopilot(daemon);
    await waitForCopilotIdle(daemon, live.sessionId);
    // The first-dispatch tip waits too, so every band the console draws above the conversation
    // stands at once: the connectors banner, the tip card and, after the refusal, the turn notice.
    await expect.poll(async () => (await daemonApi<CopilotLearnerView>(daemon, "/api/copilot/learner"))
      .learner.tips.find((tip) => tip.ruleId === "first-dispatch")?.state ?? null, { timeout: 30_000 }).toBe("pending");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
    const console = copilotRegion(page);
    await console.getByRole("button", { name: "Half", exact: true }).click();
    const connectorsBanner = console.getByRole("status", { name: "Connectors off" });
    await expect(connectorsBanner).toBeVisible();

    // A refused turn: its explanation beside the message box, and the connectors banner stays.
    const box = console.getByRole("textbox", { name: "Message Copilot" });
    await box.fill(REFUSED);
    await box.press("Enter");
    const turnNotice = console.getByRole("alert").filter({ hasText: "Did not fit" });
    await expect(turnNotice).toContainText("This turn stopped: the request was about 1,080,117 tokens", { timeout: 30_000 });
    await expect(connectorsBanner).toBeVisible();
    await expect(connectorsBanner).toContainText("claude.ai Datadog, claude.ai Vercel and claude.ai Slack are the largest");
    // The header chip keeps naming the start's state, which outlasts the turn.
    await expect(console.locator("header.copilot-head").getByText("Connectors off", { exact: true })).toBeVisible();
    // The banner sits under the header and the turn notice by the message box: they never overlap.
    const composer = console.locator("textarea.transcript-input");
    const [region, strip, turn, box2] = await Promise.all([
      console.boundingBox(), console.locator(".copilot-bands").boundingBox(), turnNotice.boundingBox(), composer.boundingBox(),
    ]);
    if (!region || !strip || !turn || !box2) throw new Error("the notices or the message box were not laid out");
    expect(turn.y).toBeGreaterThanOrEqual(strip.y + strip.height - 1);
    // However many bands stand at once (the banner, a waiting tip card, the turn notice), the
    // message box stays inside the console and on screen, at a usable size.
    const viewport = page.viewportSize()!;
    await expect(composer).toBeVisible();
    await expect(composer).toBeInViewport({ ratio: 1 });
    // The tip card stands with both notices: in the capped strip, which scrolls to it, and the
    // message box stays where it is when it does.
    const tip = console.getByRole("region", { name: "Copilot tip" });
    await expect(tip).toContainText("You haven't dispatched a task yet.");
    await capture(console, "08-console-all-bands-at-rest");
    expect(await console.locator(".copilot-bands").evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await tip.scrollIntoViewIfNeeded();
    await expect(tip).toBeInViewport();
    await expect(connectorsBanner).toBeVisible();
    await expect(turnNotice).toBeInViewport({ ratio: 1 });
    await expect(composer).toBeInViewport({ ratio: 1 });
    expect((await composer.boundingBox())!.y).toBeCloseTo(box2.y, 0);
    expect(box2.y).toBeGreaterThanOrEqual(turn.y + turn.height - 1);
    expect(box2.y + box2.height).toBeLessThanOrEqual(Math.min(region.y + region.height, viewport.height) + 1);
    expect(box2.height).toBeGreaterThanOrEqual(36);
    expect(box2.width).toBeGreaterThanOrEqual(region.width / 2);
    await capture(console, "08-console-both-notices");

    // Folded to Peek, which draws neither notice in full, the header carries a chip for each:
    // the refused turn is never hidden behind Connectors off.
    await console.getByRole("button", { name: "Peek", exact: true }).click();
    const head = console.locator("header.copilot-head");
    await expect(head.getByText("Connectors off", { exact: true })).toBeVisible();
    await expect(head.getByText("Did not fit", { exact: true })).toBeVisible();
    await capture(console, "08-console-peek-both-chips");
    await console.getByRole("button", { name: "Half", exact: true }).click();
    await expect(turnNotice).toBeVisible();
    // The memory pane draws neither notice either, so it keeps a chip for each too.
    await console.getByRole("button", { name: "Copilot menu" }).click();
    await page.getByRole("menu", { name: "Copilot" }).getByRole("menuitem", { name: "What Copilot knows about you" }).click();
    await expect(console.getByRole("region", { name: "What Copilot knows about you" })).toBeVisible();
    await expect(head.getByText("Connectors off", { exact: true })).toBeVisible();
    await expect(head.getByText("Did not fit", { exact: true })).toBeVisible();
    await console.getByRole("button", { name: "Back to the conversation" }).click();
    await expect(turnNotice).toBeVisible();

    // Its Residents page section shows both too, the start's first.
    await page.goto(`${daemon.baseURL}/#/residents`);
    await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button").filter({ hasText: "Copilot" }).filter({ hasText: "system" }).click();
    const editor = page.getByRole("region", { name: "Resident profile Copilot" });
    const notices = editor.getByRole("alert");
    await expect(notices.filter({ hasText: "Connectors off" })).toContainText("claude.ai Datadog, claude.ai Vercel and claude.ai Slack are the largest");
    await expect(notices.filter({ hasText: "Did not fit" })).toContainText("This turn stopped: the request was about 1,080,117 tokens");
    await expect(notices.nth(0)).toContainText("Connectors off");
    await capture(page, "09-residents-page-both-notices");

    // A turn that fits clears the turn notice everywhere; the connectors notice stays.
    // The conversation is drawn now, so the next message goes through its own composer: sent
    // from the layout above, with every band still standing.
    await composer.fill("What can you do?");
    await composer.press("Enter");
    await expect(console.getByText("Mock reply to: What can you do?")).toBeVisible({ timeout: 30_000 });
    await expect(console.getByRole("alert").filter({ hasText: "Did not fit" })).toHaveCount(0);
    await expect(connectorsBanner).toBeVisible();
    await expect(notices.filter({ hasText: "Did not fit" })).toHaveCount(0);
    await expect(notices.filter({ hasText: "Connectors off" })).toBeVisible();
    await expect(editor.getByRole("status").filter({ hasText: /^Running with Mission Control's tools only, for this run\./ })).toBeVisible();
    await capture(page, "10-after-a-turn-that-fits");
  });
});
