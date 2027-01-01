import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { evidence } from "../fixtures/copilot.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { PluginGitHost, approvePlugin, heading, pages, sampleFolder, standInForDesktop, stats } from "../fixtures/plugins.ts";
import { expect, test } from "../fixtures/test.ts";

// Newer versions of a plugin: from a Git link, with the list of changed files and the way back, and
// from a folder somebody is editing. Git is real behind a stand-in host. The approving click is
// stood in for, and has its own desktop test in `test/ui-plugin-service-electron.test.ts`.

const SAMPLE = fileURLToPath(new URL("../fixtures/plugins/sample", import.meta.url));
const SECTION = "io.github.teamupstart.mission-control";
const capture = evidence("plugin-updates");

const edit = (folder: string, path: string, from: string, to: string) => {
  const file = join(folder, path);
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${path} does not hold ${from}`);
  writeFileSync(file, text.replace(from, to));
};
async function openPlugins(page: Page): Promise<void> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: /^Settings\b/ }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
}

test.describe("from a Git link", () => {
  test.use({ daemonEnv: { MC_E2E_PLUGIN_GIT_HOST: "1" } });

  test("a plugin is added from a link, offers an update with its changed files, and goes back and forward", async ({ dashboard, daemon }) => {
    await setFeatureFlag(daemon.baseURL, "plugins", true);
    const host = new PluginGitHost(daemon);
    cpSync(SAMPLE, host.folder, { recursive: true });
    const first = host.publish();
    await standInForDesktop(dashboard, daemon);
    await dashboard.reload();
    await openPlugins(dashboard);

    const add = async (link: string) => {
      await dashboard.getByLabel("Plugin folder or Git link").fill(link);
      await dashboard.getByRole("button", { name: "Add plugin" }).click();
    };
    // In parts, so this file holds nothing shaped like a real sign-in.
    await add(host.link.replace("//", `//${["someone", "made-up"].join(":")}@`));
    await expect(dashboard.getByRole("alert")).toContainText("This link has a user name or password in it.");
    await add(`${host.link}#:nowhere`);
    await expect(dashboard.getByRole("alert")).toContainText('There is no folder "nowhere" in this repository.');
    await add(`${host.link}#main:plugins/board`);
    const dialog = dashboard.getByRole("dialog", { name: "Approve Acme Board 1.0.0?" });
    await expect(dialog.getByRole("listitem").filter({ hasText: "From:" }))
      .toHaveText(`From: git.example.com/acme/board, folder plugins/board, commit ${first.slice(0, 7)}`);
    await expect(dialog.getByRole("region", { name: "Changed files" })).toHaveCount(0);
    await expectContentClearsBorder(dialog);
    await dialog.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = dashboard.getByRole("listitem", { name: "Acme Board" });
    await expect(row.getByText("On", { exact: true })).toBeVisible();
    await expect(row.getByText("Once a day from main. Checked just now.")).toBeVisible();
    await expect(row.getByRole("button", { name: "Go back" })).toHaveCount(0);

    // Nothing new, then a version with two files changed and one added.
    await row.getByRole("button", { name: "Check now" }).click();
    await expect(row.getByRole("button", { name: "Check now" })).toBeEnabled();
    await expect(row.getByText("Update available.")).toHaveCount(0);
    edit(host.folder, "plugin.json", '"version": "1.0.0"', '"version": "1.1.0"');
    edit(host.folder, `${SECTION}/stats.html`, "<h1>Acme Stats</h1>", "<h1>Acme Stats, improved</h1>");
    writeFileSync(join(host.folder, SECTION, "chart.js"), "// drawn later\n");
    const second = host.publish();
    await row.getByRole("button", { name: "Check now" }).click();
    await expect(row.getByText("Update available. Acme Board 1.1.0 is waiting for your approval. Acme Board 1.0.0 keeps running until then.")).toBeVisible();
    await row.getByText("3 files differ from the version you approved").click();
    await expect(dashboard.locator(".tooltip")).toHaveText("Show or hide the files that are added, changed or removed");
    const files = (within: typeof row) => within.getByRole("list", { name: "Changed files" }).getByRole("listitem");
    const changed = [`Added ${SECTION}/chart.js`, `Changed ${SECTION}/stats.html`, "Changed plugin.json"];
    await expect(files(row)).toHaveText(changed);
    await capture(dashboard, "update-available");

    // The approved version is still the one that runs.
    await pages(dashboard).getByRole("button", { name: "Stats" }).click();
    await expect(stats(dashboard).getByRole("heading", { name: "Acme Stats", exact: true })).toBeVisible();
    await openPlugins(dashboard);
    await row.getByRole("button", { name: "Review" }).click();
    const update = dashboard.getByRole("dialog", { name: "Approve Acme Board 1.1.0?" });
    await expect(update.getByText(`commit ${second.slice(0, 7)}`)).toBeVisible();
    await expect(files(update)).toHaveText(changed);
    await expectContentClearsBorder(update);
    await capture(dashboard, "changed-files");
    await update.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(update).toHaveCount(0);
    await expect(row.getByRole("heading", { name: "Acme Board 1.1.0" })).toBeVisible();
    await expect(row.getByText("Update available.")).toHaveCount(0);

    // Back and forward need no approval, and a check does not offer again what was left.
    await row.getByRole("button", { name: "Go back" }).hover();
    await expect(dashboard.locator(".tooltip")).toHaveText(`Run Acme Board 1.0.0, commit ${first.slice(0, 7)}. You approved it already`);
    await capture(dashboard, "go-back");
    await row.getByRole("button", { name: "Go back" }).click();
    await expect(row.getByRole("heading", { name: "Acme Board 1.0.0" })).toBeVisible();
    await row.getByRole("button", { name: "Check now" }).click();
    await expect(row.getByRole("button", { name: "Check now" })).toBeEnabled();
    await expect(row.getByText("Update available.")).toHaveCount(0);
    await capture(dashboard, "after-going-back");
    await row.getByRole("button", { name: "Go forward" }).click();
    await expect(row.getByRole("heading", { name: "Acme Board 1.1.0" })).toBeVisible();
    await pages(dashboard).getByRole("button", { name: "Stats" }).click();
    await expect(stats(dashboard).getByRole("heading", { name: "Acme Stats, improved" })).toBeVisible();
  });

  test("a check that is never answered gives its button back and says so", async ({ dashboard, daemon }) => {
    const host = new PluginGitHost(daemon);
    cpSync(SAMPLE, host.folder, { recursive: true });
    host.publish();
    await approvePlugin(daemon, `${host.link}#main:plugins/board`);
    // The real deadline, ended early by the test.
    await dashboard.addInitScript(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => {
        if (ms !== 90_000) return timeout(ms);
        const deadline = new AbortController();
        window.addEventListener("fixture:check-deadline", () => deadline.abort(new DOMException("Timed out.", "TimeoutError")), { once: true });
        return deadline.signal;
      };
    });
    const asked = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    await dashboard.route("**/api/plugins/*/check", async (route) => {
      asked.resolve();
      await finish.promise;
      await route.abort().catch(() => {});
    }, { times: 1 });
    try {
      await dashboard.reload();
      await openPlugins(dashboard);
      const row = dashboard.getByRole("listitem", { name: "Acme Board" });
      const check = row.getByRole("button", { name: /^Check/ });
      await check.click();
      await asked.promise;
      await expect(check).toBeDisabled();
      await dashboard.evaluate(() => window.dispatchEvent(new Event("fixture:check-deadline")));
      await expect(row.getByText("Mission Control did not answer in time. Try again.")).toBeVisible();
      await expect(check).toBeEnabled();
      // The next one is answered, and clears what the last one said.
      await check.click();
      await expect(row.getByText("Mission Control did not answer in time. Try again.")).toHaveCount(0);
      await expect(check).toBeEnabled();
    } finally {
      finish.resolve();
    }
  });
});

