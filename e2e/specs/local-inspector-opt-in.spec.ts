import { mkdirSync } from "node:fs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

const localReview = "Review in the workflow before the pull request opens";

test("upgrade switches Local Inspector off for an alpha operator who had it on, and only its own switch turns it back on", async ({ dashboard, daemon }) => {
  // The state an alpha operator left before this release: Enable all on, and the old id switched on.
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    "INSERT INTO app_config (key, value) VALUES ('featureFlags', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(JSON.stringify({ enableAll: true, overrides: { "local-inspector": true } })));
  await daemon.restart();

  await dashboard.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expect(dashboard.getByRole("checkbox", { name: /Enable all feature flags/ })).toBeChecked();
  await expect(dashboard.getByText(/except opt-in features/)).toBeVisible();
  const row = dashboard.locator(".feature-flag-row").filter({ hasText: "Local Inspector" }).filter({ hasText: "Review the submitted checkout" });
  const toggle = row.getByRole("button", { name: /^Local Inspector:/ });
  await expect(toggle).toHaveAccessibleName("Local Inspector: off");
  await expect(row.getByText("Opt-in: Enable all leaves this off. Turn it on here.")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const directory = artifactsDir("local-inspector-opt-in");
    mkdirSync(directory, { recursive: true });
    await row.screenshot({ path: directory + "row-off-under-enable-all.png" });
  }
  // Another preview still follows Enable all.
  await expect(dashboard.getByRole("button", { name: "Task shaping: on" })).toBeVisible();

  // The retired id is not a writable choice any more.
  const stale = await fetch(daemon.baseURL + "/api/feature-flags", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "local-inspector", enabled: true }),
  });
  expect(stale.status).toBe(400);

  await dashboard.goto(daemon.baseURL + "/#/settings/inspector");
  await expect(dashboard.getByRole("checkbox", { name: "Run GitHub Inspector" })).toBeVisible();
  await expect(dashboard.getByRole("checkbox", { name: localReview })).toHaveCount(0);

  await dashboard.goto(daemon.baseURL + "/#/settings/feature-flags");
  const recovery = dashboard.getByRole("button", { name: /^Automatic Local Inspector recovery:/ });
  await expect(recovery).toHaveAccessibleName("Automatic Local Inspector recovery: off");
  await toggle.click();
  await expect(toggle).toHaveAccessibleName("Local Inspector: on");
  const config = await (await fetch(daemon.baseURL + "/api/feature-flags")).json() as { config: { overrides: Record<string, boolean> } };
  expect(config.config.overrides).toEqual({ "local-inspector-opt-in": true });
  await recovery.press("Space");
  await expect(recovery).toHaveAccessibleName("Automatic Local Inspector recovery: on");
  if (process.env.MC_E2E_EVIDENCE) {
    await dashboard.locator(".feature-flag-row").filter({ has: recovery }).screenshot({
      path: artifactsDir("local-inspector-opt-in") + "automatic.png",
    });
  }
  await dashboard.goto(daemon.baseURL + "/#/library/commands/inspector");
  await expect(dashboard.getByText(/multiple calls and increase cost/)).toBeVisible();

  await dashboard.goto(daemon.baseURL + "/#/settings/inspector");
  await expect(dashboard.getByRole("checkbox", { name: localReview })).toBeVisible();
});
