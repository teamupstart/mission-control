import type { Page } from "@playwright/test";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { evidence } from "../fixtures/copilot.ts";
import { approvePlugin, heading, pages, sampleFolder, stats } from "../fixtures/plugins.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

// A plugin's page: the three ways to it, its live data and colours, the keys it passes on, and
// loading it again. A page stuck in a loop is in `plugin-page-stuck.spec.ts`, and what a page cannot
// reach is in `test/ui-plugin-frame-electron.test.ts`.

const capture = evidence("plugin-page");
const count = (page: Page, label: string) => stats(page).getByRole("list", { name: "Counts" }).getByRole("listitem").filter({ hasText: label }).locator("strong");
const background = (page: Page) => stats(page).locator("body").evaluate((body) => getComputedStyle(body).backgroundColor);
/** A color custom property of the dashboard, as the browser resolves it. */
const dashboardColor = (page: Page, token: string) => page.evaluate((name) => {
  const probe = document.body.appendChild(document.createElement("i"));
  probe.style.color = `var(${name})`;
  const { color } = getComputedStyle(probe);
  probe.remove();
  return color;
}, token);

test("a plugin's page opens from the title bar, the palette and a link, and shows live work in the operator's skin", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await expect(pages(dashboard).getByRole("button")).toHaveCount(4);
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));

  await pages(dashboard).getByRole("button", { name: "Stats" }).click();
  await expect(heading(dashboard)).toBeVisible();
  await expect(dashboard).toHaveURL(new RegExp(`#/plugins/${plugin.id}/stats$`));
  await expect(pages(dashboard).getByRole("button", { name: "Stats" })).toHaveAttribute("aria-current", "page");
  await expect(count(dashboard, "Sessions")).toHaveText("0");
  await expect(stats(dashboard).getByText("No sessions are running.")).toBeVisible();

  await pages(dashboard).getByRole("button", { name: "Fleet" }).click();
  await expect(dashboard.locator("iframe")).toHaveCount(0);
  await dashboard.keyboard.press("Meta+k");
  const palette = dashboard.getByRole("dialog", { name: "Search everything" });
  await palette.getByRole("combobox").fill("acme board");
  await palette.getByRole("option", { name: /Stats/ }).first().click();
  await expect(heading(dashboard)).toBeVisible();

  await dashboard.goto("about:blank");
  await dashboard.goto(`${daemon.baseURL}/#/plugins/${plugin.id}/stats`);
  await expect(heading(dashboard)).toBeVisible();

  // Live: a session starts and a task is added while the page stays open.
  await heading(dashboard).evaluate((element) => { element.dataset.same = "yes"; });
  await dispatch(daemon, "Parser count");
  await expect(count(dashboard, "Sessions")).toHaveText("1");
  await expect(stats(dashboard).getByRole("row", { name: /Parser count/ })).toContainText("Idle", { ignoreCase: true });
  await expect(count(dashboard, "Tasks to do")).toHaveText("0");
  await api(daemon, "/api/tasks", { title: "Write it up", intent: "Write up the count", kind: "ship", repoRoot: daemon.repo, agent: "claude", backlog: true });
  await expect(count(dashboard, "Tasks to do")).toHaveText("1");
  await expect(heading(dashboard)).toHaveAttribute("data-same", "yes");

  // The skin, with no reload.
  const dark = await background(dashboard);
  expect(dark).toBe(await dashboardColor(dashboard, "--bg"));
  await capture(dashboard, "stats-dark");
  await api(daemon, "/api/ui/config", { skin: "daylight" }, "PUT");
  await expect.poll(() => background(dashboard)).not.toBe(dark);
  expect(await background(dashboard)).toBe(await dashboardColor(dashboard, "--bg"));
  expect(await stats(dashboard).locator("html").evaluate((root) => getComputedStyle(root).colorScheme)).toBe("light");
  await expect(heading(dashboard)).toHaveAttribute("data-same", "yes");
  await capture(dashboard, "stats-light");

  // What it keeps for itself is there next time.
  await stats(dashboard).getByLabel("Note").fill("ask about lexers");
  await stats(dashboard).getByRole("button", { name: "Save" }).click();
  await expect(stats(dashboard).getByText("Saved")).toBeVisible();
  await dashboard.reload();
  await expect(stats(dashboard).getByLabel("Note")).toHaveValue("ask about lexers");

  // Its button opens the session in Mission Control.
  await stats(dashboard).getByRole("button", { name: "Parser count" }).click();
  await expect(dashboard).toHaveURL(/#\/fleet$/);
  await expect(dashboard.locator(".console-detail")).toContainText("Parser count");
});

