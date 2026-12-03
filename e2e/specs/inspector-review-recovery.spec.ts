import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

test("the operator can opt in to Inspector review recovery from Settings", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const toggle = page.getByRole("button", { name: /^Inspector review recovery:/ });
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: off");
  await toggle.click();
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: on");
  await page.reload();
  await expect(toggle).toHaveAccessibleName("Inspector review recovery: on");
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("inspector-review-recovery");
    mkdirSync(dir, { recursive: true });
    await page.locator('[data-anchor="feature-flags/inspector-review-recovery"]')
      .screenshot({ path: join(dir, "preview.png") });
  }
});