test("an edited folder is noticed on the plugin's page and in Settings, and loads with one click", async ({ dashboard, daemon }) => {
  await standInForDesktop(dashboard, daemon);
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  const folder = sampleFolder(daemon);
  await approvePlugin(daemon, folder);
  await pages(dashboard).getByRole("button", { name: "Stats" }).click();
  await expect(heading(dashboard)).toBeVisible();
  const notice = dashboard.getByRole("region", { name: "Files changed" });
  await expect(notice).toHaveCount(0);

  edit(folder, `${SECTION}/stats.html`, "<h1>Acme Stats</h1>", "<h1>Acme Stats, edited</h1>");
  await expect(notice).toBeVisible();
  // Still the approved page, in the room the notice left it.
  await expect(stats(dashboard).getByRole("heading", { name: "Acme Stats", exact: true })).toBeVisible();
  const [above, frame] = await Promise.all([notice.boundingBox(), dashboard.locator("iframe").boundingBox()]);
  expect(frame!.y).toBeGreaterThanOrEqual(above!.y + above!.height - 1);
  await capture(dashboard, "load-changes");
  await notice.getByRole("button", { name: "Load changes" }).click();
  await expect(stats(dashboard).getByRole("heading", { name: "Acme Stats, edited" })).toBeVisible();
  await expect(notice).toHaveCount(0);

  // A half-finished edit says what is wrong and offers nothing to load.
  const manifest = readFileSync(join(folder, "plugin.json"), "utf8");
  writeFileSync(join(folder, "plugin.json"), "{");
  await openPlugins(dashboard);
  const row = dashboard.getByRole("listitem", { name: "Acme Board" });
  await expect(row.getByText("Files changed, and cannot be loaded yet. plugin.json is not valid JSON.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Load changes" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Check now" })).toHaveCount(0);
  writeFileSync(join(folder, "plugin.json"), manifest.replace('"version": "1.0.0"', '"version": "1.0.1"'));
  await row.getByRole("button", { name: "Load changes" }).click();
  await expect(row.getByRole("heading", { name: "Acme Board 1.0.1" })).toBeVisible();
  await row.getByRole("button", { name: "Go back" }).click();
  await expect(row.getByRole("heading", { name: "Acme Board 1.0.0" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Load changes" })).toHaveCount(0);
});

test("a failed load is said only for the plugin and the edit it was about", async ({ dashboard, daemon }) => {
  await standInForDesktop(dashboard, daemon);
  await dashboard.route("**/api/plugins/*/load", (route) => route.fulfill({ status: 409, json: { error: "The files changed again." } }));
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  const folders = [sampleFolder(daemon), sampleFolder(daemon, "second-board", "Second Board")] as const;
  const first = await approvePlugin(daemon, folders[0]);
  const second = await approvePlugin(daemon, folders[1]);
  for (const folder of folders) edit(folder, `${SECTION}/stats.html`, "<h1>Acme Stats</h1>", "<h1>Acme Stats, edited</h1>");
  const notice = dashboard.getByRole("region", { name: "Files changed" });
  const fail = async () => {
    await notice.getByRole("button", { name: "Load changes" }).click();
    await expect(notice.getByRole("alert")).toHaveText("The files changed again.");
  };

  await dashboard.goto(`${daemon.baseURL}/#/plugins/${first.id}/stats`);
  await fail();
  await dashboard.goto(`${daemon.baseURL}/#/plugins/${second.id}/stats`);
  await expect(dashboard.locator(`iframe[src*="${second.id}"]`)).toBeVisible();
  await expect(notice.getByRole("button", { name: "Load changes" })).toBeVisible();
  await expect(notice.getByRole("alert")).toHaveCount(0);

  // Taking the edit back ends the failure with it, so the next edit starts clean.
  await fail();
  edit(folders[1], `${SECTION}/stats.html`, "<h1>Acme Stats, edited</h1>", "<h1>Acme Stats</h1>");
  await expect(notice).toHaveCount(0);
  edit(folders[1], `${SECTION}/stats.html`, "<h1>Acme Stats</h1>", "<h1>Acme Stats, edited twice</h1>");
  await expect(notice.getByRole("button", { name: "Load changes" })).toBeVisible();
  await expect(notice.getByRole("alert")).toHaveCount(0);
});

test("a browser tab says the desktop app is needed to load changes", async ({ dashboard, daemon }) => {
  const folder = sampleFolder(daemon);
  await approvePlugin(daemon, folder);
  // As the desktop app's own daemon answers. The fixture's daemon was started by itself.
  await dashboard.route("**/api/plugins/*/folder", async (route) => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), approval: "app" } });
  });
  await openPlugins(dashboard);
  edit(folder, `${SECTION}/stats.html`, "<h1>Acme Stats</h1>", "<h1>Acme Stats, edited</h1>");
  const row = dashboard.getByRole("listitem", { name: "Acme Board" });
  await expect(row.getByText("Files changed. Open the desktop app to approve this plugin.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Load changes" })).toHaveCount(0);
});
