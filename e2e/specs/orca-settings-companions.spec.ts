import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { startOnHistory } from "../fixtures/achievements.ts";
import { copilotRegion, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { DASHBOARD_REQUEST_HEADERS } from "../fixtures/dashboard-request.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Orca Restyle Phase 5 end-to-end coverage across Orca Dark and Orca Light:
 * Settings shell & panels, Residents (page, topbar dock popover, drawer & edge tab),
 * Copilot Console, Achievements, Guided Tours (Tour Picker + Driver.js popover),
 * and Voice Practice.
 *
 * Uses only the fake daemon / fake Agent SDK fixtures; spends zero model tokens.
 */

const EVIDENCE = artifactsDir("orca-settings-companions");

const ORCA_SKINS = {
  "orca-dark": {
    bg2: "rgb(20, 20, 20)",
    panel: "rgb(23, 23, 23)",
    shellFrame: "rgb(34, 34, 34)",
    dialogSurface: "rgb(23, 23, 23)",
    primaryFill: "rgb(229, 229, 229)",
    primaryInk: "rgb(23, 23, 23)",
  },
  "orca-light": {
    bg2: "rgb(250, 250, 250)",
    panel: "rgb(255, 255, 255)",
    shellFrame: "rgb(245, 245, 245)",
    dialogSurface: "rgb(255, 255, 255)",
    primaryFill: "rgb(23, 23, 23)",
    primaryInk: "rgb(250, 250, 250)",
  },
} as const;

type OrcaSkinId = keyof typeof ORCA_SKINS;

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 2000 });
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/orca-settings-companions/${name}.png`);
}

async function setLocalUi(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate((next) => {
    const raw = JSON.parse(window.localStorage.getItem("mission-control.ui") ?? "{}") as Record<string, unknown>;
    window.localStorage.setItem("mission-control.ui", JSON.stringify({ ...raw, ...next }));
  }, patch);
}

async function putUiConfig(daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
    body: JSON.stringify(patch),
  });
  expect(res.ok, `PUT /api/ui/config failed with ${res.status}`).toBe(true);
}

async function computedColor(page: Page, token: string): Promise<string> {
  return page.evaluate((value) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = `var(${value})`;
    document.body.append(probe);
    const out = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return out;
  }, token);
}

async function computedBoxShadow(page: Page, token: string): Promise<string> {
  return page.evaluate((value) => {
    const probe = document.createElement("div");
    probe.style.boxShadow = `var(${value})`;
    document.body.append(probe);
    const out = getComputedStyle(probe).boxShadow;
    probe.remove();
    return out;
  }, token);
}

async function acquireWorktreeLease(daemon: DaemonHandle): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    method: "POST",
    headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
    body: JSON.stringify({ repositoryPath: daemon.repo, label: "orca capacity check" }),
  });
  expect(res.status, `POST /api/worktrees/manual/acquire failed with ${res.status}`).toBe(201);
}

async function createResidentProfile(daemon: DaemonHandle, name: string): Promise<void> {
  const personasRes = await fetch(`${daemon.baseURL}/api/personas`);
  expect(personasRes.ok).toBe(true);
  const personas = (await personasRes.json()) as Array<{ id: string; name: string }>;
  const reviewer = personas.find((p) => p.name === "Code Risk Reviewer") ?? personas[0]!;
  const res = await fetch(`${daemon.baseURL}/api/residents/profiles`, {
    method: "POST",
    headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
    body: JSON.stringify({
      settings: {
        identity: { name },
        persona: { personaId: reviewer.id },
        workspace: { defaultRepoRoot: daemon.repo },
        execution: { model: "claude-fable-5" },
        loop: { enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 },
      },
    }),
  });
  expect(res.ok, `POST /api/residents/profiles failed with ${res.status}`).toBe(true);
}

function seedAchievementUnlocks(daemon: DaemonHandle): void {
  const at = Date.now() - 2 * 86_400_000;
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
       VALUES ('orca-p5-seed', 'backfill', 'celebrated', ?, 0, 1, NULL)`,
    ).run(at);
    const unlock = db.prepare(
      "INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'backfill', 'orca-p5-seed')",
    );
    for (const key of ["first-ship", "three-at-once", "your-own-resident", "prs-shipped:1", "prs-shipped:10"]) {
      unlock.run(key, at);
    }
    db.prepare(
      "INSERT INTO achievement_progress (key, value, updated_at) VALUES ('prs-shipped', 24, ?)",
    ).run(at);
    db.prepare("INSERT OR IGNORE INTO achievement_meta (key, value) VALUES ('first_enabled_at', ?)").run(
      String(at),
    );
  });
}

