import { test, expect } from "../fixtures/test.ts";

test("Timed live runs is an operator preview that persists and updates peer windows", async ({ dashboard: page, context, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  const toggle = page.getByRole("button", { name: /^Timed live runs:/ });
  const peerToggle = peer.getByRole("button", { name: /^Timed live runs:/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Allow MISSION_LIVE_DURATION to limit new work, drain active work and shut down cleanly. Takes effect at daemon startup.")).toBeVisible();
  await toggle.click();
  await expect(peerToggle).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const health = await fetch(`${daemon.baseURL}/api/health`).then(response => response.json());
  expect(health.liveRun, "a flag change cannot install or reset an instance deadline").toBe("unbounded");
  await peerToggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});
