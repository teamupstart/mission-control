import { test, expect } from "../fixtures/test.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The `one-press-shortcuts` preview's Settings row, and the daemon answering the mod by it: nothing
// while Headless mode is off, and live, with no restart, once both are on.

test("one-press shortcuts: its Settings row reaches the mod's inbox answer only with Headless mode on", async ({ dashboard: page, daemon }) => {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  // The command-line surface may name a repository; a mod caller would need a registered session.
  const inbox = async () => {
    const answer = await fetch(`${daemon.baseURL}/dispatch/inbox?repo=${encodeURIComponent(daemon.repo)}`, { headers: { "x-harness-token": token, "x-harness-surface": "cli" } });
    // 404 is the Headless mode gate. Any other refusal carries no flag and must not read as "off".
    expect([200, 404]).toContain(answer.status);
    return (await answer.json()) as { onePressShortcuts?: boolean };
  };

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const row = page.getByRole("button", { name: /^One-press shortcuts:/ });
  const headless = page.getByRole("button", { name: /^Headless mode:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");

  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await headless.click();
  await expect(headless).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await inbox()).onePressShortcuts).toBe(true);

  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await inbox()).onePressShortcuts).not.toBe(true);
});