test("a shortcut pressed inside the page works, except while typing in it, and a window on top keeps the keyboard", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await approvePlugin(daemon, sampleFolder(daemon));
  await pages(dashboard).getByRole("button", { name: "Stats" }).click();
  await heading(dashboard).click();
  await dashboard.keyboard.press("Meta+k");
  const palette = dashboard.getByRole("dialog", { name: "Search everything" });
  await expect(palette.getByRole("combobox")).toBeFocused();
  await dashboard.keyboard.type("run");
  await expect(palette.getByRole("combobox")).toHaveValue("run");
  await dashboard.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // `w` opens the Library from anywhere but a text field.
  const note = stats(dashboard).getByLabel("Note");
  await note.click();
  await dashboard.keyboard.type("www");
  await expect(note).toHaveValue("www");
  await expect(heading(dashboard)).toBeVisible();
  // A field inside a custom element is one too.
  await stats(dashboard).locator("body").evaluate((body) => {
    const root = body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    root.innerHTML = '<input aria-label="Inner note">';
  });
  const inner = stats(dashboard).getByLabel("Inner note");
  await inner.click();
  await dashboard.keyboard.type("www");
  await expect(inner).toHaveValue("www");
  await expect(heading(dashboard)).toBeVisible();
  await heading(dashboard).click();
  await dashboard.keyboard.press("w");
  await expect(dashboard).toHaveURL(/#\/library$/);
});

test("Try again in the desktop app loads the page afresh", async ({ dashboard, daemon }) => {
  // The desktop app's one call for this, answered as it does once the stuck process has gone.
  await dashboard.addInitScript(() => {
    if (window !== window.top) return;
    Object.defineProperty(window, "missionDesktop", { configurable: true, value: {
      onOpenSettings: () => () => undefined,
      restartPluginFrames: async () => true,
    } });
  });
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  await approvePlugin(daemon, sampleFolder(daemon));
  // Without the helper script the page never says it is ready. Its background page keeps it: that
  // one failing too would load both again, and give this one its ten seconds afresh.
  const helper = "**/api/plugins/sdk/v1/mission-control.js";
  await dashboard.route(helper, (route) => (route.request().frame().url().endsWith("/stats.html") ? route.abort() : route.continue()));
  await pages(dashboard).getByRole("button", { name: "Stats" }).click();
  await expect(dashboard.getByRole("status").filter({ hasText: "Loading Stats" })).toBeVisible();
  const notice = dashboard.getByRole("alert", { name: "Plugin stopped responding" });
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(notice).toContainText("The rest of Mission Control is not affected.");
  await expect(dashboard.locator('iframe[title="Stats"]')).toBeHidden();
  await capture(dashboard, "stopped-desktop");
  await dashboard.unroute(helper);
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect(heading(dashboard)).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("several pages share one button that lists them", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await approvePlugin(daemon, sampleFolder(daemon));
  await approvePlugin(daemon, sampleFolder(daemon, "second-board", "Second Board"));
  await pages(dashboard).getByRole("button", { name: "Plugins" }).click();
  const list = dashboard.getByRole("list", { name: "Plugin pages" });
  await expect(list.getByRole("button", { name: "Stats Second Board" })).toBeVisible();
  await capture(dashboard, "list");
  await list.getByRole("button", { name: "Stats Acme Board" }).click();
  await expect(heading(dashboard)).toBeVisible();
  await expect(pages(dashboard).getByRole("button", { name: "Plugins" })).toHaveAttribute("aria-current", "page");
});

test("switching from one page to another never shows the new frame before it is ready", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  const first = await approvePlugin(daemon, sampleFolder(daemon));
  const second = await approvePlugin(daemon, sampleFolder(daemon, "second-board", "Second Board"));
  await dashboard.goto(`${daemon.baseURL}/#/plugins/${first.id}/stats`);
  const page = dashboard.getByRole("main", { name: "Stats" });
  await expect(page).toHaveClass(/is-ready/);
  const states = await dashboard.evaluate((id) => new Promise<string[]>((resolve) => {
    // Called after the change to the page and before it is painted.
    new MutationObserver((_changes, observer) => {
      const frame = document.querySelector<HTMLIFrameElement>(".plugin-frame");
      if (!frame?.src.includes(id)) return;
      observer.disconnect();
      resolve([frame.closest(".plugin-page")!.className, getComputedStyle(frame).visibility]);
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
    location.hash = `#/plugins/${id}/stats`;
  }), second.id);
  expect(states).toEqual(["plugin-page is-loading", "hidden"]);
  await expect(page).toHaveClass(/is-ready/);
});
