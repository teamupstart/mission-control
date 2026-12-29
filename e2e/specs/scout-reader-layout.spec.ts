import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { validReportHtml, writeScoutBundle } from "../../test/helpers/archive-fixture.ts";

/**
 * What is at stake: the header and prompt above a scout report must not crowd out the report.
 * With the `scout-reader-layout` preview on, a reader can drag the boundary under the prompt, or
 * fold everything above the report away and get it back, by pointer or keyboard, and the choice
 * is still there after a reload. Off, the reader is what it was.
 *
 * Real daemon, real routes, real built dashboard, real bundles on disk. No agent runs.
 */

test.use({ daemonEnv: { MISSION_SCOUT_RECONCILE_MS: "200" } });

const EVIDENCE = artifactsDir("scout-reader-layout");
const LONG_TITLE = "Why the reconnect path drops its grant";
const SHORT_TITLE = "Older one line scout";

const LINES = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the original dispatch request.`);
const REPORT = validReportHtml(
  Array.from({ length: 24 }, (_, i) => `Finding ${i + 1}: the resume path never replayed the grant.`)
    .join("</p><p>"),
);

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/scout-reader-layout/${name}.png`);
}

async function setFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "scout-reader-layout", enabled }),
  });
  expect(res.ok, `PUT /api/feature-flags answered ${res.status}`).toBe(true);
}

async function saved(daemon: DaemonHandle): Promise<{ scoutPromptHeight: number | null; scoutHeaderCollapsed: boolean }> {
  const res = await fetch(`${daemon.baseURL}/api/ui/config`);
  return ((await res.json()) as { config: { scoutPromptHeight: number | null; scoutHeaderCollapsed: boolean } }).config;
}

const height = (locator: Locator) => locator.evaluate((el) => Math.round(el.getBoundingClientRect().height));
const top = (locator: Locator) => locator.evaluate((el) => Math.round(el.getBoundingClientRect().top));

async function seed(daemon: DaemonHandle): Promise<void> {
  writeScoutBundle(join(daemon.home, "scouts"), {
    title: SHORT_TITLE,
    createdAt: "2026-08-12T18:42:11.000Z",
    completedAt: "2026-08-12T18:50:03.000Z",
    prompts: { entries: [{ kind: "initial", text: "One short request.", at: null }], truncated: false },
  });
  writeScoutBundle(join(daemon.home, "scouts"), {
    title: LONG_TITLE,
    createdAt: "2026-08-13T18:42:11.000Z",
    completedAt: "2026-08-13T18:50:03.000Z",
    reportHtml: REPORT,
    prompts: {
      entries: [
        { kind: "initial", text: LINES.join("\n"), at: null },
        { kind: "follow_up", text: "Also compare the terminal path.", at: "2026-08-14T15:18:00.000Z" },
      ],
      truncated: false,
    },
  });
  await expect
    .poll(async () => {
      const res = await fetch(`${daemon.baseURL}/api/archives`);
      return ((await res.json()) as { archives: unknown[] }).archives.length;
    }, { timeout: 20_000 })
    .toBe(2);
}

