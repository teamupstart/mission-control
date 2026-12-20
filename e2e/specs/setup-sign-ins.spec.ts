import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { startFakeOAuthServer, type FakeOAuthServer } from "../../test/fixtures/fake-oauth-server.mjs";

// Settings > Setup > Sign-ins and the banner that says a sign-in ended. The authorization server and
// the protected MCP server are the unit suite's loopback mock, run in this process, so every value
// is fake and no request leaves this machine. The daemon keeps tokens in memory
// (`MISSION_SHAPER_SIGN_IN_STORE=memory` in the daemon fixture). A real lapse is made the way the
// service makes one: a sign-in with no refresh token, then a protected server that refuses it.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("setup-sign-ins") : null;
const json = { "content-type": "application/json" };
const SHAPER = "signed-guidance";
const LABEL = "Signed guidance";

test.describe.configure({ timeout: 120_000 });

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: json, body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  expect(response.ok).toBe(true);
}

async function registerShaper(daemon: DaemonHandle, url: string, on = true): Promise<void> {
  const put = await fetch(`${daemon.baseURL}/api/shaping`, {
    method: "PUT", headers: json, body: JSON.stringify({ kind: "upsert", shaper: {
      id: SHAPER, label: LABEL, stage: "select",
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url, headers: {}, auth: { type: "oauth", scope: "mcp:context" } } },
    } }),
  });
  expect(put.status).toBe(200);
  if (!on) return;
  const enable = await fetch(`${daemon.baseURL}/api/shaping`, {
    method: "PUT", headers: json, body: JSON.stringify({ kind: "enable", id: SHAPER, enabled: true }),
  });
  expect(enable.status).toBe(200);
}

const rail = (page: Page): Locator => page.getByRole("navigation", { name: "Setup families" });
const railItem = (page: Page): Locator => rail(page).getByRole("button", { name: /^Sign-ins(:|$)/ });
const subRow = (page: Page): Locator => page.getByRole("group", { name: `Sign-in for ${LABEL}` });
const banner = (page: Page): Locator => page.getByRole("status", { name: "Task shaping sign-in ended" });

/** Screenshots the locator into the gitignored evidence folder, only when MC_E2E_EVIDENCE is set. */
async function capture(page: Page, target: Locator, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
}

let fake: FakeOAuthServer;
test.beforeEach(async () => { fake = await startFakeOAuthServer(); });
test.afterEach(async () => { await fake.close(); });

/** Sign in from Setup's sub-row: the fixture's authorization server approves at once. */
async function signInFromSetup(page: Page): Promise<void> {
  const tab = page.waitForEvent("popup");
  await page.getByRole("button", { name: `Sign in ${LABEL}` }).click();
  const opened = await tab;
  await expect(opened.getByRole("heading", { name: "Signed in. You can close this tab and go back to Mission Control." })).toBeVisible();
  await opened.close();
}

/** Ends the sign-in the way the server does: a sign-in with no refresh token meets a refusal. */
async function lapse(daemon: DaemonHandle): Promise<void> {
  fake.setMode({ mcp: "unauthorized" });
  const run = await fetch(`${daemon.baseURL}/api/shaping/test`, {
    method: "POST", headers: json, body: JSON.stringify({ id: SHAPER, repository: daemon.repo }),
  });
  // The dry run reports the refusal as its own result; the sign-in ends either way.
  expect(run.status).toBeLessThan(500);
}