test("Settings, Residents, Achievements, Guided Tours, and Voice Practice paint in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await createResidentProfile(daemon, "Release Watch");
  await startOnHistory(daemon, () => seedAchievementUnlocks(daemon));

  for (const skin of Object.keys(ORCA_SKINS) as OrcaSkinId[]) {
    const want = ORCA_SKINS[skin];
    await putUiConfig(daemon, { skin, residentPlacement: "fleet", residentDrawerPinned: false });
    await page.goto(`${daemon.baseURL}/#/settings/display`);
    await setLocalUi(page, { residentPlacement: "fleet", residentDrawerPinned: false });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);

    const summaryDialog = page.getByRole("dialog", { name: "Achievements are on" });
    if (await summaryDialog.isVisible().catch(() => false)) {
      await summaryDialog.getByRole("button", { name: "Later" }).click();
      await expect(summaryDialog).toBeHidden();
    }

    // ---- 1. Settings shell, Lucide rail icons, Display hub & Appearance thumbnails ----
    const displayTab = page.getByRole("tab", { name: "Display" });
    await expect(displayTab).toBeVisible();
    await expect(displayTab).toHaveAttribute("aria-selected", "true");
    await expect(displayTab.locator(".settings-nav-icon svg[aria-hidden='true']")).toBeVisible();
    await expect(displayTab).toHaveCSS("background-color", await computedColor(page, "--surface-active"));

    const searchBtn = page.getByRole("button", { name: /^Search everything/ });
    await expect(searchBtn).toBeVisible();
    await expect(searchBtn.locator("svg[aria-hidden='true']")).toBeVisible();
    await expect(searchBtn).toHaveCSS("min-height", "28px");

    const leaveBtn = page.getByRole("button", { name: "← Fleet" });
    await expect(leaveBtn).toBeVisible();
    await expect(leaveBtn.locator("svg[aria-hidden='true']")).toBeVisible();

    await openDisplaySection(page, "Theme & layout");
    const skinGroup = page.getByRole("radiogroup", { name: "Skin" });
    await expect(skinGroup.getByRole("radio")).toHaveCount(7);
    await expect(skinGroup.locator("svg.skin-thumb").first()).toHaveAttribute("width", "44");
    await expect(skinGroup.locator("svg.skin-thumb").first()).toHaveAttribute("height", "32");
    await expect(
      skinGroup.locator("label").filter({ has: page.getByRole("radio", { name: "Default", exact: true }) }),
    ).toHaveCSS("background-color", want.panel);
    await capture(page, `${skin}-settings-display`);

    // Foreman panel renders cleanly in Orca density.
    await page.getByRole("tab", { name: "Foreman" }).click();
    await expect(page.getByRole("heading", { name: "Foreman", level: 2 })).toBeVisible();
    await expect(page.locator(".sc-card").first()).toHaveCSS("background-color", want.panel);
    await capture(page, `${skin}-settings-foreman`);

    // ---- 2. Residents page (#/residents), topbar dock popover, and drawer ----
    await page.goto(`${daemon.baseURL}/#/residents`);
    const residentsBody = page.locator(".residents-body");
    await expect(residentsBody).toBeVisible();
    await expect(residentsBody).toHaveCSS("border-top-left-radius", "8px");
    await expect(residentsBody.locator(".residents-rail")).toHaveCSS("background-color", want.bg2);
    await page.getByRole("button", { name: /Release Watch/ }).first().click();
    await expect(page.locator(".resident-editor-card").first()).toBeVisible();
    await capture(page, `${skin}-residents-page`);

    // Topbar dock popover uses floating dialog surface and Home Lucide icon.
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expectDashboardReady(page);
    const dockBtn = page.getByRole("button", { name: /^Residents - / });
    await expect(dockBtn.locator(".residents-glyph svg.lucide-home[aria-hidden='true']")).toBeVisible();
    await dockBtn.click();
    const dockDialog = page.getByRole("dialog", { name: "Residents" });
    await expect(dockDialog).toBeVisible();
    await expect(dockDialog).toHaveCSS("background-color", want.dialogSurface);
    await expect(dockDialog).toHaveCSS("border-top-left-radius", "10px");
    await capture(page, `${skin}-residents-dock`);
    await page.keyboard.press("Escape");
    await expect(dockDialog).toBeHidden();

    // Residents drawer & closed edge tab.
    await putUiConfig(daemon, { residentPlacement: "drawer", residentDrawerPinned: false, layout: "board" });
    await setLocalUi(page, { residentPlacement: "drawer", residentDrawerPinned: false, layout: "board" });
    await page.reload();
    await expectDashboardReady(page);
    const edgeTab = page.getByRole("button", { name: /^Open the Residents drawer/ });
    await expect(edgeTab).toBeVisible();
    await expect(edgeTab.locator(".residents-edge-glyph svg.lucide-home[aria-hidden='true']")).toBeVisible();
    await edgeTab.click();
    const drawer = page.getByRole("complementary", { name: "Residents" });
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".residents-drawer-head")).toHaveCSS("background-color", want.shellFrame);
    await expect(drawer.getByRole("button", { name: "Close" }).locator("svg[aria-hidden='true']")).toBeVisible();
    await capture(page, `${skin}-residents-drawer`);
    await drawer.getByRole("button", { name: "Close" }).click();

    // ---- 3. Achievements (#/achievements) ----
    await page.goto(`${daemon.baseURL}/#/achievements`);
    const trackCard = page.locator(".achievements-track-card");
    await expect(trackCard).toBeVisible();
    await expect(trackCard).toHaveCSS("background-image", "none");
    await expect(trackCard).toHaveCSS("background-color", want.panel);
    await expect(trackCard).toHaveCSS("border-top-left-radius", "8px");
    await capture(page, `${skin}-achievements`);

    // ---- 4. Guided Tours: Tour Picker modal & Driver.js popover ----
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expectDashboardReady(page);
    await page.keyboard.press("Meta+k");
    const palette = page.getByRole("dialog", { name: "Search everything" });
    await palette.getByRole("combobox").fill("Browse tours");
    await palette.getByRole("option", { name: /Browse tours, command/ }).click();
    const picker = page.getByRole("dialog", { name: "Explore Mission Control" });
    await expect(picker).toBeVisible();
    await expectContentClearsBorder(picker);
    await expect(picker.locator(".tour-picker-row.is-selected")).toHaveCSS(
      "background-color",
      await computedColor(page, "--surface-active"),
    );
    await capture(page, `${skin}-tour-picker`);

    await picker.getByRole("radio", { name: "Set up this machine", exact: true }).check();
    await picker.getByRole("button", { name: "Start this tour" }).click();
    const popover = page.locator(".driver-popover.mc-tour");
    await expect(popover).toBeVisible();
    await expect(popover).toHaveCSS("background-image", "none");
    await expect(popover).toHaveCSS("background-color", want.dialogSurface);
    await expect(popover).toHaveCSS("border-top-left-radius", "10px");
    const nextBtn = popover.locator(".driver-popover-next-btn");
    await expect(nextBtn).toHaveCSS("background-color", want.primaryFill);
    await expect(nextBtn).toHaveCSS("color", want.primaryInk);
    await capture(page, `${skin}-tour-popover`);
    await popover.getByRole("button", { name: "Exit tour" }).click();
    await expect(popover).toBeHidden();

    // ---- 5. Voice Practice (#/voice/practice) ----
    await page.goto(`${daemon.baseURL}/#/voice/practice`);
    const stage = page.locator(".vp-stage");
    await expect(stage).toBeVisible();
    await expect(stage).toHaveCSS("background-color", want.panel);
    await expect(stage).toHaveCSS("border-top-left-radius", "8px");
    await capture(page, `${skin}-voice-practice`);
  }
});

