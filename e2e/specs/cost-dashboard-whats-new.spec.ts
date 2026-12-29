import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { COST_DASHBOARD_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-cost-dashboard-release-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.9.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle }, shippedFlagDefaults: true });

test("the cost dashboard announcement follows its preview and opens the dashboard", async ({ daemon, dashboard }) => {
  await daemon.shutdown();
  const seen = WHATS_NEW_CARDS.filter((card) => card.id !== "cost-dashboard-preview").map((card) => card.id);
  withDaemonDb(daemon, (db) => db.prepare(
    "UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'",
  ).run(JSON.stringify(seen)));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  const card = dashboard.getByRole("article", { name: "See what a merged pull request costs" });
  await expect(card).toHaveCount(0);

  const enabled = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: COST_DASHBOARD_FLAG_ID, enabled: true },
  });
  expect(enabled.ok()).toBe(true);
  await expect(card).toContainText("Its insight cards point out what is worth looking at");
  await expect(card.getByText("v2.9.0", { exact: true })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("cost-dashboard-whats-new");
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: dir + "whats-new-card.png", animations: "disabled" });
  }

  await card.getByRole("button", { name: "Open the cost dashboard" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/cost$/);
  await expect(dashboard.getByRole("region", { name: "Insights", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
