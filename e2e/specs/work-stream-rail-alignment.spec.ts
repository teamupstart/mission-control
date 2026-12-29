import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { WORK_STREAM_COLORS } from "../../src/shared/work-stream.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  setLayout,
  setSkin,
} from "../fixtures/work-streams.ts";

const EVIDENCE_DIR = artifactsDir("work-stream-rail-alignment");

interface MeasuredRow {
  key: string;
  top: number;
  bottom: number;
  height: number;
  cx: number;
  cy: number;
}

async function closeFlyout(page: Page, rail: Locator): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 120);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "0");
}

async function measureRailItems(page: Page): Promise<MeasuredRow[]> {
  return page.evaluate(() => {
    const btns = [...document.querySelectorAll<HTMLButtonElement>(".lc-rail-main .lc-rail-btn")]
      .filter((btn) => !btn.classList.contains("lc-rail-more"));
    return btns.map((btn) => {
      const r = btn.getBoundingClientRect();
      const rawLabel = btn.getAttribute("aria-label") ?? "";
      const key = rawLabel === "Default work stream" ? "Default" : rawLabel;
      return {
        key,
        top: r.top,
        bottom: r.bottom,
        height: r.height,
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2,
      };
    });
  });
}

async function measureFlyoutRows(page: Page): Promise<Map<string, MeasuredRow>> {
  const entries = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLButtonElement>(".lc-fly-list .lc-fly-row")];
    return rows.map((row) => {
      const r = row.getBoundingClientRect();
      const key = row.querySelector(".lc-fly-name")?.textContent?.trim() ?? "";
      return [
        key,
        {
          key,
          top: r.top,
          bottom: r.bottom,
          height: r.height,
          cx: r.left + r.width / 2,
          cy: r.top + r.height / 2,
        },
      ] as const;
    });
  });
  return new Map(entries);
}

async function hitFlyoutRowName(page: Page, x: number, y: number): Promise<string | null> {
  return page.evaluate(({ px, py }) => {
    const hit = document.elementFromPoint(px, py);
    const row = hit?.closest(".lc-fly-row");
    return row?.querySelector(".lc-fly-name")?.textContent?.trim() ?? null;
  }, { px: x, py: y });
}

async function captureRailFrame(page: Page, filename: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({
    path: `${EVIDENCE_DIR}${filename}`,
    clip: { x: 0, y: 0, width: 420, height: 560 },
    animations: "disabled",
  });
}