test("Copilot Console paints in Orca Dark and Orca Light with 44px shell-frame header and monochrome primary Send", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);

  for (const skin of Object.keys(ORCA_SKINS) as OrcaSkinId[]) {
    const want = ORCA_SKINS[skin];
    await putUiConfig(daemon, { skin });
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);

    const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
    if (await tab.isVisible().catch(() => false)) {
      await tab.click();
    }
    const consoleRegion = copilotRegion(page);
    await expect(consoleRegion).toBeVisible();
    await expect(consoleRegion).toHaveCSS("background-color", want.bg2);

    const head = consoleRegion.locator(".copilot-head");
    await expect(head).toHaveCSS("background-color", want.shellFrame);
    expect(Math.round((await head.boundingBox())!.height)).toBe(44);
    await expect(head.locator(".copilot-title svg[aria-hidden='true']")).toBeVisible();
    await expect(consoleRegion.getByRole("button", { name: "Copilot menu" }).locator("svg[aria-hidden='true']")).toBeVisible();
    await expect(consoleRegion.getByRole("button", { name: "Close Copilot" }).locator("svg[aria-hidden='true']")).toBeVisible();

    const halfBtn = consoleRegion.getByRole("group", { name: "Console size" }).getByRole("button", { name: "Half" });
    await expect(halfBtn).toHaveAttribute("aria-pressed", "true");
    await expect(halfBtn).toHaveCSS("background-color", await computedColor(page, "--surface-active"));

    const sendBtn = consoleRegion.getByRole("button", { name: "Send", exact: true });
    await expect(sendBtn).toBeVisible();
    await expect(sendBtn).toHaveCSS("background-color", want.primaryFill);
    await expect(sendBtn).toHaveCSS("color", want.primaryInk);

    await consoleRegion.getByRole("button", { name: "Copilot menu" }).click();
    const menu = page.getByRole("menu", { name: "Copilot" });
    await expect(menu).toBeVisible();
    await expect(menu).toHaveCSS("background-color", want.dialogSurface);
    await capture(page, `${skin}-copilot-console`);
    await consoleRegion.getByRole("button", { name: "Copilot menu" }).click();
    await expect(menu).toBeHidden();

    await consoleRegion.getByRole("button", { name: "Close Copilot" }).click();
    await expect(consoleRegion).toBeHidden();
  }
});

