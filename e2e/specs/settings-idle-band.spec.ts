import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";

/**
 * Settings > Dispatch > "Hide the idle Mission Control row": the preference that turns off the
 * dim row headless mode draws above the Claude Code prompt while nothing needs the person.
 *
 * The band itself lives in a terminal, so what a browser can prove is the half a person
 * touches: the control is where Settings says it is, it starts off, it is stored in the
 * daemon (which hands it to the mod on the inbox answer), and it survives a reload.
 * The band's two states and the hidden case are covered by `test/home-dispatch-mod-core.test.ts`.
 */
const idleRowCheckbox = (page: Page): Locator =>
  page.getByRole("checkbox", { name: /^Hide the idle Mission Control row/ });

async function storedIdleBandHidden(baseURL: string): Promise<boolean> {
  const res = await fetch(`${baseURL}/api/ui/config`);
  const body = (await res.json()) as { config: { idleBandHidden: boolean } };
  return body.config.idleBandHidden;
}

test("the idle row switch starts off, is stored in the daemon, and survives a reload", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/dispatch`);

  const toggle = idleRowCheckbox(dashboard);
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(await storedIdleBandHidden(daemon.baseURL)).toBe(false);
  // The copy tells a person what hiding it does and what it never hides.
  await expect(dashboard.getByText(/Needs you|waiting or blocked/).first()).toBeVisible();

  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect.poll(() => storedIdleBandHidden(daemon.baseURL)).toBe(true);

  await dashboard.reload();
  await expect(idleRowCheckbox(dashboard)).toBeChecked();

  await idleRowCheckbox(dashboard).uncheck();
  await expect.poll(() => storedIdleBandHidden(daemon.baseURL)).toBe(false);
});
