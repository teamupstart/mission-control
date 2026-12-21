import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * The Inbox's What's new card, from the shipped registry, as an operator upgrading to 2.6.0 sees
 * it: it follows the `inbox-title-bar` flag, which is on by default, and its shortcut opens
 * Settings > Inbox. No stored flag choice, so the fixture seeds nothing.
 */
test.use({ shippedFlagDefaults: true });

const bundle = resolve("dist/server", `e2e-whats-new-inbox-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("the shipped Inbox card shows for an upgraded operator, follows the inbox-title-bar flag, and opens Settings > Inbox", async ({
  context, daemon, dashboard,
}) => {
  // An upgraded install with earlier cards already seen so this card sits at the top of the deck.
  const otherCards = WHATS_NEW_CARDS.filter(c => c.id !== "inbox-title-bar-default-on").map(c => c.id);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    `UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`,
  ).run(JSON.stringify(otherCards)));
  await daemon.restart();
  expect((await (await fetch(daemon.baseURL + "/api/feature-flags")).json()).config).toEqual({ enableAll: false, overrides: {} });

  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  const card = dashboard.getByRole("article", { name: "One Inbox in the title bar" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("one Inbox mark at the end of the title bar: click it or press i to open the Inbox");
  // The card is the upgrade's one in-product notice that muted agents' reports come back.
  await expect(card).toContainText("reports from agents you muted are listed again");
  const shortcut = card.getByRole("button", { name: "Open Inbox settings" });
  await expect(shortcut).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const evidence = artifactsDir("whats-new");
    mkdirSync(evidence, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await card.screenshot({ path: evidence + "inbox-title-bar-default-on-card.png", animations: "disabled" });
    await dashboard.screenshot({ path: evidence + "inbox-title-bar-default-on-fleet.png", animations: "disabled" });
  }

  // The card follows the flag in every window: an operator's off hides it without dismissing it.
  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await settings.getByRole("button", { name: /Advanced/ }).click();
  const flag = settings.getByRole("button", { name: /^Inbox in the title bar:/ });
  await expect(flag).toHaveAccessibleName("Inbox in the title bar: on");
  await flag.click();
  await expect(flag).toHaveAccessibleName("Inbox in the title bar: off");
  await expect(card).toHaveCount(0);
  await flag.click();
  await expect(flag).toHaveAccessibleName("Inbox in the title bar: on");
  await expect(card).toBeVisible();
  await settings.close();

  // Its shortcut opens Settings > Inbox and retires the card.
  await shortcut.click();
  await expect(dashboard).toHaveURL(/#\/settings\/inbox$/);
  await expect(dashboard.getByRole("region", { name: "Inbox", exact: true })).toBeVisible();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
