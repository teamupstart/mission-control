import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { displayItemsShowing } from "../fixtures/display-items.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectDashboardReady, waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Orca restyle Phase 2 (Fleet Core Chrome): Topbar, Line Strip & Drawers, Console
 * Rail/Detail/Transcript/Composer, Board Lanes & Flat Tiles, and Files & Diff tabs.
 *
 * Drives the built dashboard against an isolated daemon with the fake Claude binary (zero
 * model tokens) across Orca Dark and Orca Light skins, asserting preserved accessible names
 * on icon-only controls, compact single-row chrome geometry, quiet rail selection, pill
 * detail tabs, 10px hairline composer with circular Send button, 2px top-accent Board lanes,
 * flat hairline session tiles, and clean Files/Diff surfaces.
 */

const EVIDENCE = artifactsDir("orca-fleet-chrome");

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/orca-fleet-chrome/${name}.png`);
}

async function setUiConfig(daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(response.ok, "daemon should accept ui config update").toBe(true);
}

async function dispatchFakeSession(page: Page, daemon: DaemonHandle, goal: string): Promise<void> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

async function waitForSessionCwd(daemon: DaemonHandle): Promise<string> {
  await expect
    .poll(async () => {
      const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as {
        cwd: string | null;
      }[];
      return sessions[0]?.cwd ?? null;
    }, { message: "dispatched session never reported a working directory" })
    .not.toBeNull();
  const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as {
    cwd: string | null;
  }[];
  return sessions[0]!.cwd!;
}

test("Topbar, Line Strip/Drawer, and Board lanes & flat tiles render cleanly in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Headless Chromium leaves Notification.permission unset on plain HTTP loopback; stub the
  // browser Notification constructor as granted so AlertBar's Desktop notifications toggle works.
  await page.addInitScript(() => {
    window.Notification = class {
      static permission = "granted";
      static requestPermission = async () => "granted";
      close(): void {}
    } as unknown as typeof Notification;
  });

  // Seed one queued backlog task so the Board Backlog column and Line Backlog drawer both populate.
  const seeded = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repoRoot: daemon.repo,
      title: "Tighten Fleet chrome spacing across skins",
      intent: "Verify flat hairline tiles and Orca lane headers in Dark and Light",
      backlog: true,
      enabled: false,
    }),
  });
  expect(seeded.ok, "daemon should accept backlog task").toBe(true);

  await setUiConfig(daemon, { skin: "orca-dark", layout: "board", lineDensity: "condensed" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expectDashboardReady(page);
  await dispatchFakeSession(page, daemon, "Polish Orca fleet core chrome");
  await waitForSessionCwd(daemon);

  // ---- Topbar: compact 36-40px single-row bar, flat 6px controls, preserved accessible names ----
  const topbar = page.locator("header.topbar");
  await expect(topbar).toBeVisible();
  const topbarMetrics = await topbar.evaluate((el) => {
    const cs = getComputedStyle(el);
    const pageSeg = el.querySelector<HTMLElement>(".page-seg");
    const filter = el.querySelector<HTMLElement>(".filter-box");
    const pulse = el.querySelector<HTMLElement>(".pulse");
    const dispatch = el.querySelector<HTMLElement>(".dispatch-btn");
    const topbarH = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-h"));
    return {
      height: el.getBoundingClientRect().height,
      topbarH,
      bg: cs.backgroundColor,
      pageSegRadius: pageSeg ? getComputedStyle(pageSeg).borderRadius : null,
      filterRadius: filter ? getComputedStyle(filter).borderRadius : null,
      pulseRadius: pulse ? getComputedStyle(pulse).borderRadius : null,
      dispatchRadius: dispatch ? getComputedStyle(dispatch).borderRadius : null,
      dispatchBg: dispatch ? getComputedStyle(dispatch).backgroundColor : null,
    };
  });
  expect(topbarMetrics.height).toBeGreaterThanOrEqual(36);
  expect(topbarMetrics.height).toBeLessThanOrEqual(40);
  expect(topbarMetrics.topbarH).toBeGreaterThanOrEqual(36);
  expect(topbarMetrics.topbarH).toBeLessThanOrEqual(40);
  expect(Math.abs(topbarMetrics.topbarH - topbarMetrics.height)).toBeLessThanOrEqual(1);
  expect(topbarMetrics.bg).toBe("rgb(34, 34, 34)");
  expect(topbarMetrics.pageSegRadius).toBe("6px");
  expect(topbarMetrics.filterRadius).toBe("6px");
  expect(topbarMetrics.pulseRadius).toBe("6px");
  expect(topbarMetrics.dispatchRadius).toBe("6px");
  expect(topbarMetrics.dispatchBg).toBe("rgb(229, 229, 229)");

  // Icon-only and icon-leading Topbar controls keep accessible names and decorative SVGs.
  for (const name of [
    "Fleet",
    "Library",
    "Runs",
    "Scouts",
    "Recurring missions",
    "Dispatch",
    "Report product feedback",
  ]) {
    const button = topbar.getByRole("button", { name, exact: true });
    await expect(button).toBeVisible();
  }
  const settingsBtn = topbar.getByRole("button", { name: /^Settings\b/ });
  await expect(settingsBtn).toBeVisible();
  await expect(settingsBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);

  // SpendChip carries a decorative Lucide chevron and opens/closes its breakdown popover.
  const spendBtn = topbar.getByRole("button", { name: /^Spend\b/ });
  await expect(spendBtn).toBeVisible();
  await expect(spendBtn.locator("svg[aria-hidden='true']")).toHaveCount(1);
  await spendBtn.click();
  await expect(spendBtn).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(spendBtn).toHaveAttribute("aria-expanded", "false");

  // AlertBar swaps its decorative Lucide SVG across muted (BellOff), on (Bell), and away (Moon).
  const alertBtn = topbar.getByRole("button", { name: /^Alerts & away mode/ });
  await expect(alertBtn).toHaveAttribute("aria-label", "Alerts & away mode - muted");
  const mutedIcon = await alertBtn.locator("svg[aria-hidden='true']").innerHTML();
  await alertBtn.click();
  const alertDialog = page.getByRole("dialog", { name: "Alert settings" });
  await expect(alertDialog).toBeVisible();
  await alertDialog.getByRole("switch", { name: "Desktop notifications" }).click();
  await expect(alertBtn).toHaveAttribute("aria-label", "Alerts & away mode - on");
  const onIcon = await alertBtn.locator("svg[aria-hidden='true']").innerHTML();
  expect(onIcon).not.toBe(mutedIcon);
  await alertDialog.getByRole("switch", { name: "Away mode" }).click();
  await expect(alertBtn).toHaveAttribute("aria-label", "Alerts & away mode - away");
  const awayIcon = await alertBtn.locator("svg[aria-hidden='true']").innerHTML();
  expect(awayIcon).not.toBe(onIcon);
  expect(awayIcon).not.toBe(mutedIcon);
  // Restore default muted state and dismiss AlertBar popover cleanly.
  await alertDialog.getByRole("switch", { name: "Away mode" }).click();
  await alertDialog.getByRole("switch", { name: "Desktop notifications" }).click();
  await expect(alertBtn).toHaveAttribute("aria-label", "Alerts & away mode - muted");
  await page.keyboard.press("Escape");
  await expect(alertDialog).toBeHidden();

  // ---- Line Strip & Backlog Drawer ----
  const line = page.getByRole("navigation", { name: "The Line" });
  await expect(line).toBeVisible();
  const condensedHeight = (await line.boundingBox())?.height ?? 0;
  expect(condensedHeight).toBeGreaterThanOrEqual(28);
  expect(condensedHeight).toBeLessThanOrEqual(52);

  await line.getByRole("button", { name: "Expand the Line" }).click();
  await expect(line.getByRole("button", { name: "Condense the Line" })).toHaveAttribute("aria-expanded", "true");
  const expandedHeight = (await line.boundingBox())?.height ?? 0;
  expect(expandedHeight).toBeGreaterThanOrEqual(70);
  expect(expandedHeight).toBeLessThanOrEqual(110);
  expect(expandedHeight - condensedHeight).toBeGreaterThanOrEqual(35);

  await line.getByRole("button", { name: /^Backlog, 1 task waiting/ }).click();
  const drawer = page.getByRole("region", { name: "Backlog drawer" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Close the Backlog drawer" }).locator("svg[aria-hidden='true']")).toHaveCount(1);

  // ---- Board Lanes & Flat Hairline Tiles ----
  const boardTile = page.locator(".board .tile").first();
  await expect(boardTile).toBeVisible();
  const boardMetrics = await page.evaluate(() => {
    const col = document.querySelector<HTMLElement>(".board-col:not(.board-backlog)");
    const tile = document.querySelector<HTMLElement>(".board .tile");
    return {
      colBorderTopWidth: col ? getComputedStyle(col).borderTopWidth : null,
      colRadius: col ? getComputedStyle(col).borderRadius : null,
      laneIconCount: col ? col.querySelectorAll(".board-lane-icon svg[aria-hidden='true']").length : 0,
      tileBgImage: tile ? getComputedStyle(tile).backgroundImage : null,
      tileShadow: tile ? getComputedStyle(tile).boxShadow : null,
      tileRadius: tile ? getComputedStyle(tile).borderRadius : null,
    };
  });
  expect(boardMetrics.colBorderTopWidth).toBe("2px");
  expect(boardMetrics.colRadius).toBe("6px");
  expect(boardMetrics.laneIconCount).toBe(1);
  expect(boardMetrics.tileBgImage).toBe("none");
  expect(boardMetrics.tileShadow).toBe("none");
  expect(boardMetrics.tileRadius).toBe("8px");

  await shoot(page, "orca-dark-board-and-line");

  // Close Backlog drawer and verify the other four Line drawers (Intake, Review, Decide, Shipped)
  // render their shared decorative header icon and close icon cleanly.
  await drawer.getByRole("button", { name: "Close the Backlog drawer" }).click();
  await expect(drawer).toBeHidden();
  for (const stage of ["Intake", "Review", "Decide", "Shipped"] as const) {
    await line.getByRole("button", { name: new RegExp(`^${stage},`) }).click();
    const stageDrawer = page.getByRole("region", { name: `${stage} drawer` });
    await expect(stageDrawer).toBeVisible();
    await expect(stageDrawer.locator(".line-drawer-glyph svg[aria-hidden='true']")).toHaveCount(1);
    await expect(
      stageDrawer.getByRole("button", { name: `Close the ${stage} drawer` }).locator("svg[aria-hidden='true']"),
    ).toHaveCount(1);
    await stageDrawer.getByRole("button", { name: `Close the ${stage} drawer` }).click();
    await expect(stageDrawer).toBeHidden();
  }

  // ---- Board drill-in .board-detail keeps zero outer margin so .cdetail never clips horizontally ----
  await boardTile.click();
  const boardDetail = page.locator("aside.board-detail");
  await expect(boardDetail).toHaveAttribute("aria-label", "Session detail workspace");
  await expect(boardDetail.locator(".cdetail")).toBeVisible();
  await expect
    .poll(async () =>
      boardDetail.evaluate((el) => {
        const cdetail = el.querySelector<HTMLElement>(".cdetail");
        if (!cdetail) return false;
        const outer = el.getBoundingClientRect();
        const inner = cdetail.getBoundingClientRect();
        return outer.width > 400 && Math.abs(inner.right - outer.right) <= 2;
      }),
    )
    .toBe(true);
  const boardDetailGeometry = await boardDetail.evaluate((el) => {
    const cs = getComputedStyle(el);
    const cdetail = el.querySelector<HTMLElement>(".cdetail")!;
    const outer = el.getBoundingClientRect();
    const inner = cdetail.getBoundingClientRect();
    return {
      margins: [cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft],
      paddings: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
      leftDelta: inner.left - outer.left,
      rightOverflow: inner.right - outer.right,
      scrollOverflow: cdetail.scrollWidth - cdetail.clientWidth,
    };
  });
  expect(boardDetailGeometry.margins).toEqual(["0px", "0px", "0px", "0px"]);
  expect(boardDetailGeometry.paddings).toEqual(["0px", "0px", "0px", "0px"]);
  expect(boardDetailGeometry.leftDelta).toBeGreaterThanOrEqual(-1);
  expect(boardDetailGeometry.rightOverflow).toBeLessThanOrEqual(1);
  expect(boardDetailGeometry.scrollOverflow).toBeLessThanOrEqual(1);

  // ---- Switch to Orca Light and verify tokens & geometry stay crisp ----
  await setUiConfig(daemon, { skin: "orca-light" });
  await page.reload();
  await expectDashboardReady(page);
  await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");
  await expect(page.locator(".board .tile").first()).toBeVisible();

  const lightTopbar = await page.locator("header.topbar").evaluate((el) => {
    const dispatch = el.querySelector<HTMLElement>(".dispatch-btn");
    return {
      height: el.getBoundingClientRect().height,
      bg: getComputedStyle(el).backgroundColor,
      dispatchBg: dispatch ? getComputedStyle(dispatch).backgroundColor : null,
      dispatchColor: dispatch ? getComputedStyle(dispatch).color : null,
    };
  });
  expect(lightTopbar.height).toBeGreaterThanOrEqual(36);
  expect(lightTopbar.height).toBeLessThanOrEqual(40);
  expect(lightTopbar.bg).toBe("rgb(245, 245, 245)");
  expect(lightTopbar.dispatchBg).toBe("rgb(23, 23, 23)");
  expect(lightTopbar.dispatchColor).toBe("rgb(250, 250, 250)");

  await page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Backlog, 1 task waiting/ }).click();
  await expect(page.getByRole("region", { name: "Backlog drawer" })).toBeVisible();
  await shoot(page, "orca-light-board-and-line");
});

test("Console rail selection, framed detail, pill tabs, composer, Files, and Diff tabs work in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setUiConfig(daemon, {
    skin: "orca-dark",
    layout: "console",
    lineDensity: "condensed",
    hiddenDisplayItems: displayItemsShowing("detailMode"),
  });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expectDashboardReady(page);

  await dispatchFakeSession(page, daemon, "Review Orca console files and diff");
  const cwd = await waitForSessionCwd(daemon);

  // Produce a real git diff in the dispatched worktree for the Files and Diff tabs.
  writeFileSync(
    join(cwd, "README.md"),
    ["# Demo repo", "", "Orca chrome tokens verified across dark and light skins.", ""].join("\n"),
  );

  // Select the session in the Console rail.
  const rail = page.getByRole("navigation", { name: "Sessions" });
  await expect(rail).toBeVisible();
  await expect(rail.getByRole("button", { name: "Fold the session rail" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  const row = rail.getByRole("button", { name: /Review Orca Console Files And Diff/i });
  await expect(row).toBeVisible();
  await row.click();

  const detail = page.locator(".console-detail");
  await expect(detail).toBeVisible();

  // Assert quiet rail selection (polling past the 120ms background transition), framed 8px detail card, 6px pill active tab, and 10px composer with circular Send.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const selected = document.querySelector<HTMLElement>(".rail-row.selected");
        if (!selected) return false;
        const bg = getComputedStyle(selected).backgroundColor;
        return bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      }),
    )
    .toBe(true);
  const consoleMetrics = await page.evaluate(() => {
    const selected = document.querySelector<HTMLElement>(".rail-row.selected");
    const card = document.querySelector<HTMLElement>(".console-detail");
    const activeTab = document.querySelector<HTMLElement>(".detail-tab.on");
    const composeRow = document.querySelector<HTMLElement>(".transcript-compose .compose-row");
    const sendBtn = document.querySelector<HTMLElement>(".transcript-compose .btn-send");
    return {
      selectedOutlineStyle: selected ? getComputedStyle(selected).outlineStyle : null,
      selectedBg: selected ? getComputedStyle(selected).backgroundColor : null,
      cardRadius: card ? getComputedStyle(card).borderRadius : null,
      cardBorderWidth: card ? getComputedStyle(card).borderTopWidth : null,
      tabRadius: activeTab ? getComputedStyle(activeTab).borderRadius : null,
      tabBg: activeTab ? getComputedStyle(activeTab).backgroundColor : null,
      composeRadius: composeRow ? getComputedStyle(composeRow).borderRadius : null,
      sendRadius: sendBtn ? getComputedStyle(sendBtn).borderRadius : null,
    };
  });
  expect(consoleMetrics.selectedOutlineStyle).toBe("none");
  expect(consoleMetrics.selectedBg).not.toBeNull();
  expect(consoleMetrics.selectedBg).not.toBe("rgba(0, 0, 0, 0)");
  expect(consoleMetrics.cardRadius).toBe("8px");
  expect(consoleMetrics.cardBorderWidth).toBe("1px");
  expect(consoleMetrics.tabRadius).toBe("6px");
  expect(consoleMetrics.tabBg).not.toBe("rgba(0, 0, 0, 0)");
  expect(consoleMetrics.composeRadius).toBe("10px");
  expect(consoleMetrics.sendRadius).toBe("999px");

  // Mode and Effort header pickers render decorative Lucide carets/icons.
  await expect(detail.getByRole("button", { name: "auto", exact: true }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  const effortBtn = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(effortBtn).toBeVisible();
  expect(await effortBtn.locator("svg[aria-hidden='true']").count()).toBeGreaterThanOrEqual(1);

  // Send button keeps its exact accessible name, circular shape, and visually-hidden label in normal state.
  const sendButton = detail.getByRole("button", { name: "Send", exact: true });
  await expect(sendButton).toBeVisible();
  await expect(sendButton.locator("svg[aria-hidden='true']")).toHaveCount(1);
  const sendBox = (await sendButton.boundingBox())!;
  const sendLabelBox = (await sendButton.locator(".send-label").boundingBox())!;
  expect(Math.abs(sendBox.width - sendBox.height)).toBeLessThanOrEqual(2);
  expect(sendLabelBox.width).toBeLessThanOrEqual(2);

  await shoot(page, "orca-dark-console");

  // Pausing the session switches the Send control to the visible .is-queue "Queue" pill, and resuming restores circular "Send".
  await detail.getByRole("button", { name: "Pause this session" }).click();
  const queueButton = detail.getByRole("button", { name: "Queue", exact: true });
  await expect(queueButton).toBeVisible();
  await expect(queueButton).toHaveClass(/\bis-queue\b/);
  const queueBox = (await queueButton.boundingBox())!;
  const queueLabelBox = (await queueButton.locator(".send-label").boundingBox())!;
  expect(queueBox.width).toBeGreaterThan(queueBox.height + 10);
  expect(queueLabelBox.width).toBeGreaterThan(20);

  await detail.getByRole("button", { name: "Resume this session" }).click();
  await expect(detail.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Send", exact: true })).not.toHaveClass(/\bis-queue\b/);

  // ---- Files tab ----
  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(detail.getByRole("button", { name: "Refresh files" })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Refresh files" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(detail.getByRole("button", { name: "Extract files window" }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await detail.getByRole("option", { name: "README.md" }).click();
  await expect(detail.getByText("Orca chrome tokens verified across dark and light skins.")).toBeVisible();
  const openInBtn = detail.getByRole("button", { name: /^Open in\b/ });
  await expect(openInBtn).toBeVisible();
  expect(await openInBtn.locator("svg[aria-hidden='true']").count()).toBeGreaterThanOrEqual(1);
  const filesGeometry = await detail.evaluate((el) => {
    const outer = el.getBoundingClientRect();
    const ws = el.querySelector<HTMLElement>(".file-workspace")!.getBoundingClientRect();
    const nav = el.querySelector<HTMLElement>(".file-nav")!.getBoundingClientRect();
    const main = el.querySelector<HTMLElement>(".file-main")!.getBoundingClientRect();
    const toolbar = el.querySelector<HTMLElement>(".file-toolbar")!.getBoundingClientRect();
    return {
      wsLeftOverflow: outer.left - ws.left,
      wsRightOverflow: ws.right - outer.right,
      wsBottomOverflow: ws.bottom - outer.bottom,
      navWidth: nav.width,
      mainWidth: main.width,
      splitOverlap: nav.right - main.left,
      toolbarHeight: toolbar.height,
    };
  });
  expect(filesGeometry.wsLeftOverflow).toBeLessThanOrEqual(1);
  expect(filesGeometry.wsRightOverflow).toBeLessThanOrEqual(1);
  expect(filesGeometry.wsBottomOverflow).toBeLessThanOrEqual(1);
  expect(filesGeometry.navWidth).toBeGreaterThan(120);
  expect(filesGeometry.mainWidth).toBeGreaterThan(300);
  expect(filesGeometry.splitOverlap).toBeLessThanOrEqual(1);
  expect(filesGeometry.toolbarHeight).toBeGreaterThanOrEqual(36);
  expect(filesGeometry.toolbarHeight).toBeLessThanOrEqual(44);
  await shoot(page, "orca-dark-files");

  // Extracted FileWindow swaps Maximize2 <-> Minimize2 icons and accessible labels cleanly.
  await detail.getByRole("button", { name: "Extract files window" }).click();
  const maxBtn = page.getByRole("button", { name: "Maximize files window" });
  await expect(maxBtn).toBeVisible();
  const maxIcon = await maxBtn.locator("svg[aria-hidden='true']").innerHTML();
  await maxBtn.click();
  const restoreBtn = page.getByRole("button", { name: "Restore files window" });
  await expect(restoreBtn).toBeVisible();
  const restoreIcon = await restoreBtn.locator("svg[aria-hidden='true']").innerHTML();
  expect(restoreIcon).not.toBe(maxIcon);
  await restoreBtn.click();
  await expect(page.getByRole("button", { name: "Maximize files window" })).toBeVisible();
  await page.getByRole("button", { name: "Close files window" }).click();
  await expect(page.getByRole("button", { name: "Close files window" })).toBeHidden();

  // ---- Diff tab ----
  await detail.getByRole("tab", { name: /Diff/ }).click();
  await expect(detail.getByRole("button", { name: /Open in Files/ })).toBeVisible();
  await expect(detail.getByRole("button", { name: /Open in Files/ }).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(detail.getByText("Orca chrome tokens verified across dark and light skins.")).toBeVisible();
  const diffGeometry = await detail.evaluate((el) => {
    const outer = el.getBoundingClientRect();
    const viewer = el.querySelector<HTMLElement>(".diff-viewer-inline")!.getBoundingClientRect();
    const list = el.querySelector<HTMLElement>(".diff-filelist")!.getBoundingClientRect();
    const pane = el.querySelector<HTMLElement>(".diff-detail")!.getBoundingClientRect();
    const fileHead = el.querySelector<HTMLElement>(".diff-file-head")!.getBoundingClientRect();
    return {
      viewerLeftOverflow: outer.left - viewer.left,
      viewerRightOverflow: viewer.right - outer.right,
      viewerBottomOverflow: viewer.bottom - outer.bottom,
      listWidth: list.width,
      paneWidth: pane.width,
      splitOverlap: list.right - pane.left,
      fileHeadHeight: fileHead.height,
    };
  });
  expect(diffGeometry.viewerLeftOverflow).toBeLessThanOrEqual(1);
  expect(diffGeometry.viewerRightOverflow).toBeLessThanOrEqual(1);
  expect(diffGeometry.viewerBottomOverflow).toBeLessThanOrEqual(1);
  expect(diffGeometry.listWidth).toBeGreaterThan(100);
  expect(diffGeometry.paneWidth).toBeGreaterThan(300);
  expect(diffGeometry.splitOverlap).toBeLessThanOrEqual(1);
  expect(diffGeometry.fileHeadHeight).toBeLessThanOrEqual(44);
  await shoot(page, "orca-dark-diff");

  // ---- Repeat key Console, Files, and Diff verification in Orca Light ----
  await setUiConfig(daemon, { skin: "orca-light" });
  await page.reload();
  await expectDashboardReady(page);
  await expect(page.locator("html")).toHaveAttribute("data-skin", "orca-light");

  const lightRail = page.getByRole("navigation", { name: "Sessions" });
  await lightRail.getByRole("button", { name: /Review Orca Console Files And Diff/i }).click();
  await expect(page.locator(".console-detail")).toHaveCSS("background-color", "rgb(250, 250, 250)");
  await shoot(page, "orca-light-console");

  await page.locator(".console-detail").getByRole("tab", { name: /Files/ }).click();
  await page.locator(".console-detail").getByRole("option", { name: "README.md" }).click();
  await expect(page.locator(".console-detail").getByText("Orca chrome tokens verified across dark and light skins.")).toBeVisible();
  await shoot(page, "orca-light-files");

  await page.locator(".console-detail").getByRole("tab", { name: /Diff/ }).click();
  await expect(page.locator(".console-detail").getByText("Orca chrome tokens verified across dark and light skins.")).toBeVisible();
  await shoot(page, "orca-light-diff");
});