test("the prompt divider and full reader view give the report room, by pointer and keyboard", async ({
  dashboard: page,
  daemon,
}) => {
  await seed(daemon);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: /^Scouts/ }).click();

  const reader = page.getByRole("region", { name: "Scout report" });
  const prompt = reader.getByRole("region", { name: "Prompt trail" });
  const frame = page.locator('iframe[title^="Report"]');
  const divider = reader.getByRole("separator", { name: "Resize prompt text" });
  const fullReader = reader.getByRole("button", { name: "Full reader" });
  const showPrompt = reader.getByRole("button", { name: "Show prompt" });
  await expect(reader.getByRole("heading", { level: 1, name: LONG_TITLE })).toBeVisible();
  await expect(prompt).toBeVisible();
  await expect(frame).toBeVisible();

  // Off, the default: neither control, and the reader's own cap on the prompt.
  await expect(fullReader).toHaveCount(0);
  await expect(divider).toHaveCount(0);
  const defaultPrompt = await height(prompt);
  const defaultFrameTop = await top(frame);
  await capture(page, "01-before");

  // On, live in the open window.
  await setFlag(daemon, true);
  await expect(fullReader).toBeVisible();
  await expect(divider).toBeVisible();
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  expect(await height(prompt), "turning the preview on moves nothing until someone asks").toBe(defaultPrompt);
  expect(await top(frame), "and the new controls cost the report no room").toBeLessThanOrEqual(defaultFrameTop + 1);
  await capture(page, "02-after-default");

  // Drag down: the prompt takes what the pointer gave it and the report gives that up.
  const frameBefore = await height(frame);
  const box = (await divider.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 140, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => height(prompt)).toBe(defaultPrompt + 140);
  expect(await height(frame)).toBeLessThan(frameBefore);
  await expect.poll(async () => (await saved(daemon)).scoutPromptHeight).toBe(defaultPrompt + 140);
  // The text scrolls inside the room it was given.
  expect(await prompt.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await capture(page, "03-after-divider-dragged");

  // Drag back up across the report's iframe side and past the top: the floor holds.
  const lower = (await divider.boundingBox())!;
  await page.mouse.move(x, lower.y + lower.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, 0, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => height(prompt)).toBe(48);
  await expect.poll(async () => (await saved(daemon)).scoutPromptHeight).toBe(48);

  // The keyboard: Down and Up step, Shift steps further, End and Home are the bounds. The address
  // names the open report and a walk writes it at once, so it shows whether an arrow leaked.
  const openReport = () => page.evaluate(() => window.location.hash);
  const longReport = await openReport();
  await divider.focus();
  await page.keyboard.press("ArrowDown");
  expect(await openReport(), "Down on the divider does not walk to the older report").toBe(longReport);
  await expect.poll(() => height(prompt)).toBe(64);
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(() => height(prompt)).toBe(112);
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => height(prompt)).toBe(96);
  await expect(divider).toHaveAttribute("aria-valuenow", "96");
  await page.keyboard.press("End");
  await expect.poll(async () => height(prompt)).toBeGreaterThan(300);
  expect(await height(frame), "the report keeps a readable slice").toBeGreaterThanOrEqual(190);
  await page.keyboard.press("Home");
  await expect.poll(() => height(prompt)).toBe(48);
  await expect(divider, "stepping the divider never walks the archive").toBeFocused();
  expect(await openReport()).toBe(longReport);
  await expect(reader.getByRole("heading", { level: 1, name: LONG_TITLE })).toBeVisible();

  // Arrows in the focused trail scroll it rather than opening the next report.
  await prompt.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => prompt.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(reader.getByRole("heading", { level: 1, name: LONG_TITLE })).toBeVisible();

  // Double-click returns to the reader's own cap.
  await divider.dblclick();
  await expect.poll(() => height(prompt)).toBe(defaultPrompt);
  await expect.poll(async () => (await saved(daemon)).scoutPromptHeight).toBeNull();

  // Full reader view: one row above the report, with the way back in it.
  const expandedFrame = await height(frame);
  await fullReader.click();
  await expect(showPrompt).toBeVisible();
  await expect(showPrompt, "the keyboard stays on the toggle").toBeFocused();
  await expect(prompt).toHaveCount(0);
  await expect(divider).toHaveCount(0);
  await expect(reader.getByRole("button", { name: "Delete scout" })).toHaveCount(0);
  await expect(reader.getByRole("heading", { level: 1, name: LONG_TITLE })).toBeVisible();
  await expect.poll(() => height(frame)).toBeGreaterThan(expandedFrame + 200);
  await expect.poll(async () => (await saved(daemon)).scoutHeaderCollapsed).toBe(true);
  await capture(page, "04-after-full-reader");

  // It holds while the arrows walk the archive, and across a reload.
  await page.keyboard.press("ArrowDown");
  await expect(reader.getByRole("heading", { level: 1, name: SHORT_TITLE })).toBeVisible();
  await expect(showPrompt).toBeVisible();
  await page.keyboard.press("ArrowUp");
  await expect(reader.getByRole("heading", { level: 1, name: LONG_TITLE })).toBeVisible();
  await page.reload();
  await expect(showPrompt).toBeVisible();
  await expect(prompt).toHaveCount(0);

  // Renaming brings the header back to hold the editor, and hands the room back after.
  await page.keyboard.press("Shift+R");
  await expect(reader.getByLabel("Rename scout")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reader.getByLabel("Rename scout")).toHaveCount(0);
  await expect(showPrompt).toBeVisible();

  // Enter on the button, then the shortcut, both ways.
  await showPrompt.press("Enter");
  await expect(prompt).toBeVisible();
  await expect(fullReader).toBeFocused();
  await page.keyboard.press("]");
  await expect(showPrompt).toBeVisible();
  await page.keyboard.press("]");
  await expect(prompt).toBeVisible();

  // A request that already fits has nothing to grow into, and saves nothing.
  await page.keyboard.press("ArrowDown");
  await expect(reader.getByRole("heading", { level: 1, name: SHORT_TITLE })).toBeVisible();
  const shortReport = await openReport();
  expect(shortReport, "an arrow outside the divider still walks the archive").not.toBe(longReport);
  const short = await height(prompt);
  await divider.focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowDown");
  expect(await height(prompt)).toBe(short);
  expect((await saved(daemon)).scoutPromptHeight).toBeNull();
  // There is a newer report above this one for a leaked Up to open.
  await page.keyboard.press("ArrowUp");
  expect(await openReport(), "Up on the divider does not walk to the newer report").toBe(shortReport);
  await expect(divider).toBeFocused();

  // Off again while folded: the header comes back, and the controls leave.
  await fullReader.click();
  await expect(showPrompt).toBeVisible();
  await setFlag(daemon, false);
  await expect(prompt).toBeVisible();
  await expect(showPrompt).toHaveCount(0);
  await expect(fullReader).toHaveCount(0);
  await expect(divider).toHaveCount(0);
  await page.keyboard.press("]");
  await expect(prompt).toBeVisible();
});
