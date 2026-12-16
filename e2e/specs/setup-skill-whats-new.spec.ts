import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-whats-new-setup-skill-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("the setup skill card appears after upgrade, opens Skills settings and stays retired", async ({ daemon, dashboard }) => {
  const otherCards = WHATS_NEW_CARDS.filter(c => c.id !== "setup-skill-every-package").map(c => c.id);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    `UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`,
  ).run(JSON.stringify(otherCards)));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();

  // The card has no feature flag: a shipped skill is switched by its own row in Settings.
  const card = dashboard.getByRole("article", { name: "Set up every package for agents" });
  await expect(card).toContainText("In a session that can start subagents, /setup now covers every code package of a repository in one run.");
  await expect(card).toContainText("the session records them in that package's AGENTS.md");
  await expect(card.getByText("v2.6.0")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("setup-skill-whats-new");
    mkdirSync(dir, { recursive: true });
    await card.screenshot({ path: dir + "announcement.png", animations: "disabled" });
  }

  // The shortcut lands on the Skills page, where the /setup row is.
  await card.getByRole("button", { name: "Open Skills settings" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/skills$/);
  await expect(dashboard.getByRole("checkbox", { name: /^Enable \/setup in every .* session Mission Control starts$/ })).toBeVisible();

  // Following the shortcut retired the card in this window and after a reload.
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
