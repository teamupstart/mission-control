import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

const bundle = resolve("dist/server", `e2e-whats-new-live-duration-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.7.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("the timed live run announcement explains startup opt-in and dismissal survives restart", async ({ daemon, dashboard, context }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  const card = dashboard.getByRole("article", { name: "Run for a set time, then finish safely" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("MISSION_LIVE_DURATION=1h30m");
  await expect(card).toContainText("active work finishes before shutdown, queued work waits for the next startup");
  await expect(card).toContainText("work waiting for your input can keep the run open");
  await expect(card).toContainText("leave the variable unset for an unbounded run");
  await expect(card.getByText("v2.7.0", { exact: true })).toBeVisible();
  // The deck also offers Dismiss all when other cards are unread. Exercise this card's own dismissal.
  const dismiss = card.getByRole("button", { name: "Dismiss", exact: true });
  await expect(dismiss).toBeEnabled();

  const peer = await context.newPage();
  await peer.goto(daemon.baseURL + "/#/fleet");
  const peerCard = peer.getByRole("article", { name: "Run for a set time, then finish safely" });
  await expect(peerCard).toBeVisible();
  await dismiss.click();
  await expect(card).toHaveCount(0);
  await expect(peerCard).toHaveCount(0);
  await expect.poll(async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/ui/config");
    const body = await response.json();
    return body.config.whatsNewSeen;
  }).toContain("daemon-timed-live-runs");

  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
  await expect(card).toHaveCount(0);
});
