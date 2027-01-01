import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { approvePlugin, heading, pages, sampleFolder, stats } from "../fixtures/plugins.ts";
import { api } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

// A plugin's page in an endless loop, in a file of its own for what it needs of the browser.
test.use({
  // Desktop Chrome gives a sealed frame a process of its own. The headless browser does not unless
  // asked, and one process for both would let a stuck page stop the dashboard as well.
  launchOptions: { args: ["--site-per-process"] },
  // A trace or a screenshot takes in every frame, and would wait for the stuck one.
  trace: "off",
  screenshot: "off",
});

test("a page that stops answering leaves Mission Control usable, says so, and goes when it is turned off", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await pages(dashboard).getByRole("button", { name: "Stats" }).click();
  await expect(heading(dashboard)).toBeVisible();
  await stats(dashboard).locator("body").evaluate(() => { setTimeout(() => { for (;;); }, 50); });

  const notice = dashboard.getByRole("alert", { name: "Plugin stopped responding" });
  await expect(notice.getByRole("heading", { name: "Acme Board stopped responding" })).toBeVisible({ timeout: 30_000 });
  // A browser tab cannot end the page's process, so it says what does.
  await expect(notice).toContainText("close this tab and open Mission Control in a new one");
  await expect(notice.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await dashboard.keyboard.press("ControlOrMeta+k");
  await expect(dashboard.getByRole("dialog", { name: "Search everything" })).toBeVisible();
  await dashboard.keyboard.press("Escape");

  await notice.getByRole("button", { name: "Turn off" }).click();
  await expect(dashboard.getByRole("heading", { name: "Acme Board" })).toBeVisible();
  await expect(dashboard.getByText("This plugin is turned off.")).toBeVisible();
  await expect(dashboard.locator("iframe")).toHaveCount(0);
  await expect(pages(dashboard).getByRole("button")).toHaveCount(4);
  const { plugins }: { plugins: { id: string; enabled: boolean }[] } = await api(daemon, "/api/plugins");
  expect(plugins.find(({ id }) => id === plugin.id)?.enabled).toBe(false);

  await setFeatureFlag(daemon.baseURL, "plugins", false);
  await expect(dashboard).toHaveURL(/#\/fleet$/);
});
