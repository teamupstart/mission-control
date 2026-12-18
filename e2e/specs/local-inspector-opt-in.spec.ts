import { mkdirSync } from "node:fs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

const localReview = "Review in the workflow before the pull request opens";

test("upgrade switches Local Inspector off and Enable all leaves automatic recovery off until individual opt-in", async ({ dashboard, daemon }) => {
  // The state an alpha operator left before this release: Enable all on, and the old id switched on.
  const pinnedOff = { "automatic-worktree-cleanup": false };
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    "INSERT INTO app_config (key, value) VALUES ('featureFlags', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(JSON.stringify({ enableAll: true, overrides: { ...pinnedOff, "local-inspector": true } })));
  await daemon.restart();

  await dashboard.goto(daemon.baseURL + "/#/settings/feature-flags");
  const master = dashboard.getByRole("checkbox", { name: /Enable all feature flags/ });
  await expect(master).toBeChecked();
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
  const readConfig = async () => {
    const response = await fetch(daemon.baseURL + "/api/feature-flags");
    return (await response.json() as { config: { enableAll: boolean; overrides: Record<string, boolean> } }).config;
  };
  const localOnly = { ...pinnedOff, "local-inspector-opt-in": true };
  await master.uncheck();
  await expect(dashboard.getByRole("button", { name: "Task shaping: off" })).toBeVisible();
  await expect.poll(readConfig).toEqual({ enableAll: false, overrides: localOnly });
  await expect(recovery).toHaveAccessibleName("Automatic Local Inspector recovery: off");
  await master.click();
  await dashboard.getByRole("button", { name: "Keep them off" }).click();
  await expect.poll(readConfig).toEqual({ enableAll: true, overrides: localOnly });
  await expect(master).toBeChecked();
  await expect(dashboard.getByRole("button", { name: "Task shaping: on" })).toBeVisible();
  await expect(recovery).toHaveAccessibleName("Automatic Local Inspector recovery: off");
  if (process.env.MC_E2E_EVIDENCE) {
    const filter = dashboard.getByRole("textbox", { name: "Filter feature flags" });
    await filter.fill("Local Inspector");
    await dashboard.getByRole("region", { name: "Feature flags" }).screenshot({
      path: artifactsDir("local-inspector-opt-in") + "automatic-off-under-enable-all.png",
    });
    await filter.clear();
  }
  await recovery.press("Space");
  await expect(recovery).toHaveAccessibleName("Automatic Local Inspector recovery: on");
  await expect.poll(readConfig).toEqual({ enableAll: true, overrides: { ...localOnly, "local-inspector-recovery": true } });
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
