import type { Page } from "@playwright/test";
import { copilotRegion, evidence, startCopilot } from "../fixtures/copilot.ts";
import { expect, test } from "../fixtures/test.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { createWorkStream, enableWorkStreams } from "../fixtures/work-streams.ts";

// Issue #2622: the bottom-docked Copilot used to float over the page, hiding its scrollbar and its
// last rows. At every size the page now ends at the console's top edge. No model tokens are spent.

const capture = evidence("copilot-page-room");

/** How far the settings page and its rail reach below the console's top edge. */
async function overlap(page: Page): Promise<{ page: number; rail: number }> {
  const top = (await copilotRegion(page).boundingBox())!.y;
  const bottom = async (selector: string): Promise<number> => {
    const box = (await page.locator(selector).boundingBox())!;
    return Math.max(0, Math.round(box.y + box.height - top));
  };
  return { page: await bottom("main.settings-page"), rail: await bottom(".settings-rail") };
}

test("Feature flags stays scrollable to the end above a bottom-docked Copilot", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await startCopilot(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  const sizes = console.getByRole("group", { name: "Console size" });
  // The last thing on the page: the disclosure under the list.
  const last = page.getByRole("button", { name: /Advanced/ });

  for (const size of ["Half", "Tall", "Peek"]) {
    await sizes.getByRole("button", { name: size, exact: true }).click();
    await expect(sizes.getByRole("button", { name: size, exact: true })).toHaveAttribute("aria-pressed", "true");
    await last.scrollIntoViewIfNeeded();
    await expect.poll(() => overlap(page)).toEqual({ page: 0, rail: 0 });
    // A trial click fails if anything, the console included, is on top of the control.
    await last.click({ trial: true });
    await capture(page, `01-${size.toLowerCase()}`);
  }

  // Closing gives the page its full height back.
  await console.getByRole("button", { name: "Close Copilot" }).click();
  await expect.poll(async () => {
    const box = (await page.locator("main.settings-page").boundingBox())!;
    return Math.round(box.y + box.height);
  }).toBe(900);
});

test("the voice status line stays on the bottom edge, under the console", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setupCards(page, daemon);
  await startCopilot(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  await expect(copilotRegion(page)).toBeVisible();

  const statusLine = page.locator(".app > .vi-status-line");
  const onBottomEdge = (): Promise<void> => expect.poll(async () => {
    const line = (await statusLine.boundingBox())!;
    const dock = (await copilotRegion(page).boundingBox())!;
    return { lineBottom: Math.round(line.y + line.height), gap: Math.round(line.y - (dock.y + dock.height)) };
  }).toEqual({ lineBottom: 900, gap: 0 });
  await expect.poll(() => overlap(page)).toEqual({ page: 0, rail: 0 });
  await onBottomEdge();
  await capture(page, "02-voice-status-line");

  // The Fleet's empty state is shorter than the room left, and the line must not follow it up.
  await page.evaluate(() => { window.location.hash = "#/fleet"; });
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  const sizes = copilotRegion(page).getByRole("group", { name: "Console size" });
  for (const size of ["Half", "Tall"]) {
    await sizes.getByRole("button", { name: size, exact: true }).click();
    await onBottomEdge();
    await capture(page, `06-voice-fleet-empty-${size.toLowerCase()}`);
  }

  // A Work streams list longer than the room left: the page, not the reserved room, gives way.
  await enableWorkStreams(daemon.baseURL);
  for (let n = 1; n <= 12; n += 1) await createWorkStream(daemon.baseURL, `Stream ${n}`);
  await page.evaluate(() => { window.location.hash = "#/work-streams"; });
  await expect(page.getByText("Stream 12", { exact: true }).first()).toBeAttached();
  await sizes.getByRole("button", { name: "Half", exact: true }).click();
  await expect.poll(async () => {
    const box = (await page.locator(".ws-page").boundingBox())!;
    const dock = (await copilotRegion(page).boundingBox())!;
    return Math.max(0, Math.round(box.y + box.height - dock.y));
  }).toBe(0);
  await onBottomEdge();
});

/** Whatever of the shell reaches under the console, or spills with no scrollbar to reach it. */
function hidden(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const dockTop = document.querySelector(".copilot-console")!.getBoundingClientRect().top;
    return [...document.querySelector("div.app")!.children]
      .filter((child) => !child.matches(".copilot-console, .vi-floating, .sr-only"))
      .filter((child) => getComputedStyle(child).position !== "fixed")
      .filter((child) => child.getBoundingClientRect().bottom > dockTop + 1
        || (getComputedStyle(child).overflowY === "visible" && child.scrollHeight > child.clientHeight + 1))
      .map((child) => child.className);
  });
}

test("every page ends above a bottom-docked Copilot, at every size", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await startCopilot(daemon);
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  const sizes = console.getByRole("group", { name: "Console size" });
  const pages = ["#/fleet", "#/library", "#/library/personas", "#/library/workflows", "#/runs", "#/scouts",
    "#/residents", "#/settings/display", "#/settings/task-sources"];

  for (const hash of pages) {
    await page.evaluate((next) => { window.location.hash = next; }, hash);
    await expect(page).toHaveURL(new RegExp(hash));
    for (const size of ["Half", "Tall", "Peek"]) {
      await sizes.getByRole("button", { name: size, exact: true }).click();
      await expect.poll(() => hidden(page), `${hash} at ${size}`).toEqual([]);
      if (hash === "#/fleet" && size === "Tall") await capture(page, "03-fleet-tall");
      if (hash === "#/library/workflows" && size === "Half") await capture(page, "04-workflows-half");
      if (hash === "#/runs" && size === "Half") await capture(page, "05-runs-half");
    }
    // A dragged height is neither button's: one 5% step up from Half.
    await sizes.getByRole("button", { name: "Half", exact: true }).click();
    await console.getByRole("separator", { name: "Resize Copilot" }).press("ArrowUp");
    await expect.poll(() => hidden(page), `${hash} dragged`).toEqual([]);
  }
});