test("hovering any collapsed work stream rail item aligns its expanded flyout row and selects it on click without moving the pointer", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");
  await setSkin(daemon.baseURL, "orca-dark");

  const streams = [];
  for (let i = 1; i <= 10; i += 1) {
    const color = WORK_STREAM_COLORS[(i - 1) % WORK_STREAM_COLORS.length]!;
    streams.push(await createWorkStream(daemon.baseURL, `Stream ${i}`, color));
  }

  // Trigger a live permission ask in Stream 2 so a needs-you pill renders on the flyout row
  // and verifies that attention badges do not change row height or shift lower rows.
  const askTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Alignment pill check",
    intent: "Alignment pill check",
    workStreamId: streams[1]!.id,
    backlog: false,
  });

  let askSessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
    }>;
    const hit = sessions.find((s) => s.task?.id === askTask.id && s.state === "idle");
    if (hit) askSessionId = hit.id;
    return askSessionId.length > 0;
  }, { timeout: 25_000 }).toBe(true);

  const askRes = await fetch(
    `${daemon.baseURL}/api/sessions/${encodeURIComponent(askSessionId)}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "ask permission to run the suite",
        submit: true,
        origin: "human",
      }),
    },
  );
  expect(askRes.ok).toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const rail = page.getByRole("navigation", { name: "Work streams switcher" });
  await expect(rail).toBeVisible();
  await expect(rail.locator(".lc-rail-main .lc-rail-btn")).toHaveCount(10); // All, Default, 7 streams, +3
  // Wait for the attention badge to appear on Stream 2 before measuring.
  await expect(rail.locator(".lc-flyout .pill-att").first()).toContainText("1 ask", {
    timeout: 20_000,
  });

  await closeFlyout(page, rail);
  await captureRailFrame(page, "after-collapsed-rail.png");

  // 1. Standard (All active, 10 open streams -> 7 shown on rail): every visible rail item aligns
  //    with its expanded row and clicking without moving the mouse selects that exact item.
  const initialRailItems = await measureRailItems(page);
  expect(initialRailItems.map((i) => i.key)).toEqual([
    "All streams",
    "Default",
    "Stream 1",
    "Stream 2",
    "Stream 3",
    "Stream 4",
    "Stream 5",
    "Stream 6",
    "Stream 7",
  ]);

  // Hover Stream 2, verify every visible item's vertical alignment in one pass, and capture evidence.
  const stream2Rail = initialRailItems.find((i) => i.key === "Stream 2")!;
  await page.mouse.move(stream2Rail.cx, stream2Rail.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  await expect(rail.getByText("Work streams")).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search work streams" })).toBeVisible();

  const initialFlyoutRows = await measureFlyoutRows(page);
  for (const item of initialRailItems) {
    const flyRow = initialFlyoutRows.get(item.key);
    expect(flyRow, `expanded row for ${item.key}`).toBeDefined();
    expect(Math.abs(flyRow!.top - item.top), `${item.key} top alignment`).toBeLessThanOrEqual(1);
    expect(
      Math.abs(flyRow!.height - item.height),
      `${item.key} height alignment`,
    ).toBeLessThanOrEqual(1);
    expect(
      await hitFlyoutRowName(page, item.cx, item.cy),
      `pointer at ${item.key} swatch hits ${item.key} flyout row`,
    ).toBe(item.key);
  }
  await captureRailFrame(page, "after-hover-stream2.png");

  // Click at Stream 2's collapsed swatch coordinates WITHOUT moving the mouse.
  await page.mouse.click(stream2Rail.cx, stream2Rail.cy);
  await expect(page).toHaveURL(new RegExp(`stream=${streams[1]!.id}$`));
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "0");

  // Also test clicking Default and All streams directly from their collapsed swatch coordinates.
  await closeFlyout(page, rail);
  const defaultRail = (await measureRailItems(page)).find((i) => i.key === "Default")!;
  await page.mouse.move(defaultRail.cx, defaultRail.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  await page.mouse.click(defaultRail.cx, defaultRail.cy);
  await expect(page).toHaveURL(/stream=default$/);

  await closeFlyout(page, rail);
  const allRail = (await measureRailItems(page)).find((i) => i.key === "All streams")!;
  await page.mouse.move(allRail.cx, allRail.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  await page.mouse.click(allRail.cx, allRail.cy);
  await expect(page).toHaveURL(/#\/fleet$/);

  // 2. Search box stays available and clears stale query when flyout closes.
  await closeFlyout(page, rail);
  const searchTrigger = rail.getByRole("button", { name: "Open work stream search" });
  const searchBtnBox = await searchTrigger.boundingBox();
  expect(searchBtnBox).not.toBeNull();
  await page.mouse.move(
    searchBtnBox!.x + searchBtnBox!.width / 2,
    searchBtnBox!.y + searchBtnBox!.height / 2,
  );
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  const searchInput = page.getByRole("searchbox", { name: "Search work streams" });
  const searchBox = await searchInput.boundingBox();
  expect(searchBox).not.toBeNull();
  expect(Math.abs(searchBox!.y + searchBox!.height / 2 - (searchBtnBox!.y + searchBtnBox!.height / 2))).toBeLessThanOrEqual(2);
  await searchInput.fill("Stream 9");
  await expect(rail.locator(".lc-fly-list .lc-fly-row")).toHaveCount(1);
  await rail.locator(".lc-flyout").getByRole("button", { name: /Stream 9/ }).click();
  await expect(page).toHaveURL(new RegExp(`stream=${streams[8]!.id}$`));

  // 3. Over-cap swapped active stream: Stream 9 is now pinned into slot 7 on the collapsed rail.
  //    Closing cleared the search query, and hovering Stream 9 aligns with Stream 9 (not Stream 6/7).
  await closeFlyout(page, rail);
  const swappedRailItems = await measureRailItems(page);
  expect(swappedRailItems.map((i) => i.key)).toEqual([
    "All streams",
    "Default",
    "Stream 1",
    "Stream 2",
    "Stream 3",
    "Stream 4",
    "Stream 5",
    "Stream 6",
    "Stream 9",
  ]);

  const stream9Rail = swappedRailItems.find((i) => i.key === "Stream 9")!;
  await page.mouse.move(stream9Rail.cx, stream9Rail.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  await expect(searchInput).toHaveValue("");
  // All 10 open streams remain available in the flyout (All + Default + 10 streams = 12 rows).
  await expect(rail.locator(".lc-fly-list .lc-fly-row")).toHaveCount(12);

  const swappedFlyoutRows = await measureFlyoutRows(page);
  for (const item of swappedRailItems) {
    const flyRow = swappedFlyoutRows.get(item.key);
    expect(flyRow, `expanded row for ${item.key} when Stream 9 is active`).toBeDefined();
    expect(
      Math.abs(flyRow!.top - item.top),
      `${item.key} top alignment with active Stream 9`,
    ).toBeLessThanOrEqual(1);
    expect(
      await hitFlyoutRowName(page, item.cx, item.cy),
      `pointer at ${item.key} swatch hits ${item.key} with active Stream 9`,
    ).toBe(item.key);
  }
  await captureRailFrame(page, "after-hover-stream9-overcap.png");

  // Click Stream 9 at its collapsed slot-7 coordinates without moving the mouse: keeps Stream 9
  // and dismisses the flyout.
  await page.mouse.click(stream9Rail.cx, stream9Rail.cy);
  await expect(page).toHaveURL(new RegExp(`stream=${streams[8]!.id}$`));
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "0");

  // 4. Short scrolled viewport: scrolling the collapsed rail syncs flyout scrollTop on hover.
  await page.setViewportSize({ width: 1024, height: 420 });
  await closeFlyout(page, rail);
  const scrolled = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(".lc-rail-main")!;
    main.scrollTop = 60;
    return main.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);

  const scrolledRailItems = await measureRailItems(page);
  const scrolledStream9 = scrolledRailItems.find((i) => i.key === "Stream 9")!;
  await page.mouse.move(scrolledStream9.cx, scrolledStream9.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
  const scrolledFlyoutRows = await measureFlyoutRows(page);
  expect(
    Math.abs(scrolledFlyoutRows.get("Stream 9")!.top - scrolledStream9.top),
    "Stream 9 aligns after scrolling collapsed rail in short window",
  ).toBeLessThanOrEqual(1);
  expect(await hitFlyoutRowName(page, scrolledStream9.cx, scrolledStream9.cy)).toBe("Stream 9");

  // 5. Scrolling the already-open flyout must NOT snap back to .lc-rail-main.scrollTop when
  //    focusin bubbles from pressing a scrolled row or focusing the search input.
  await closeFlyout(page, rail);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>(".lc-rail-main")!.scrollTop = 0;
  });
  const topAllItem = (await measureRailItems(page)).find((i) => i.key === "All streams")!;
  await page.mouse.move(topAllItem.cx, topAllItem.cy);
  await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");

  const scrolledFlyScrollTop = await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>(".lc-fly-list")!;
    list.scrollTop = list.scrollHeight;
    return list.scrollTop;
  });
  expect(scrolledFlyScrollTop).toBeGreaterThan(0);

  // Focusing the search input while the flyout is open and scrolled must preserve scrollTop.
  await searchInput.click();
  const scrollAfterSearchFocus = await page.evaluate(
    () => document.querySelector<HTMLElement>(".lc-fly-list")!.scrollTop,
  );
  expect(scrollAfterSearchFocus).toBe(scrolledFlyScrollTop);

  // Pressing a scrolled row (Stream 10) fires focusin on mousedown; scrollTop must stay put
  // between mousedown and mouseup so the click selects Stream 10.
  const stream10Row = (await measureFlyoutRows(page)).get("Stream 10")!;
  await page.mouse.move(stream10Row.cx, stream10Row.cy);
  await page.mouse.down();
  const scrollDuringMousedown = await page.evaluate(
    () => document.querySelector<HTMLElement>(".lc-fly-list")!.scrollTop,
  );
  expect(scrollDuringMousedown).toBe(scrolledFlyScrollTop);
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`stream=${streams[9]!.id}$`));

  // Capture Orca Light verification frame at standard desktop size.
  if (process.env.MC_E2E_EVIDENCE) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setSkin(daemon.baseURL, "orca-light");
    await page.goto(`${daemon.baseURL}/#/fleet?stream=${streams[8]!.id}`);
    await page.reload();
    await closeFlyout(page, rail);
    const lightStream9 = (await measureRailItems(page)).find((i) => i.key === "Stream 9")!;
    await page.mouse.move(lightStream9.cx, lightStream9.cy);
    await expect(rail.locator(".lc-flyout")).toHaveCSS("opacity", "1");
    await captureRailFrame(page, "after-hover-stream9-light.png");
  }
});
