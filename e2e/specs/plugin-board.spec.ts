import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { evidence } from "../fixtures/copilot.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { approvePlugin, sampleFolder } from "../fixtures/plugins.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";
import type { Stall } from "../../src/shared/stall.ts";

// A plugin's board and conversation window in place of the built-in ones: choosing them, every
// combination of the two, what happens when one cannot be drawn, and getting it back.

const capture = evidence("plugin-board");
const HELPER = "**/api/plugins/sdk/v1/mission-control.js";

const board = (page: Page) => page.frameLocator('iframe[title="Acme Board"]');
const talk = (page: Page) => page.frameLocator('iframe[title="Acme Talk"]');
const layouts = (page: Page) => page.getByRole("radiogroup", { name: "Dashboard layout" });
const windows = (page: Page) => page.getByRole("radiogroup", { name: "Conversation window" });
const notice = (page: Page) => page.getByRole("status").filter({ hasText: "Showing the built-in" });
/** The built-in board's card, and the built-in window's message box. */
const card = (page: Page, name: string) => page.locator(".board .tile").filter({ hasText: name });
const messageBox = (page: Page) => page.getByPlaceholder(/^Reply to this session/);

async function openPickers(page: Page): Promise<void> {
  await page.goto(`${new URL(page.url()).origin}/#/settings/display`);
  await openDisplaySection(page, "Theme & layout");
}
async function capturePickers(page: Page, name: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await windows(page).evaluate((element) => element.scrollIntoView({ block: "center" }));
  await capture(page, name);
  await page.setViewportSize({ width: 1280, height: 720 });
}
const fleet = (page: Page) => page.goto(`${new URL(page.url()).origin}/#/fleet`);

test("the two pickers work apart, and each combination opens a session", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dispatch(daemon, "Parser count");
  await dashboard.reload();
  await openPickers(dashboard);
  await expect(layouts(dashboard).getByRole("radio")).toHaveCount(2);
  await expect(windows(dashboard)).toHaveCount(0);
  await approvePlugin(daemon, sampleFolder(daemon));
  await expect(layouts(dashboard).getByRole("radio", { name: "Board", exact: true })).toBeChecked();
  await expect(windows(dashboard).getByRole("radio", { name: "Built-in" })).toBeChecked();

  // A plugin board with the built-in conversation window. It chooses the Board layout as well.
  await layouts(dashboard).getByRole("radio", { name: "Console" }).check();
  await layouts(dashboard).getByRole("radio", { name: "Acme Board" }).click();
  await expect(layouts(dashboard).getByRole("radio", { name: "Acme Board" })).toBeChecked();
  await expect(windows(dashboard).getByRole("radio", { name: "Built-in" })).toBeChecked();
  await expect.poll(async () => (await api(daemon, "/api/ui/config")).config.layout).toBe("board");
  await fleet(dashboard);
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();
  await capture(dashboard, "plugin-board");
  await board(dashboard).getByRole("heading", { name: "Acme Board" }).evaluate((element) => { element.dataset.same = "yes"; });
  await board(dashboard).getByRole("button", { name: /Parser count/ }).click();
  await expect(messageBox(dashboard)).toBeVisible();
  await expect(dashboard.locator('iframe[title="Acme Board"]')).toBeHidden();
  await capture(dashboard, "plugin-board-built-in-window");
  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await expect(board(dashboard).getByRole("heading", { name: "Acme Board" })).toHaveAttribute("data-same", "yes");

  // Both.
  await openPickers(dashboard);
  await windows(dashboard).getByRole("radio", { name: "Acme Talk" }).click();
  await expect(windows(dashboard).getByRole("radio", { name: "Acme Talk" })).toBeChecked();
  await expect(layouts(dashboard).getByRole("radio", { name: "Acme Board" })).toBeChecked();
  await capturePickers(dashboard, "pickers");
  await fleet(dashboard);
  await board(dashboard).getByRole("button", { name: /Parser count/ }).click();
  await expect(talk(dashboard).getByRole("heading", { name: "Parser count" })).toBeVisible();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  await expect(talk(dashboard).getByRole("listitem").first()).toContainText("Parser count");
  await expect(messageBox(dashboard)).toHaveCount(0);
  await capture(dashboard, "plugin-window");

  // The built-in board with the plugin's window.
  await openPickers(dashboard);
  await layouts(dashboard).getByRole("radio", { name: "Board", exact: true }).click();
  await expect(layouts(dashboard).getByRole("radio", { name: "Board", exact: true })).toBeChecked();
  await fleet(dashboard);
  await expect(talk(dashboard).getByRole("heading", { name: "Parser count" })).toBeVisible();
  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await card(dashboard, "Parser count").locator(".tile-name").click();
  await expect(talk(dashboard).getByRole("heading", { name: "Parser count" })).toBeVisible();

  // The sidebar with every session, and then Console.
  await api(daemon, "/api/ui/config", { boardSidebarAllSessions: true }, "PUT");
  await dashboard.reload();
  await card(dashboard, "Parser count").locator(".tile-name").click();
  await expect(dashboard.getByRole("navigation", { name: "Sessions", exact: true })).toBeVisible();
  await expect(talk(dashboard).getByRole("heading", { name: "Parser count" })).toBeVisible();
  await openPickers(dashboard);
  await layouts(dashboard).getByRole("radio", { name: "Console" }).click();
  await fleet(dashboard);
  await dashboard.getByRole("navigation", { name: "Sessions", exact: true }).getByRole("button", { name: /Parser count/ }).first().click();
  await expect(talk(dashboard).getByRole("heading", { name: "Parser count" })).toBeVisible();
  await capture(dashboard, "plugin-window-console");

  // And neither.
  await openPickers(dashboard);
  await windows(dashboard).getByRole("radio", { name: "Built-in" }).click();
  await expect(windows(dashboard).getByRole("radio", { name: "Built-in" })).toBeChecked();
  await fleet(dashboard);
  await expect(messageBox(dashboard)).toBeVisible();
  await expect(dashboard.locator("iframe")).toHaveCount(0);
});

