import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

const EVIDENCE_DIR = artifactsDir("work-stream-flag");

const EXPECTED_DESCRIPTION =
  "Group tasks and sessions across repositories into named streams, filter the fleet, and archive finished work. Switching this off keeps saved memberships and returns to an undivided fleet.";

test.use({ shippedFlagDefaults: true });

async function setSkin(baseURL: string, skin: "orca-dark" | "orca-light"): Promise<void> {
  const res = await fetch(`${baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skin }),
  });
  expect(res.ok).toBe(true);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE_DIR}${name}.png` });
}

test("Work streams flag row matches View 23 Option A in Orca Dark and Orca Light and toggles live across windows", async ({
  dashboard: page,
  context,
  daemon,
}) => {
  await setSkin(daemon.baseURL, "orca-dark");
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);

  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/feature-flags`);

  const filter = page.getByRole("textbox", { name: "Filter feature flags" });
  const peerFilter = peer.getByRole("textbox", { name: "Filter feature flags" });
  const pill = (win: Page) => win.getByRole("button", { name: /^Work streams:/ });

  // Default-on under Advanced: filter opens Advanced and shows On with View 23 Option A copy.
  await filter.fill("work-streams");
  await peerFilter.fill("work-streams");
  const row = page.locator(".feature-flag-row").filter({ hasText: "Work streams" });
  await expect(row).toHaveCount(1);
  await expect(row.locator("strong")).toHaveText("Work streams");
  await expect(row.locator("p").first()).toHaveText(EXPECTED_DESCRIPTION);
  await expect(pill(page)).toHaveAttribute("aria-pressed", "true");
  await expect(pill(page)).toContainText("On");
  await expect(pill(peer)).toHaveAttribute("aria-pressed", "true");

  // No custom sub-panel or direct 'Open Work streams' shortcut inside the row
  await expect(row.getByRole("button")).toHaveCount(1);

  const apiOn = await fetch(`${daemon.baseURL}/api/work-streams`);
  expect(apiOn.status).toBe(200);

  // On-state screenshot in Orca Dark
  await shoot(page, "orca-dark-on");

  // Toggle Off -> updates peer window live without reload and gates /api/work-streams
  await pill(page).click();
  await expect(pill(page)).toHaveAttribute("aria-pressed", "false");
  await expect(pill(page)).toContainText("Off");
  await expect(pill(peer)).toHaveAttribute("aria-pressed", "false");
  const apiOffDark = await fetch(`${daemon.baseURL}/api/work-streams`);
  expect(apiOffDark.status).toBe(404);
  await shoot(page, "orca-dark-off");

  // Toggle back On -> unlocks /api/work-streams again
  await pill(page).click();
  await expect(pill(page)).toHaveAttribute("aria-pressed", "true");
  await expect(pill(peer)).toHaveAttribute("aria-pressed", "true");

  // Verify Orca Light rendering (On and Off states)
  await setSkin(daemon.baseURL, "orca-light");
  await page.reload();
  await filter.fill("work-streams");
  await expect(row.locator("strong")).toHaveText("Work streams");
  await expect(row.locator("p").first()).toHaveText(EXPECTED_DESCRIPTION);
  await expect(pill(page)).toHaveAttribute("aria-pressed", "true");
  await shoot(page, "orca-light-on");

  await pill(page).click();
  await expect(pill(page)).toHaveAttribute("aria-pressed", "false");
  await expect(pill(peer)).toHaveAttribute("aria-pressed", "false");
  const apiOff = await fetch(`${daemon.baseURL}/api/work-streams`);
  expect(apiOff.status).toBe(404);
  await shoot(page, "orca-light-off");

  // With the flag off, Fleet hides the left rail, Dispatch omits the Work stream field, and #/work-streams is gated.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("navigation", { name: "Work streams switcher" })).toHaveCount(0);
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const offDispatch = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(offDispatch).toBeVisible();
  await expect(offDispatch.getByRole("button", { name: "Work stream" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.goto(`${daemon.baseURL}/#/work-streams`);
  await expect(page.getByRole("heading", { name: "Work streams", exact: true })).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);

  // Verify keyword searchability
  for (const query of ["cross-repo", "archive", "work streams"]) {
    await filter.fill(query);
    await expect(pill(page)).toBeVisible();
  }
});
