import type { Page } from "@playwright/test";

import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";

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