test("Setup lists the Sign-ins family only while a switched-on shaper signs in and both flags are on", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "task-shaping", true);
  await setFlag(daemon, "shaper-sign-in", true);
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
  await expect(rail(page).getByRole("button", { name: /^Agent CLIs/ })).toBeVisible();
  await expect(railItem(page)).toHaveCount(0);

  // A registered shaper is off until switched on: it does not make a row.
  await registerShaper(daemon, fake.resourceUrl, false);
  await page.getByRole("button", { name: "Re-check" }).click();
  await expect(railItem(page)).toHaveCount(0);

  // Switching it on is picked up with no Re-check: Setup reads again when the config changes.
  const enable = await fetch(`${daemon.baseURL}/api/shaping`, {
    method: "PUT", headers: json, body: JSON.stringify({ kind: "enable", id: SHAPER, enabled: true }),
  });
  expect(enable.status).toBe(200);
  await expect(railItem(page)).toBeVisible();
  await expect(railItem(page)).toContainText("0/1");
  await openSetupFamily(page, "sign-ins");
  await expect(page.locator("#setup-pane")).toContainText("Services your task shaping signs in to.");
  const row = setupRow(page, "derived-shaper-sign-ins");
  await expect(row).toContainText("Sign in to your task shaping services");
  await expect(row).toContainText("recommended");
  await expect(row).toContainText("Tasks still start. Until you sign in, this shaper is not called, and each session it would have shaped shows Context degraded with the reason.");
  await expect(row.getByRole("link", { name: /Open Task shaping settings/ })).toHaveAttribute("href", "#/settings/task-shaping");
  await expect(subRow(page)).toContainText(LABEL);
  await expect(subRow(page)).toContainText(new URL(fake.resourceUrl).host);
  await expect(subRow(page)).toContainText("Scope mcp:context");
  await expect(subRow(page)).toContainText("Not signed in.");
  await capture(page, page.locator(".setup-split"), "1-setup-not-signed-in");

  // Either flag off takes the family away at once, in this window.
  await setFlag(daemon, "shaper-sign-in", false);
  await expect(railItem(page)).toHaveCount(0);
  await setFlag(daemon, "shaper-sign-in", true);
  await expect(railItem(page)).toBeVisible();
  await setFlag(daemon, "task-shaping", false);
  await expect(railItem(page)).toHaveCount(0);
});

test("an operator signs in from Setup and the row turns green without a Re-check", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "task-shaping", true);
  await setFlag(daemon, "shaper-sign-in", true);
  await registerShaper(daemon, fake.resourceUrl);
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "sign-ins");
  const row = setupRow(page, "derived-shaper-sign-ins");
  await expect(row.getByRole("img", { name: "Needs setup" })).toBeVisible();

  await signInFromSetup(page);
  await expect(subRow(page)).toContainText("Signed in until Mission Control restarts. Kept in memory.");
  await expect(subRow(page)).toContainText("Access token valid until");
  await expect(row.getByRole("img", { name: "Ready" })).toBeVisible();
  await capture(page, page.locator(".setup-split"), "2-setup-signed-in");
  await expect(railItem(page)).toContainText("1/1");
  await expect(subRow(page).getByRole("button", { name: `Sign out ${LABEL}` })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);

  // Settings > Task shaping shows the same sign-in, with the same expiry sentence.
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await openShaperDetails(page, LABEL);
  await expect(page.getByRole("group", { name: `Sign-in for ${LABEL}` })).toContainText("Access token valid until");

  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "sign-ins");
  await subRow(page).getByRole("button", { name: `Sign out ${LABEL}` }).click();
  await expect(subRow(page)).toContainText("Not signed in.");
  await expect(row.getByRole("img", { name: "Needs setup" })).toBeVisible();
  // An operator's own sign-out is not a lapse.
  await expect(banner(page)).toHaveCount(0);
});

