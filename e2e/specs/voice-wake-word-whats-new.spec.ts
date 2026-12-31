import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { VOICE_WAKE_WORD_FLAG } from "../../src/shared/voice-wake-word.ts";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-voice-wake-word-release-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.11.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle }, shippedFlagDefaults: true });

test("the wake word announcement follows its preview and opens the setting's page", async ({ daemon, dashboard }) => {
  await daemon.shutdown();
  const seen = WHATS_NEW_CARDS.filter((card) => card.id !== "voice-wake-word-preview").map((card) => card.id);
  withDaemonDb(daemon, (db) => db.prepare(
    "UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'",
  ).run(JSON.stringify(seen)));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  const card = dashboard.getByRole("article", { name: "Say a word before voice acts" });
  await expect(card).toHaveCount(0);

  const enabled = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled: true },
  });
  expect(enabled.ok()).toBe(true);
  await expect(card).toContainText("“Houston, Steve, check the build.”");
  await expect(card.getByText("v2.11.0", { exact: true })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("voice-wake-word");
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: join(dir, "whats-new-card.png"), animations: "disabled" });
  }

  await card.getByRole("button", { name: "Open Voice settings" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/voice/);
  await expect(card).toHaveCount(0);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
