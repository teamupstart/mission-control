import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import type { Locator, Page, Route } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Settings > Harnesses, Pi's Runtime picker (issue #2627).
 *
 * The option was locked from a Setup reading taken when the dashboard loaded, and every state
 * that was not "both ready" read "Install Pi and the Mission Control Pi extension" - including
 * a reading that had not arrived, or had failed. Opening the panel now reads Setup again, and
 * the card says which of those it is.
 */

test.use({ daemonEnv: { MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });

const EVIDENCE = artifactsDir("pi-sdk-runtime-readiness");
const CHECKS = "**/api/setup/checks";

async function shoot(page: Page, card: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await card.screenshot({ path: `${EVIDENCE}${name}.png` });
}

/** Load the dashboard and wait for the Setup reading it takes on load. */
async function loadDashboard(page: Page, daemon: DaemonHandle): Promise<void> {
  const firstReading = page.waitForResponse((r) => r.url().endsWith("/api/setup/checks"));
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await firstReading;
}

/** Navigate inside the running app, so nothing reloads and the load-time reading survives. */
async function openHarnesses(page: Page): Promise<{ card: Locator; runtime: Locator; sdk: Locator }> {
  await page.evaluate(() => { window.location.hash = "#/settings/harnesses"; });
  const card = page.locator(".harness-card").filter({ hasText: /^Pi/ });
  const runtime = page.getByRole("combobox", { name: "Session runtime for dispatched Pi sessions" });
  await expect(runtime).toBeVisible();
  return { card, runtime, sdk: runtime.locator('option[value="sdk"]') };
}

/** Install the integration from outside this window, as another window or a terminal would. */
async function installElsewhere(page: Page, daemon: DaemonHandle): Promise<void> {
  const response = await page.request.post(`${daemon.baseURL}/api/setup/install`, { data: { id: "pi-integration" } });
  expect(response.ok()).toBe(true);
}

test("opening Harnesses reads Setup again, so a fix made since load unlocks Pi SDK", async ({ dashboard, daemon }) => {
  await loadDashboard(dashboard, daemon);
  await installElsewhere(dashboard, daemon);

  const { card, runtime, sdk } = await openHarnesses(dashboard);
  await expect(sdk).toBeEnabled();
  await expect(sdk).toHaveText("Pi SDK");
  await runtime.selectOption("sdk");
  await expect(card).toContainText("They run inside Mission Control on the Pi SDK");
  await expect(card).not.toContainText("Agent SDK");
  await shoot(dashboard, card, "selected");
});

test("a blocked Pi SDK names the blocker, and Re-check picks up the fix", async ({ dashboard, daemon }) => {
  await loadDashboard(dashboard, daemon);

  const { card, sdk } = await openHarnesses(dashboard);
  await expect(card).toContainText("The Mission Control Pi extension is not installed.");
  await expect(card).not.toContainText("Setup did not find the Pi CLI");
  await expect(sdk).toBeDisabled();
  await shoot(dashboard, card, "blocked");

  await installElsewhere(dashboard, daemon);
  await card.getByRole("button", { name: "Re-check" }).click();
  await expect(sdk).toBeEnabled();
  await expect(card.getByRole("button", { name: "Re-check" })).toHaveCount(0);
});

test("a reading still in flight, or failed, never reads as a missing install", async ({ dashboard, daemon }) => {
  const held: Route[] = [];
  await dashboard.route(CHECKS, (route) => { held.push(route); });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);

  const { card, sdk } = await openHarnesses(dashboard);
  await expect(card).toContainText("Checking whether Pi SDK is available");
  await expect(card).not.toContainText("Install");
  await expect(sdk).toBeDisabled();
  await shoot(dashboard, card, "checking");

  await expect.poll(() => held.length).toBeGreaterThan(0);
  // A later route wins, so anything asked from here fails at once, then the held reads do.
  await dashboard.route(CHECKS, (route) => route.abort());
  await Promise.all(held.map((route) => route.abort()));
  await expect(card).toContainText("Mission Control could not inspect this machine's setup.");
  await expect(card).not.toContainText("Install");
  await shoot(dashboard, card, "check-failed");

  await dashboard.unroute(CHECKS);
  await card.getByRole("button", { name: "Re-check" }).click();
  await expect(card).toContainText("The Mission Control Pi extension is not installed.");
});

test("a Re-check that fails after a blocked reading says the check failed", async ({ dashboard, daemon }) => {
  await loadDashboard(dashboard, daemon);

  const { card, sdk } = await openHarnesses(dashboard);
  await expect(card).toContainText("The Mission Control Pi extension is not installed.");

  await dashboard.route(CHECKS, (route) => route.abort());
  await card.getByRole("button", { name: "Re-check" }).click();
  await expect(card).toContainText("Mission Control could not inspect this machine's setup.");
  await expect(card).not.toContainText("is not installed");
  await expect(sdk).toBeDisabled();
  await expect(card.getByRole("button", { name: "Re-check" })).toBeVisible();
  await shoot(dashboard, card, "recheck-failed");
});
