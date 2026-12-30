import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { GITHUB_KIND_MAPPING_EDITOR_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-github-kind-mapping-release-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.8.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle }, shippedFlagDefaults: true });

test("the GitHub label mapping announcement shows by default, follows its flag, and opens Task sources", async ({ daemon, dashboard }) => {
  await daemon.shutdown();
  const seen = WHATS_NEW_CARDS.filter(card => card.id !== "github-kind-mapping-preview").map(card => card.id);
  withDaemonDb(daemon, db => db.prepare(
    "UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'",
  ).run(JSON.stringify(seen)));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  const card = dashboard.getByRole("article", { name: "Turn GitHub issue labels into task kinds" });
  await expect(card).toContainText("bug fixes, feature work, and documentation tasks");

  // Explicit off hides the card live; switching back on restores it.
  const disabled = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, enabled: false },
  });
  expect(disabled.ok()).toBe(true);
  await expect(card).toHaveCount(0);

  const enabled = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, enabled: true },
  });
  expect(enabled.ok()).toBe(true);
  await expect(card).toContainText("bug fixes, feature work, and documentation tasks");
  await expect(card).toContainText("Advanced settings");
  await expect(card.getByText("v2.8.0", { exact: true })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("task-source-kind-mapping");
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: dir + "whats-new-card.png", animations: "disabled" });
  }

  await card.getByRole("button", { name: "Open Task sources" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/task-sources$/);
  await expect(card).toHaveCount(0);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
