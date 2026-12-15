import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-whats-new-inbox-voice-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("the Inbox voice card appears on opt-in after upgrade and stays dismissed", async ({ context, daemon, dashboard }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  const card = dashboard.getByRole("article", { name: "Answer Inbox questions by voice" });
  await expect(card).toHaveCount(0);

  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await settings.getByRole("textbox", { name: "Filter feature flags" }).fill("Voice form fill");
  const flag = settings.getByRole("button", { name: /^Voice form fill:/ });
  await flag.click();
  await expect(card).toContainText("Say “Inbox” outside a text field");
  await expect(card).toContainText("“stop” to cancel the two-second countdown");
  await expect(card.getByText("v2.6.0")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("voice-form-inbox");
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: dir + "announcement.png", animations: "disabled" });
  }
  await flag.click();
  await expect(card).toHaveCount(0);
  await flag.click();
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toHaveCount(0);
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