test("a plugin board keeps its own keys, hands on the rest, and shows its own empty screen and the search", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await chooseAll(dashboard, plugin.id);
  await expect(board(dashboard).getByText("Nothing is running.")).toBeVisible();
  await expect(dashboard.getByText("No agent sessions detected")).toHaveCount(0);

  await dispatch(daemon, "Parser count");
  await dispatch(daemon, "Lexer notes");
  const parser = board(dashboard).getByRole("button", { name: /Parser count/ });
  const lexer = board(dashboard).getByRole("button", { name: /Lexer notes/ });
  await expect(lexer).toBeVisible();
  // The slash opens the search box from inside the board too, where the title bar has folded it.
  await board(dashboard).getByRole("heading", { name: "Acme Board" }).click();
  await dashboard.keyboard.press("/");
  const filter = dashboard.getByPlaceholder("Filter (/)");
  await expect(filter).toBeFocused();
  await filter.fill("parser");
  await expect(board(dashboard).getByText('Searching for "parser"')).toBeVisible();
  await expect(lexer).toHaveCount(0);
  await filter.fill("");
  await expect(lexer).toBeVisible();

  // The arrows walk its cards, and Enter on a card is its own button.
  await board(dashboard).getByRole("heading", { name: "Acme Board" }).click();
  await dashboard.keyboard.press("ArrowDown");
  await dashboard.keyboard.press("ArrowDown");
  await expect(board(dashboard).locator("button:focus")).toHaveCount(1);
  await dashboard.keyboard.press("Enter");
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");

  // Escape closes the window from inside it, and the board has the keyboard again.
  await talk(dashboard).getByRole("status").click();
  await dashboard.keyboard.press("Escape");
  await expect(dashboard.locator('iframe[title="Acme Talk"]')).toHaveCount(0);
  await expect(parser).toBeVisible();
  await dashboard.keyboard.press("Meta+k");
  await expect(dashboard.getByRole("dialog", { name: "Search everything" })).toBeVisible();
  await dashboard.keyboard.press("Escape");

  // Something only the built-in window has opens in the built-in one, for as long as it is open.
  await parser.click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  await talk(dashboard).getByRole("status").click();
  await dashboard.keyboard.press("Shift+D");
  await expect(dashboard.getByRole("tab", { name: /^Diff/ })).toHaveAttribute("aria-selected", "true");
  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await parser.click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  await talk(dashboard).getByRole("status").click();
  await dashboard.keyboard.press("s");
  await expect(messageBox(dashboard)).toBeVisible();
  // One session rail beside it, and neither board around it.
  await expect(dashboard.locator(".board-col.is-rail")).toHaveCount(1);
  await expect(dashboard.locator(".board-col:not(.is-rail)")).toHaveCount(0);
  await expect(dashboard.locator('iframe[title="Acme Board"]')).toBeHidden();
  await expect(dashboard.locator('iframe[title="Acme Talk"]')).toHaveCount(0);
  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await parser.click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
});

