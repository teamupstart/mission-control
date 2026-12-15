import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

// The shipped defaults: no stored flag choice, so Advanced's "turned off" counts only this spec's own.
test.use({ shippedFlagDefaults: true });

test("Inspector review recovery is on by default under Advanced, no longer opt-in, and an off survives a reload", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const advanced = page.getByRole("button", { name: /Advanced/ });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await advanced.click();
  const row = page.locator('#feature-flags-advanced [data-anchor="feature-flags/inspector-review-recovery"]');
  const toggle = row.getByRole("button", { name: /^Inspector review recovery:/ });
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: on");
  // It was the one opt-in preview of its group; at default-on Enable all has nothing to leave off.
  await expect(row.getByText("Opt-in: Enable all leaves this off. Turn it on here.")).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("inspector-review-recovery");
    mkdirSync(dir, { recursive: true });
    await row.screenshot({ path: join(dir, "default-on.png") });
  }
  await toggle.click();
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: off");
  await expect.poll(async () => (await (await fetch(`${daemon.baseURL}/api/feature-flags`)).json() as {
    config: { overrides: Record<string, boolean> };
  }).config.overrides["inspector-review-recovery"]).toBe(false);
  await page.reload();
  await expect(advanced).toContainText("1 turned off");
  await advanced.click();
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: off");
});
