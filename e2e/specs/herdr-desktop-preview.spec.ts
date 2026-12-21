import { rmSync } from "node:fs";
import { resolve } from "node:path";

import type { Page } from "@playwright/test";

import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";

const MACOS_ONLY = "Herdr Desktop integration is supported on macOS only";

async function setPreview(page: Page, baseURL: string, enabled: boolean): Promise<void> {
  const put = await page.request.put(`${baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "herdr-desktop", enabled },
  });
  expect(put.ok()).toBe(true);
}

test("the Herdr Desktop terminal appears in the dispatch picker only while its preview is on", async ({
  dashboard, daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings`);
  await dashboard.getByRole("tab", { name: /Harnesses/ }).click();
  await dashboard.getByRole("combobox", {
    name: "Session runtime for dispatched Claude Code sessions",
  }).selectOption("terminal");
  await dashboard.getByRole("button", { name: /Terminal preference for Claude Code/ }).click();
  const menu = dashboard.getByRole("menu", {
    name: "Choose a terminal for dispatched Claude Code sessions",
  });
  const multiplexers = menu.getByRole("group", { name: "Multiplexers" });
  await expect(multiplexers.getByRole("menuitemradio", { name: /tmux/ })).toBeVisible();
  const desktop = multiplexers.getByRole("menuitemradio", { name: /Herdr Desktop/ });
  await expect(desktop).toHaveCount(0);

  // The menu stays open and the page is never reloaded: the flag arrives on the event stream.
  await setPreview(dashboard, daemon.baseURL, true);
  await expect(desktop).toBeVisible();
  await expect(desktop).toBeDisabled();
  if (process.platform !== "darwin") await expect(desktop).toContainText(MACOS_ONLY);

  await setPreview(dashboard, daemon.baseURL, false);
  await expect(desktop).toHaveCount(0);
  await expect(multiplexers.getByRole("menuitemradio", { name: /tmux/ })).toBeVisible();
});

test("the Herdr Desktop Setup row appears under Terminals only while its preview is on", async ({
  dashboard, daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(dashboard, "terminals");
  await expect(setupRow(dashboard, "dependency-herdr")).toBeVisible();
  const row = setupRow(dashboard, "dependency-herdr-app");
  await expect(row).toHaveCount(0);

  await setPreview(dashboard, daemon.baseURL, true);
  await expect(row).toBeVisible();
  await expect(row.getByText("Herdr Desktop", { exact: true })).toBeVisible();
  if (process.platform !== "darwin") await expect(row).toContainText(MACOS_ONLY);

  await setPreview(dashboard, daemon.baseURL, false);
  await expect(row).toHaveCount(0);
  await expect(setupRow(dashboard, "dependency-herdr")).toBeVisible();
});

test.describe("Herdr Desktop announcement", () => {
  const bundle = resolve("dist/server", `e2e-herdr-desktop-release-${process.pid}-${Date.now()}.mjs`);
  test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.8.0"));
  test.afterAll(() => rmSync(bundle, { force: true }));
  test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

  test("the card waits for the preview and opens Setup", async ({ dashboard: page, daemon }) => {
    await daemon.shutdown();
    const seen = WHATS_NEW_CARDS.filter((card) => card.id !== "herdr-desktop-backend-preview").map((card) => card.id);
    withDaemonDb(daemon, (db) => {
      db.prepare("UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'")
        .run(JSON.stringify(seen));
    });
    await daemon.restart();
    await page.reload();
    const card = page.getByRole("article", { name: "Run sessions in Herdr Desktop" });
    await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);

    await setPreview(page, daemon.baseURL, true);
    await expect(card).toContainText("Settings > Harnesses");
    await expect(card.getByText("v2.8.0", { exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Open Setup" }).click();
    await expect(card).toHaveCount(0);
    await expect(page).toHaveURL(/#\/settings\/setup/);
  });
});
