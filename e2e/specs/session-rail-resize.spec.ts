import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * The session rail beside an open session is resizable by mouse drag (and keyboard arrows),
 * across both the Console layout and the Board drill-in rail.
 *
 * No model tokens: agents come from `e2e/fixtures/fake-agents.ts`.
 */

const EVIDENCE = artifactsDir("session-rail-resize");

interface LiveSession {
  id: string;
  state: string;
  cwd: string | null;
}

async function sessions(daemon: DaemonHandle): Promise<LiveSession[]> {
  const response = await fetch(`${daemon.baseURL}/api/sessions`);
  if (!response.ok) throw new Error(`/api/sessions answered ${response.status}`);
  return (await response.json()) as LiveSession[];
}

async function savedRailWidth(daemon: DaemonHandle): Promise<number | null> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`);
  if (!response.ok) throw new Error(`/api/ui/config answered ${response.status}`);
  return ((await response.json()) as { config: { sessionRailWidth: number | null } }).config.sessionRailWidth;
}

async function dispatchIdleAgent(page: Page, daemon: DaemonHandle, goal: string): Promise<LiveSession> {
  const before = new Set((await sessions(daemon)).map((s) => s.id));
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let fresh: LiveSession | undefined;
  await expect.poll(async () => {
    fresh = (await sessions(daemon)).find((s) => !before.has(s.id) && s.state !== "exited");
    return fresh?.cwd ? fresh.state : "";
  }, { timeout: 60_000, message: `the dispatch for "${goal}" settled with a checkout` })
    .toBe("idle");
  return fresh!;
}

async function useUi(page: Page, daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(response.ok, `the daemon accepted ${JSON.stringify(patch)}`).toBe(true);
  await page.reload();
}

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/session-rail-resize/${name}.png`);
}

async function widthOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box, "the element is laid out").not.toBeNull();
  return box!.width;
}

async function dragBy(page: Page, divider: Locator, deltaX: number): Promise<void> {
  const box = await divider.boundingBox();
  expect(box, "the divider is laid out").not.toBeNull();
  const x = box!.x + box!.width / 2;
  const y = box!.y + box!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 10 });
  await page.mouse.up();
}

test("Console session rail drags wider and narrower, persists across reload and fold, supports keyboard and reset", async ({
  dashboard: page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await dispatchIdleAgent(page, daemon, "Long session title for verifying wider session rail layout");
  await dispatchIdleAgent(page, daemon, "Second session to prove divider arrows do not switch sessions");
  await useUi(page, daemon, { layout: "console", sessionRailFolded: false, sessionRailWidth: null });

  const rail = page.getByRole("navigation", { name: "Sessions", exact: true });
  const detail = page.locator(".console-detail");
  const divider = page.getByRole("separator", { name: "Resize session rail" });
  const title = page.locator(".console-detail .detail-title");

  await rail.locator(".rail-row").first().click();
  const initialTitle = ((await title.textContent()) ?? "").trim();
  await expect(divider).toBeVisible();

  // Hovering reveals the shared resize hint tooltip.
  const tooltip = page.locator(".tooltip");
  await divider.hover();
  await expect(tooltip).toHaveText(
    "Drag to resize. Use Left and Right arrows for precise adjustments. Double-click to reset.",
  );
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);

  const initialRail = await widthOf(rail);
  const initialDetail = await widthOf(detail);
  expect(await savedRailWidth(daemon)).toBeNull();

  // Drag wider by 120px: rail widens, detail narrows by the same amount.
  await dragBy(page, divider, 120);
  const wideRail = await widthOf(rail);
  const wideDetail = await widthOf(detail);
  expect(wideRail - initialRail).toBeGreaterThanOrEqual(118);
  expect(wideRail - initialRail).toBeLessThanOrEqual(122);
  expect(initialDetail - wideDetail).toBeGreaterThanOrEqual(118);
  await expect.poll(() => savedRailWidth(daemon)).toBe(Math.round(wideRail));
  await capture(page, "01-console-rail-wider");

  // Reload preserves the dragged width.
  await page.reload();
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(rail)).toBeCloseTo(wideRail, 0);
  await rail.locator(".rail-row").first().click();
  await expect(title).toHaveText(initialTitle);

  // Folding collapses to 40px and hides the divider; unfolding restores the dragged width.
  await page.keyboard.press("[");
  await expect(divider).toHaveCount(0);
  await expect.poll(() => widthOf(rail)).toBeLessThanOrEqual(41);
  await page.keyboard.press("[");
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(rail)).toBeCloseTo(wideRail, 0);

  // Drag narrower past the default down toward 220px.
  const dragNarrowDelta = 220 - wideRail;
  await dragBy(page, divider, dragNarrowDelta);
  const narrowRail = await widthOf(rail);
  const narrowDetail = await widthOf(detail);
  expect(narrowRail).toBeGreaterThanOrEqual(218);
  expect(narrowRail).toBeLessThanOrEqual(222);
  expect(narrowDetail).toBeGreaterThan(initialDetail);
  await expect.poll(() => savedRailWidth(daemon)).toBe(Math.round(narrowRail));
  await capture(page, "02-console-rail-narrower");

  // Keyboard resize on the divider adjusts by 16px (and 48px with Shift) without switching sessions.
  await divider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => widthOf(rail)).toBeCloseTo(narrowRail + 16, 0);
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => widthOf(rail)).toBeCloseTo(narrowRail + 64, 0);
  await expect(title).toHaveText(initialTitle);

  // Bounds clamp at the 200px floor on a wide viewport.
  await dragBy(page, divider, -400);
  await expect.poll(() => widthOf(rail)).toBeCloseTo(200, 0);

  // Double-click restores the default width and clears the persisted override.
  await divider.dblclick();
  await expect.poll(() => widthOf(rail)).toBeCloseTo(initialRail, 0);
  await expect.poll(() => savedRailWidth(daemon)).toBeNull();
});

