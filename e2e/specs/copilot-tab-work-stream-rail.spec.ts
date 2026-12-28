import type { Page } from "@playwright/test";
import { copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { expect, test } from "../fixtures/test.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { createWorkStream, enableWorkStreams } from "../fixtures/work-streams.ts";

// The closed Copilot console's tab is pinned to the window's bottom-left corner, where the Work
// streams rail and its flyout keep New stream and Manage. The buttons rise above the tab while it
// shows and drop back when it is gone. No model tokens are spent.

const capture = evidence("copilot-tab-work-stream-rail");
// Soft, so one run reports every window size and sidebar state that fails.
const check = expect.configure({ soft: true, timeout: 3_000 });

// The last is too short for every swatch: they scroll, and the foot stays put.
const WINDOWS = [[1400, 900], [1024, 640], [700, 800], [420, 700], [1024, 420]] as const;

type Sidebar = "collapsed" | "expanded";
const FOOT_BUTTONS: Record<Sidebar, string[]> = {
  collapsed: ["New work stream", "Manage work streams"],
  expanded: ["New stream", "Manage"],
};

async function showSidebar(page: Page, sidebar: Sidebar): Promise<void> {
  const flyout = page.locator(".lc-flyout");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect(flyout).toHaveCSS("opacity", "0");
  if (sidebar === "collapsed") return;
  // Focus opens the panel, and keeps it open wherever the pointer is.
  await page.locator(".lc-rail").getByRole("button", { name: "All streams", exact: true }).focus();
  await expect(flyout).toHaveCSS("opacity", "1");
}

/** The sidebar's foot buttons that a press would miss: something else, or nothing, is on top. */
function unreachable(page: Page, sidebar: Sidebar): Promise<string[]> {
  return page.evaluate(({ foot, names }) => {
    const buttons = [...document.querySelectorAll<HTMLElement>(`${foot} button`)];
    return names.filter((name) => {
      const button = buttons.find((candidate) => (candidate.ariaLabel ?? candidate.textContent) === name);
      if (!button) return true;
      const box = button.getBoundingClientRect();
      // Just inside each corner's rounding, and the middle.
      const points = [[4, 4], [box.width - 4, 4], [4, box.height - 4], [box.width - 4, box.height - 4], [box.width / 2, box.height / 2]];
      return !points.every(([x, y]) => button.contains(document.elementFromPoint(box.left + x!, box.top + y!)));
    });
  }, { foot: sidebar === "collapsed" ? ".lc-rail-foot" : ".lc-fly-foot", names: FOOT_BUTTONS[sidebar] });
}

/** How far the lowest foot button's bottom edge is above the sidebar's own bottom edge. */
function lift(page: Page, sidebar: Sidebar): Promise<number> {
  return page.evaluate((foot) => {
    const bottoms = [...document.querySelectorAll(`${foot} button`)].map((button) => button.getBoundingClientRect().bottom);
    return Math.round(document.querySelector(".lc-rail-shell")!.getBoundingClientRect().bottom - Math.max(...bottoms));
  }, sidebar === "collapsed" ? ".lc-rail-foot" : ".lc-fly-foot");
}

async function expectReachable(page: Page, state: string): Promise<void> {
  for (const sidebar of ["collapsed", "expanded"] as const) {
    await showSidebar(page, sidebar);
    await capture(page, `${state}-${sidebar}`);
    await check.poll(() => unreachable(page, sidebar), `${state}, ${sidebar}: covered buttons`).toEqual([]);
  }
  await showSidebar(page, "collapsed");
}

test("the Copilot tab never covers New stream and Manage in the Work streams sidebar", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enableWorkStreams(daemon.baseURL);
  // More streams than the collapsed rail draws, so it is as tall as it gets.
  for (let n = 1; n <= 9; n += 1) await createWorkStream(daemon.baseURL, `Stream ${n}`);
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
  const console = copilotRegion(page);
  await expect(tab).toBeVisible();
  await expect(page.getByRole("button", { name: "2 more open work streams" })).toBeVisible();

  await test.step("the tab with a new reply, at each window size", async () => {
    await daemonApi(daemon, `/api/sessions/${live.sessionId}/inject`, { text: "how do I add a repository?", buffer: true });
    await expect(tab).toContainText(/\d+ new repl(y|ies)/, { timeout: 30_000 });
    for (const [width, height] of WINDOWS) {
      await page.setViewportSize({ width, height });
      await expectReachable(page, `tab-reply-${width}x${height}`);
    }
    await page.setViewportSize({ width: 1400, height: 900 });
  });

  await test.step("a press reaches the buttons", async () => {
    await showSidebar(page, "expanded");
    await page.locator(".lc-fly-foot").getByRole("button", { name: "New stream" }).click({ timeout: 10_000 });
    const form = page.getByRole("dialog", { name: "New work stream" });
    await expect(form).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await showSidebar(page, "expanded");
    await page.locator(".lc-fly-foot").getByRole("button", { name: "Manage" }).click({ timeout: 10_000 });
    await expect(page).toHaveURL(/#\/work-streams/);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(tab).toBeVisible();
  });

  await test.step("with the console open the tab is gone and the buttons drop back", async () => {
    await tab.click();
    await expect(console).toBeVisible();
    await expect(tab).toHaveCount(0);
    await console.getByRole("button", { name: "Half", exact: true }).click();
    await expectReachable(page, "no-tab-half-1400x900");
    await console.getByRole("button", { name: "Peek", exact: true }).click();
    for (const [width, height] of WINDOWS) {
      await page.setViewportSize({ width, height });
      await expectReachable(page, `no-tab-peek-${width}x${height}`);
    }
    await page.setViewportSize({ width: 1400, height: 900 });
    await console.getByRole("button", { name: "Dock left" }).click();
    await expectReachable(page, "no-tab-left-1400x900");
    for (const sidebar of ["collapsed", "expanded"] as const) {
      await showSidebar(page, sidebar);
      await check.poll(() => lift(page, sidebar), `${sidebar} without the tab`).toBeLessThanOrEqual(9);
    }
    await console.getByRole("button", { name: "Dock bottom" }).click();
    await console.getByRole("button", { name: "Close Copilot" }).click();
    await expect(tab).toBeVisible();
  });

  await test.step("the tab with every reply read", async () => {
    await expect(tab).not.toContainText("new");
    await expectReachable(page, "tab-read-1400x900");
  });

  await test.step("the tab above the voice status line", async () => {
    await setupCards(page, daemon);
    await expect(page.locator(".app > .vi-status-line")).toBeVisible();
    await expectReachable(page, "tab-voice-line-1400x900");
  });
});