test("the queue, the message box and rename open the session in the built-in window", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  const session = await dispatch(daemon, "Parser count");
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/queue`, { intent: "Count the lexer too" });
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await choose(dashboard, { sessionView: { pluginId: plugin.id, screen: "talk" } });
  const stall: Stall = {
    sessionId: session.id, kind: "unfinished-work", forMs: 21 * 60_000, reason: "idle 21m with work unfinished",
    facts: { kind: "unfinished-work", task: { id: session.task!.id, title: "Parser count" }, queueOpen: 1 }, fingerprint: "queue",
  };
  await dashboard.route("**/api/away/stalls", (route) => route.fulfill({ json: [stall] }));
  await dashboard.reload();
  const stalled = dashboard.getByRole("group", { name: "Why Parser count stalled" });
  const back = dashboard.getByRole("button", { name: "Back to the board" });

  await stalled.getByRole("button", { name: "Open queue" }).click();
  await expect(dashboard.getByRole("tab", { name: /queue/i })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByText("Count the lexer too").first()).toBeVisible();
  await capture(dashboard, "queue-built-in-window");
  await back.click();

  await stalled.getByRole("button", { name: "Message…" }).click();
  await expect(messageBox(dashboard)).toBeFocused();
  await back.click();

  // Rename from inside the plugin's window, and the keys work again after it.
  await card(dashboard, "Parser count").locator(".tile-name").click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  await talk(dashboard).getByRole("status").click();
  await dashboard.keyboard.press("Shift+R");
  const title = dashboard.getByLabel("Rename session");
  await expect(title).toBeFocused();
  await title.fill("Parser total");
  await title.press("Enter");
  await expect(dashboard.getByRole("heading", { name: /Parser total/ })).toBeVisible();
  await dashboard.keyboard.press("Shift+D");
  await expect(dashboard.getByRole("tab", { name: /^Diff/ })).toHaveAttribute("aria-selected", "true");

  // Closed, the session opens in the plugin's window again.
  await back.click();
  await card(dashboard, "Parser total").locator(".tile-name").click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
});

test("turning the plugin off or removing it brings the built-in screens back with a notice", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await dispatch(daemon, "Parser count");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await chooseAll(dashboard, plugin.id);
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();

  await setEnabled(dashboard, plugin.id, false);
  await expect(notice(dashboard)).toContainText("Acme Board is turned off. Showing the built-in board and conversation window.");
  await expect(card(dashboard, "Parser count")).toBeVisible();
  await capture(dashboard, "fallback-off");
  await notice(dashboard).getByRole("button", { name: "Turn on" }).click();
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();
  await expect(notice(dashboard)).toHaveCount(0);

  // Console set by something else shows, and the plugin board waits for Board.
  await dashboard.goto("about:blank");
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByRole("navigation", { name: "Sessions", exact: true })).toBeVisible();
  await expect(dashboard.locator('iframe[title="Acme Board"]')).toHaveCount(0);
  await dashboard.goto("about:blank");
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();

  await dashboard.evaluate((id) => fetch(`/api/plugins/${id}`, { method: "DELETE" }), plugin.id);
  await expect(notice(dashboard)).toContainText("Acme Board was removed. Showing the built-in board and conversation window.");
  await expect(card(dashboard, "Parser count")).toBeVisible();
  // It offers nothing, so a click closes it.
  await notice(dashboard).getByText("was removed").click();
  await expect(notice(dashboard)).toHaveCount(0);
  expect((await api(daemon, "/api/plugins")).screens).toEqual({ board: null, sessionView: null });
});

test("Settings lets go of chosen screens whose plugin is off", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await dispatch(daemon, "Parser count");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await chooseAll(dashboard, plugin.id);
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();
  await setEnabled(dashboard, plugin.id, false);
  await expect(notice(dashboard)).toContainText("Acme Board is turned off.");

  await openPickers(dashboard);
  await expect(layouts(dashboard).getByRole("radio", { name: "Board", exact: true })).toBeChecked();
  await expect(windows(dashboard).getByRole("radio", { name: "Built-in" })).toBeChecked();
  await expect(dashboard.getByText("Your chosen board is from the plugin Acme Board, which cannot show it now.")).toBeVisible();
  await capturePickers(dashboard, "pickers-clear");
  await dashboard.getByRole("button", { name: "Use the built-in board" }).click();
  await expect(dashboard.getByRole("button", { name: "Use the built-in board" })).toHaveCount(0);
  expect((await api(daemon, "/api/plugins")).screens).toEqual({ board: null, sessionView: { pluginId: plugin.id, screen: "talk" } });
  await dashboard.getByRole("button", { name: "Use the built-in conversation window" }).click();
  await expect(windows(dashboard)).toHaveCount(0);
  expect((await api(daemon, "/api/plugins")).screens).toEqual({ board: null, sessionView: null });

  // Nothing is missed any more, and turning the plugin on does not bring its screens back.
  await fleet(dashboard);
  await expect(card(dashboard, "Parser count")).toBeVisible();
  await expect(notice(dashboard)).toHaveCount(0);
  await setEnabled(dashboard, plugin.id, true);
  await openPickers(dashboard);
  await expect(layouts(dashboard).getByRole("radio", { name: "Acme Board" })).not.toBeChecked();
  await expect(windows(dashboard).getByRole("radio", { name: "Built-in" })).toBeChecked();
});

test("a board and a window that do not load give way to the built-in ones, and Try again brings them back", async ({ dashboard, daemon }) => {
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
  await dispatch(daemon, "Parser count");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  // Without the helper script neither page ever says it is ready.
  await dashboard.route(HELPER, (route) => route.abort());
  await chooseAll(dashboard, plugin.id);
  await expect(dashboard.getByRole("status").filter({ hasText: "Loading Acme Board" })).toBeVisible();
  await expect(notice(dashboard)).toContainText("Acme Board stopped responding. Showing the built-in board.", { timeout: 20_000 });
  await capture(dashboard, "fallback-stopped");

  await card(dashboard, "Parser count").locator(".tile-name").click();
  await expect(dashboard.getByRole("status").filter({ hasText: "Loading Acme Talk" })).toBeVisible();
  // The sample's background page is stuck as well. Stopping it loads the window again, once.
  await expect(notice(dashboard)).toContainText("Showing the built-in board and conversation window.", { timeout: 40_000 });
  await expect(messageBox(dashboard)).toBeVisible();
  await dashboard.getByRole("button", { name: "Back to the board" }).click();

  await dashboard.unroute(HELPER);
  await notice(dashboard).getByRole("button", { name: "Try again" }).click();
  await expect(notice(dashboard)).toHaveCount(0);
  await board(dashboard).getByRole("button", { name: /Parser count/ }).click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
});

test("a board that stopped is loaded again once it is turned back on or chosen again", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await dispatch(daemon, "Parser count");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await dashboard.route(HELPER, (route) => route.abort());
  await chooseAll(dashboard, plugin.id);
  const loading = dashboard.getByRole("status").filter({ hasText: "Loading Acme Board" });
  await expect(notice(dashboard)).toContainText("Acme Board stopped responding.", { timeout: 20_000 });

  await notice(dashboard).getByRole("button", { name: "Turn off" }).click();
  await expect(notice(dashboard)).toContainText("Acme Board is turned off.");
  await notice(dashboard).getByRole("button", { name: "Turn on" }).click();
  await expect(loading).toBeVisible();
  await expect(notice(dashboard)).toContainText("Acme Board stopped responding.", { timeout: 20_000 });

  await dashboard.unroute(HELPER);
  await choose(dashboard, { board: null });
  await expect(notice(dashboard)).toHaveCount(0);
  await choose(dashboard, { board: { pluginId: plugin.id, screen: "board" } });
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();
});

test("a plugin conversation window starts with the last turns and loads the older ones", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  // The fake agent writes a long history for this prompt.
  await dispatch(daemon, "E2E_DISTANT_BACKGROUND_AGENTS");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await chooseAll(dashboard, plugin.id);
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.reload();
  await dashboard.getByRole("navigation", { name: "Sessions", exact: true })
    .getByRole("button", { name: /E2E_DISTANT/ }).first().click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  const older = talk(dashboard).getByRole("button", { name: "Older turns" });
  const turns = talk(dashboard).getByRole("listitem");
  await expect(older).toBeVisible();
  const last = await turns.last().textContent();
  for (let page = 0; page < 20 && await older.isVisible(); page++) {
    const before = await turns.count();
    await older.click();
    await expect.poll(() => turns.count()).toBeGreaterThan(before);
  }
  await expect(older).toBeHidden();
  await expect(turns.first()).toContainText("write a haiku about E2E_DISTANT_BACKGROUND_AGENTS");
  expect(await turns.last().textContent()).toBe(last);
});

test("a board from a folder says when its files have changed, above the board and above its conversation window", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await dispatch(daemon, "Parser count");
  const folder = sampleFolder(daemon);
  const plugin = await approvePlugin(daemon, folder);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await chooseAll(dashboard, plugin.id);
  const parser = board(dashboard).getByRole("button", { name: /Parser count/ });
  await expect(parser).toBeVisible();
  const changed = (title: string) => dashboard.getByLabel(title, { exact: true }).getByRole("region", { name: "Files changed" });
  await expect(changed("Acme Board")).toHaveCount(0);
  appendFileSync(join(folder, "io.github.teamupstart.mission-control", "board.css"), "\n/* edited */\n");
  await expect(changed("Acme Board")).toBeVisible({ timeout: 15_000 });
  // The page keeps the rest of the height under it.
  await expect.poll(async () => (await dashboard.locator('iframe[title="Acme Board"]').boundingBox())!.height).toBeGreaterThan(300);
  await capture(dashboard, "board-files-changed");
  await parser.click();
  await expect(talk(dashboard).getByRole("status")).toHaveText("live");
  await expect(changed("Acme Talk")).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await dashboard.locator('iframe[title="Acme Talk"]').boundingBox())!.height).toBeGreaterThan(300);
  await capture(dashboard, "window-files-changed");
});

test("a guided tour uses the built-in board, and the plugin board is back after it", async ({ dashboard, daemon }) => {
  await waitForDashboardReady(dashboard);
  await dispatch(daemon, "Parser count");
  const plugin = await approvePlugin(daemon, sampleFolder(daemon));
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await chooseAll(dashboard, plugin.id);
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();

  await dashboard.keyboard.press("Meta+k");
  const palette = dashboard.getByRole("dialog", { name: "Search everything" });
  await palette.getByRole("combobox", { name: "Search everything" }).fill("See the work");
  await palette.getByRole("option", { name: /See the work/ }).first().click();
  const exit = dashboard.getByRole("button", { name: "Exit tour" }).first();
  await expect(exit).toBeVisible();
  await expect(dashboard.locator("iframe")).toHaveCount(0);
  await expect(card(dashboard, "Parser count")).toBeVisible();
  await expect(notice(dashboard)).toHaveCount(0);
  await exit.click();
  await expect(board(dashboard).getByRole("button", { name: /Parser count/ })).toBeVisible();
  expect((await api(daemon, "/api/plugins")).screens.board).toEqual({ pluginId: plugin.id, screen: "board" });
});

/** Both of the sample's screens, as the pickers choose them. */
const chooseAll = (page: Page, pluginId: string) =>
  choose(page, { board: { pluginId, screen: "board" }, sessionView: { pluginId, screen: "talk" } });

async function choose(page: Page, screens: object): Promise<void> {
  const status = await page.evaluate(async (body) => (await fetch("/api/plugins/screens", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })).status, screens);
  expect(status).toBe(200);
}

async function setEnabled(page: Page, pluginId: string, enabled: boolean): Promise<void> {
  await page.evaluate(([id, on]) => fetch(`/api/plugins/${id}/enabled`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: on }),
  }), [pluginId, enabled] as const);
}