test("Board drill-in session rail drags wider and narrower, shares width with Console, and respects detail floor", async ({
  dashboard: page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1512, height: 900 });
  await dispatchIdleAgent(page, daemon, "Board drill-in session with a long descriptive title");
  await useUi(page, daemon, {
    layout: "board",
    sessionRailFolded: false,
    sessionRailWidth: null,
    boardSidebarAllSessions: false,
  });

  // On the Board overview, no session rail divider exists.
  const divider = page.getByRole("separator", { name: "Resize session rail" });
  await expect(divider).toHaveCount(0);

  // Drill into the idle column.
  await page.locator(".board-col.tone-idle .tile-name").click();
  const columnRail = page.locator(".board-col.is-rail");
  const boardDetail = page.locator(".board-detail");
  const innerDetail = page.locator(".board-detail > .cdetail");
  await expect(divider).toBeVisible();
  // Wait for the drill-in morph to settle at the default 320px rail width.
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(320, 1);

  // Folding and unfolding with no saved width keeps the rail ref attached so the first
  // adjustment steps from the 320px default rather than jumping to the 200px minimum.
  await page.keyboard.press("[");
  await expect(divider).toHaveCount(0);
  await expect.poll(() => widthOf(columnRail)).toBeLessThanOrEqual(41);
  await page.keyboard.press("[");
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(320, 1);
  await divider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(336, 0);
  await divider.dblclick();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(320, 1);
  await expect.poll(() => savedRailWidth(daemon)).toBeNull();

  const initialRail = await widthOf(columnRail);
  const initialDetail = await widthOf(boardDetail);

  // Drag wider by 140px.
  await dragBy(page, divider, 140);
  const wideRail = await widthOf(columnRail);
  const wideDetail = await widthOf(boardDetail);
  const wideInner = await widthOf(innerDetail);
  expect(wideRail - initialRail).toBeGreaterThanOrEqual(138);
  expect(wideRail - initialRail).toBeLessThanOrEqual(142);
  expect(initialDetail - wideDetail).toBeGreaterThanOrEqual(138);
  // Inner detail matches the outer detail track (no 9px clipping or drift).
  expect(Math.abs(wideInner - wideDetail)).toBeLessThanOrEqual(1);
  await expect.poll(() => savedRailWidth(daemon)).toBe(Math.round(wideRail));
  await capture(page, "03-board-drill-in-wider");

  // Folding and unfolding with a saved width restores that width on the Board rail.
  await page.keyboard.press("[");
  await expect(divider).toHaveCount(0);
  await expect.poll(() => widthOf(columnRail)).toBeLessThanOrEqual(41);
  await page.keyboard.press("[");
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(wideRail, 0);

  // Leaving drill-in hides the divider; drilling back in restores the saved width.
  await page.getByRole("button", { name: "Back to the board" }).click();
  await expect(divider).toHaveCount(0);
  await page.locator(".board-col.tone-idle .tile-name").click();
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(wideRail, 0);

  // Drag narrower to ~230px.
  await dragBy(page, divider, 230 - wideRail);
  const narrowRail = await widthOf(columnRail);
  expect(narrowRail).toBeGreaterThanOrEqual(228);
  expect(narrowRail).toBeLessThanOrEqual(232);
  await capture(page, "04-board-drill-in-narrower");

  // Switching to "Show all sessions in sidebar" carries the same persisted width.
  await useUi(page, daemon, { boardSidebarAllSessions: true });
  await page.locator(".board-col.tone-idle .tile-name").click();
  const allSessionsRail = page.getByRole("navigation", { name: "Sessions", exact: true });
  await expect(divider).toBeVisible();
  await expect.poll(() => widthOf(allSessionsRail)).toBeCloseTo(narrowRail, 0);

  // Narrow viewport clamps the rendered width to preserve the 440px detail floor without
  // discarding a wider saved width once the viewport widens again.
  await useUi(page, daemon, { boardSidebarAllSessions: false, sessionRailWidth: 520 });
  await page.locator(".board-col.tone-idle .tile-name").click();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(520, 0);
  await page.setViewportSize({ width: 720, height: 900 });
  await expect.poll(() => widthOf(boardDetail)).toBeGreaterThanOrEqual(439);
  await expect.poll(() => widthOf(columnRail)).toBeLessThanOrEqual(281);
  // Attempting to widen against the narrow-viewport clamp must not overwrite the saved 520px.
  await divider.focus();
  await page.keyboard.press("ArrowRight");
  await dragBy(page, divider, 60);
  await page.setViewportSize({ width: 1512, height: 900 });
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(520, 0);
  expect(await savedRailWidth(daemon)).toBe(520);

  // Double-click resets back to 320px.
  await divider.dblclick();
  await expect.poll(() => widthOf(columnRail)).toBeCloseTo(320, 0);
  await expect.poll(() => savedRailWidth(daemon)).toBeNull();
});