test("Achievement unlock ribbon renders flat Orca dialog surface and dismisses via its Lucide X control", async ({
  page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await startOnHistory(daemon, () => undefined);

  const triggers: Record<OrcaSkinId, () => Promise<void>> = {
    "orca-dark": async () => {
      const res = await fetch(`${daemon.baseURL}/api/schedules`, {
        method: "POST",
        headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
        body: JSON.stringify({
          name: "Orca ribbon check",
          expression: "0 3 * * *",
          timezone: "UTC",
          overlapPolicy: "skip-active",
          missedPolicy: "coalesce-latest",
          template: { title: "Orca ribbon check task", intent: "Verify unlock ribbon styling.", repoRoot: daemon.repo, kind: "ship" },
        }),
      });
      expect(res.ok, `POST /api/schedules failed with ${res.status}`).toBe(true);
    },
    "orca-light": async () => {
      const res = await fetch(`${daemon.baseURL}/api/achievements/tour`, {
        method: "POST",
        headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
        body: JSON.stringify({ tourId: "setup", runId: `orca-ribbon-${Date.now()}`, state: "finished" }),
      });
      expect(res.ok, `POST /api/achievements/tour failed with ${res.status}`).toBe(true);
    },
  };

  for (const skin of Object.keys(ORCA_SKINS) as OrcaSkinId[]) {
    const want = ORCA_SKINS[skin];
    await putUiConfig(daemon, { skin });
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await expect(page.getByRole("banner").getByRole("button", { name: "Achievements", exact: true })).toBeVisible();

    await triggers[skin]();
    const ribbon = page.getByRole("status", { name: "Achievement unlocked" });
    await expect(ribbon).toBeVisible({ timeout: 20_000 });
    // Hover pauses the 7s auto-dismiss timer so styling assertions cannot race dismissal.
    await ribbon.hover();

    await expect(ribbon).toHaveCSS("background-image", "none");
    await expect(ribbon).toHaveCSS("background-color", want.dialogSurface);
    await expect(ribbon).toHaveCSS("border-bottom-color", await computedColor(page, "--dialog-border"));
    await expect(ribbon).toHaveCSS("box-shadow", await computedBoxShadow(page, "--elevation-floating"));

    const dismissBtn = ribbon.getByRole("button", { name: "Dismiss achievement" });
    await expect(dismissBtn).toBeVisible();
    await expect(dismissBtn.locator("svg.lucide-x[aria-hidden='true']")).toBeVisible();
    await ribbon.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await capture(page, `${skin}-achievement-ribbon`);
    await dismissBtn.click();
    await expect(ribbon).toBeHidden();
  }
});

test("Settings Worktrees capacity bar paints in Orca Dark and Orca Light", async ({
  page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
  await acquireWorktreeLease(daemon);

  for (const skin of Object.keys(ORCA_SKINS) as OrcaSkinId[]) {
    const want = ORCA_SKINS[skin];
    await putUiConfig(daemon, { skin });
    await page.goto(`${daemon.baseURL}/#/settings/worktrees`);
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await expect(page.getByRole("heading", { name: "Worktrees", level: 2 })).toBeVisible();

    const wtPool = page.locator(".wt-pool").first();
    await expect(wtPool).toBeVisible();
    const capacityBar = wtPool.locator(".wt-bar");
    await expect(capacityBar).toBeVisible();
    await expect(capacityBar).toHaveCSS("height", "10px");
    await expect(capacityBar).toHaveCSS("border-top-left-radius", "6px");
    await expect(capacityBar).toHaveCSS("background-color", want.bg2);
    await expect(capacityBar).toHaveCSS("border-top-color", await computedColor(page, "--border"));
    const leasedSeg = capacityBar.locator(".wt-bar-leased");
    await expect(leasedSeg).toBeVisible();
    expect((await leasedSeg.boundingBox())!.width).toBeGreaterThan(0);
    await wtPool.scrollIntoViewIfNeeded();
    await capture(page, `${skin}-settings-worktrees`);
  }
});