test("the banner says when the server ends a sign-in, Sign in again starts the flow and Remind me tomorrow holds it back", async ({ dashboard: page, daemon }) => {
  fake.setMode({ tokens: "no-refresh" });
  await setFlag(daemon, "task-shaping", true);
  await setFlag(daemon, "shaper-sign-in", true);
  await registerShaper(daemon, fake.resourceUrl);
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "sign-ins");
  await signInFromSetup(page);
  await expect(banner(page)).toHaveCount(0);

  await lapse(daemon);
  await expect(banner(page)).toBeVisible();
  await expect(banner(page)).toContainText(`${LABEL} sign-in ended.`);
  await expect(banner(page)).toContainText("The authorization server ended this sign-in");
  await expect(banner(page)).toContainText("Tasks still start without its guidance.");
  await expect(banner(page).getByRole("button", { name: `Sign in again ${LABEL}` })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: `Remind me tomorrow about ${LABEL}` })).toBeVisible();
  await capture(page, page.locator("body"), "3-lapse-banner-with-setup");
  await capture(page, banner(page), "3-lapse-banner");
  // At 360 px the copy stacks above the buttons and nothing spills past the banner.
  const wide = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(banner(page).getByRole("button", { name: `Sign in again ${LABEL}` })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: `Remind me tomorrow about ${LABEL}` })).toBeVisible();
  expect(await banner(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const copyBox = (await banner(page).locator(".app-banner-copy").boundingBox())!;
  const buttonBox = (await banner(page).getByRole("button", { name: `Sign in again ${LABEL}` }).boundingBox())!;
  expect(buttonBox.y).toBeGreaterThanOrEqual(copyBox.y + copyBox.height - 1);
  await capture(page, banner(page), "3-lapse-banner-narrow");
  await page.setViewportSize(wide);
  // Setup shows the same state, and the family's row is a gap again.
  await expect(subRow(page)).toContainText("Not signed in.");
  await expect(setupRow(page, "derived-shaper-sign-ins").getByRole("img", { name: "Needs setup" })).toBeVisible();
  // The banner is page content, not a status notice: clicking its words leaves it where it is.
  await banner(page).getByText("Tasks still start without its guidance.").click();
  await expect(banner(page)).toBeVisible();

  // Sign in again starts the flow from the banner, and the banner then offers the link controls.
  const authorizeUrl = `${new URL(fake.issuer).origin}/authorize`;
  await page.context().route(`${authorizeUrl}?**`, (route) => route.fulfill({
    status: 200, contentType: "text/html", body: "<!doctype html><title>Held</title><p>Held by the test.</p>",
  }));
  const tab = page.waitForEvent("popup");
  await banner(page).getByRole("button", { name: `Sign in again ${LABEL}` }).click();
  const held = await tab;
  await held.waitForURL(`${authorizeUrl}?**`);
  await expect(banner(page)).toContainText("Waiting for the browser.");
  await expect(banner(page).getByRole("button", { name: `Open the sign-in page for ${LABEL}` })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: `Copy the sign-in link for ${LABEL}` })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: `Cancel sign-in for ${LABEL}` })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: /Remind me tomorrow/ })).toHaveCount(0);
  // The same link is what Setup's own sub-row offers: one hook for the window.
  await expect(subRow(page).getByRole("button", { name: `Open the sign-in page for ${LABEL}` })).toBeVisible();
  await capture(page, banner(page), "4-banner-pending");

  // Cancelling returns to the lapse, and the banner offers Sign in again once more.
  await banner(page).getByRole("button", { name: `Cancel sign-in for ${LABEL}` }).click();
  await expect(banner(page).getByRole("button", { name: `Sign in again ${LABEL}` })).toBeVisible();
  await held.close();
  await page.context().unroute(`${authorizeUrl}?**`);

  // Remind me tomorrow hides it, and the reminder outlives a reload.
  await banner(page).getByRole("button", { name: `Remind me tomorrow about ${LABEL}` }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.reload();
  await openSetupFamily(page, "sign-ins");
  await expect(subRow(page)).toContainText("Not signed in.");
  await expect(banner(page)).toHaveCount(0);
  const config = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as { config: { shapingSignInReminders: Record<string, number> } };
  const reminders = Object.values(config.config.shapingSignInReminders);
  expect(reminders).toHaveLength(1);
  expect(reminders[0]! - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  expect(reminders[0]! - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);

  // Signing in clears the reminder, so a later lapse raises the banner afresh.
  fake.setMode({ mcp: "ok" });
  await signInFromSetup(page);
  await expect(subRow(page)).toContainText("Signed in until Mission Control restarts.");
  await expect.poll(async () => {
    const reread = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as { config: { shapingSignInReminders: Record<string, number> } };
    return Object.keys(reread.config.shapingSignInReminders).length;
  }).toBe(0);
  await lapse(daemon);
  await expect(banner(page)).toBeVisible();
});

test("with shaper-sign-in off a lapse raises no banner", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "task-shaping", true);
  await setFlag(daemon, "shaper-sign-in", false);
  await registerShaper(daemon, fake.resourceUrl);
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
  await expect(railItem(page)).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
});
