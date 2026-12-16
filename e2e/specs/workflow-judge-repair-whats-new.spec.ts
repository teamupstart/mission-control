import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-whats-new-judge-limits-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("the shipped judge repair limits card follows the preview flag for an upgraded operator", async ({
  context, daemon, dashboard,
}) => {
  const otherCards = WHATS_NEW_CARDS.filter(c => c.id !== "workflow-judge-repair-limits-preview").map(c => c.id);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    `UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`,
  ).run(JSON.stringify(otherCards)));
  await daemon.restart();

  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  const card = dashboard.getByRole("article", { name: "Repair limits for individual judges" });
  await expect(card).toBeVisible();

  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await settings.getByRole("button", { name: /Advanced/ }).click();
  const flag = settings.getByRole("button", { name: /^Workflow judge repair limits:/ });
  await expect(card).toContainText("15 repair rounds overall and skip each judge after 7 unsuccessful repair rounds");
  if (process.env.MC_E2E_EVIDENCE) {
    const evidence = artifactsDir("whats-new");
    mkdirSync(evidence, { recursive: true });
    await card.screenshot({ path: evidence + "workflow-judge-repair-limits-default-on.png", animations: "disabled" });
  }

  await flag.click();
  await expect(card).toHaveCount(0);
  await flag.click();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Dismiss" }).click();
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
