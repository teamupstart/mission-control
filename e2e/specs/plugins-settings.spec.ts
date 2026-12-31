import { execFile } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { _electron as electron, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import type { UiPluginsReply } from "../../src/shared/ui-plugins.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// Settings > Plugins: add a folder, read what it wants, approve that exact copy, turn it off and
// on, and remove it. Only the macOS test can approve, because approving needs the desktop app.

const SAMPLE = fileURLToPath(new URL("../fixtures/plugins/sample", import.meta.url));
const SECTION = "io.github.teamupstart.mission-control";
const WARNING = "This plugin acts with your authority in Mission Control. It can message and start agents, answer questions "
  + "and read every conversation, including in the background without asking you. Agents can run commands on this Mac. "
  + "Approve it only if you trust who wrote it.";

/** A copy of the sample plugin this test may edit. */
function sampleFolder(daemon: DaemonHandle, name = "acme-board"): string {
  const folder = join(daemon.home, "plugin-sources", name);
  mkdirSync(join(daemon.home, "plugin-sources"), { recursive: true });
  cpSync(SAMPLE, folder, { recursive: true });
  return folder;
}
const editManifest = (folder: string, from: string, to: string) => {
  const file = join(folder, "plugin.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
};

async function setPlugins(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id: "plugins", enabled }),
  });
  expect(response.ok).toBe(true);
}
const readPlugins = async (daemon: DaemonHandle): Promise<UiPluginsReply> => (await fetch(`${daemon.baseURL}/api/plugins`)).json();

async function openPlugins(page: Page): Promise<void> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: /^Settings\b/ }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
}
async function addFolder(page: Page, folder: string): Promise<void> {
  await page.getByLabel("Plugin folder").fill(folder);
  await page.getByRole("button", { name: "Add plugin" }).click();
}

async function evidence(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const directory = artifactsDir("plugins-settings");
  mkdirSync(directory, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${directory}${name}.png` });
}

test("a browser can add a plugin and read what it wants, and is sent to the desktop app to approve", async ({ dashboard, daemon }) => {
  // Off is the default, and shows nothing new.
  await waitForDashboardReady(dashboard);
  await dashboard.getByRole("button", { name: /^Settings\b/ }).click();
  await expect(dashboard.getByRole("tab", { name: "Skills", exact: true })).toBeVisible();
  await expect(dashboard.getByRole("tab", { name: "Plugins", exact: true })).toHaveCount(0);
  expect((await fetch(`${daemon.baseURL}/api/plugins`)).status).toBe(404);

  await setPlugins(daemon, true);
  await dashboard.getByRole("tab", { name: "Plugins", exact: true }).click();
  await expect(dashboard.getByText("No plugins yet.")).toBeVisible();

  await addFolder(dashboard, join(daemon.home, "nowhere"));
  await expect(dashboard.getByRole("alert")).toContainText("There is no folder at");

  const folder = sampleFolder(daemon);
  await addFolder(dashboard, folder);
  const dialog = dashboard.getByRole("dialog", { name: "Approve Acme Board 1.0.0?" });
  // Focus starts at the title, so no button's tooltip covers what there is to read.
  await expect(dialog.getByRole("heading", { name: "Approve Acme Board 1.0.0?" })).toBeFocused();
  await expect(dashboard.locator(".tooltip")).toHaveCount(0);
  await expect(dialog.getByText(WARNING)).toBeVisible();
  await expect(dialog.getByRole("listitem").filter({ hasText: "From:" })).toContainText("plugin-sources/acme-board");
  await expect(dialog.getByText("Adds: a board, a page called Stats, background work")).toBeVisible();
  await expect(dialog.getByText("Access: isolated")).toBeVisible();
  const notes = dialog.getByRole("region", { name: "Notes" });
  await expect(notes.getByText('Included, not used by this version: the skill "triage"')).toBeVisible();
  await expect(notes.getByText('Not used by this version: the page "Stats"')).toBeVisible();
  await expectContentClearsBorder(dialog);

  // The fixture's daemon has no desktop app behind it, as the background service has none.
  await expect(dialog.getByText("Approving plugins is not available with the background service yet.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await evidence(dashboard, "background-service-window");
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(dialog).toHaveCount(0);

  const row = dashboard.getByRole("listitem", { name: "Acme Board" });
  await expect(row.getByText("Waiting for approval")).toBeVisible();
  expect((await readPlugins(daemon)).plugins[0]?.current).toBeNull();

  // With the desktop app's own daemon, a browser tab still cannot approve.
  await dashboard.route("**/api/plugins", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), approval: "app" } });
  });
  await dashboard.getByRole("tab", { name: "Skills", exact: true }).click();
  await dashboard.getByRole("tab", { name: "Plugins", exact: true }).click();
  await row.getByRole("button", { name: "Review" }).click();
  await expect(dialog.getByText("Open the desktop app to approve this plugin.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await dashboard.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await row.getByRole("button", { name: "Remove" }).click();
  await expect(row.getByRole("button", { name: "Keep it" })).toBeFocused();
  await row.getByRole("button", { name: "Keep it" }).click();
  await row.getByRole("button", { name: "Remove" }).click();
  await row.getByRole("button", { name: "Remove plugin" }).click();
  await expect(row).toHaveCount(0);
  expect(readFileSync(join(folder, "plugin.json"), "utf8")).toContain("Acme Board");

  await setPlugins(daemon, false);
  await expect(dashboard.getByRole("tab", { name: "Plugins", exact: true })).toHaveCount(0);
});

test("a plugin an agent adds appears at once, and an approved copy that changes on disk stops until it is added again", async ({ dashboard, daemon }) => {
  await setPlugins(daemon, true);
  await openPlugins(dashboard);
  const folder = sampleFolder(daemon);
  const url = new URL(daemon.baseURL);
  const { stdout } = await promisify(execFile)(process.execPath, [join(process.cwd(), "dist/cli/mctl.mjs"), "plugin", "add", folder], {
    env: { PATH: process.env.PATH, HOME: daemon.home, MISSION_HOME: daemon.home, MISSION_PORT: url.port },
  });
  expect(stdout).toBe("Added Acme Board. It does nothing until you approve it in Settings > Plugins in the desktop app.\n");
  const row = dashboard.getByRole("listitem", { name: "Acme Board" });
  await expect(row.getByText("Waiting for approval")).toBeVisible();
  await expect(row.getByRole("button", { name: "Turn off" })).toHaveCount(0);

  // The click itself is in the desktop test. Here the approval is written for it, so what follows
  // an approval is covered on every platform.
  withDaemonDb(daemon, (db) => db.exec("UPDATE ui_plugin_versions SET status = 'current', approved_at = 1"));
  await dashboard.reload();
  await expect(row.getByText("On", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Turn off" }).click();
  await expect(row.getByText("Off", { exact: true })).toBeVisible();
  expect((await readPlugins(daemon)).plugins[0]?.enabled).toBe(false);
  await row.getByRole("button", { name: "Turn on" }).click();
  await expect(row.getByText("On", { exact: true })).toBeVisible();

  const { plugins: [plugin] } = await readPlugins(daemon);
  const page = join(daemon.home, "plugins", plugin!.current!.fingerprint, SECTION, "board.html");
  chmodSync(page, 0o600);
  writeFileSync(page, readFileSync(page, "utf8").replace("Board", "Bored"));
  await dashboard.getByRole("tab", { name: "Skills", exact: true }).click();
  await dashboard.getByRole("tab", { name: "Plugins", exact: true }).click();
  await expect(row.getByRole("alert")).toHaveText("These files are not the ones you approved. Add the plugin again to repair it.");
  await expect(row.getByText("Not running")).toBeVisible();
  await evidence(dashboard, "files-changed");
  await addFolder(dashboard, folder);
  await expect(dashboard.getByText("Acme Board is already approved, and these are the same files.")).toBeVisible();
  await expect(row.getByRole("alert")).toHaveCount(0);
  await expect(row.getByText("On", { exact: true })).toBeVisible();

  editManifest(folder, '"api": 1', '"api": 2');
  await addFolder(dashboard, folder);
  await expect(dashboard.getByRole("alert")).toContainText("may need a newer Mission Control");
});

test("a late approval answers only the window that asked, and a failed read says so and can be retried", async ({ dashboard, daemon }) => {
  // A plain page that looks like the desktop app. The daemon's answers are held here, so the
  // operator can move on to another plugin before the first one is answered.
  await dashboard.addInitScript(() => {
    Object.defineProperty(window, "missionDesktop", { configurable: true, value: {
      onOpenSettings: () => () => undefined,
      claimSessionControlAuthorization: () => "e2e-capability",
      authorizePluginApproval: () => true,
    } });
  });
  let readable = false;
  await dashboard.route("**/api/plugins", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (!readable) return route.fulfill({ status: 500, json: { error: "The disk is busy." } });
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), approval: "app" } });
  });
  let answer: (status: number, body: object) => void = () => {};
  await dashboard.route("**/api/plugins/*/approve", async (route) => {
    const [status, json] = await new Promise<[number, object]>((resolve) => { answer = (...reply) => resolve(reply); });
    await route.fulfill({ status, json });
  });
  await dashboard.reload();
  await setPlugins(daemon, true);
  await openPlugins(dashboard);
  await expect(dashboard.getByRole("alert")).toContainText("Mission Control could not check your plugins. The disk is busy.");

  await addFolder(dashboard, sampleFolder(daemon));
  const first = dashboard.getByRole("dialog", { name: "Approve Acme Board 1.0.0?" });
  await expect(first.getByText("Mission Control could not check your plugins. The disk is busy.")).toBeVisible();
  await expect(first.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await expectContentClearsBorder(first);
  await evidence(dashboard, "read-failed");
  readable = true;
  await first.getByRole("button", { name: "Try again" }).click();
  await expect(first.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  await expect(dashboard.getByRole("alert")).toHaveCount(0);
  await first.getByRole("button", { name: "Not now" }).click();

  const other = sampleFolder(daemon, "other-board");
  editManifest(other, '"displayName": "Acme Board"', '"displayName": "Other Board"');
  await addFolder(dashboard, other);
  const second = dashboard.getByRole("dialog", { name: "Approve Other Board 1.0.0?" });
  await second.getByRole("button", { name: "Not now" }).click();
  const row = (name: string) => dashboard.getByRole("listitem", { name });
  const approveThenMoveOn = async () => {
    await row("Acme Board").getByRole("button", { name: "Review" }).click();
    const asked = dashboard.waitForRequest((request) => request.url().endsWith("/approve"));
    await first.getByRole("button", { name: "Approve", exact: true }).click();
    await asked;
    await first.getByRole("button", { name: "Not now" }).click();
    await row("Other Board").getByRole("button", { name: "Review" }).click();
    await expect(second).toBeVisible();
  };

  await approveThenMoveOn();
  answer(409, { error: "The first plugin was refused." });
  await expect(row("Acme Board").getByText("The first plugin was refused.")).toBeAttached();
  await expect(second.getByRole("alert")).toHaveCount(0);
  await second.getByRole("button", { name: "Not now" }).click();

  await approveThenMoveOn();
  const answered = dashboard.waitForResponse((response) => response.url().endsWith("/approve"));
  answer(200, { plugin: {} });
  await answered;
  await expect(row("Acme Board").getByRole("button", { name: "Remove", includeHidden: true })).toBeEnabled();
  await expect(second).toBeVisible();
});

test("a click in the desktop app approves exactly the copy its window shows", async ({ daemon, browser }) => {
  test.skip(process.platform !== "darwin", "the sandboxed desktop fixture requires macOS");
  await setPlugins(daemon, true);
  await daemon.crash();
  const authorizationModule = join(daemon.home, "plugin-approval.cjs");
  buildSync({
    stdin: {
      contents: 'export * from "./src/main/session-control-authorization.ts"; export * from "./src/main/dashboard-click-ipc.ts";',
      resolveDir: process.cwd(), loader: "ts",
    },
    outfile: authorizationModule, bundle: true, platform: "node", format: "cjs",
  });
  const application = await electron.launch({
    args: [fileURLToPath(new URL("../fixtures/desktop-session-control.cjs", import.meta.url)), authorizationModule],
  });
  const peer = await browser.newPage();
  try {
    const page = await application.firstWindow();
    const pid = await application.evaluate((_electron, config) =>
      (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config),
    daemon.desktopLaunchConfig());
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
      return response?.ok ? (await response.json()).pid : null;
    }).toBe(pid);
    await Promise.all([page.goto(daemon.baseURL), peer.goto(daemon.baseURL)]);
    await Promise.all([openPlugins(page), openPlugins(peer)]);

    const folder = sampleFolder(daemon);
    await addFolder(page, folder);
    const dialog = page.getByRole("dialog", { name: "Approve Acme Board 1.0.0?" });
    const approve = (within: typeof dialog) => within.getByRole("button", { name: "Approve", exact: true });
    await expect(approve(dialog)).toBeEnabled();
    await expectContentClearsBorder(dialog);
    await evidence(page, "approval-window");

    // A tab in a browser sees the same plugin from the same daemon, and cannot approve it.
    const row = page.getByRole("listitem", { name: "Acme Board" });
    const peerRow = peer.getByRole("listitem", { name: "Acme Board" });
    await peerRow.getByRole("button", { name: "Review" }).click();
    const peerDialog = peer.getByRole("dialog", { name: "Approve Acme Board 1.0.0?" });
    await expect(peerDialog.getByText("Open the desktop app to approve this plugin.")).toBeVisible();
    await expect(approve(peerDialog)).toHaveCount(0);
    await evidence(peer, "browser-window");
    await peerDialog.getByRole("button", { name: "Not now" }).click();

    // A script pressing the button is not a click.
    await approve(dialog).evaluate((button: HTMLButtonElement) => button.click());
    await expect(dialog.getByRole("alert")).toHaveText("The desktop app could not confirm your click. Choose Approve again.");
    expect((await readPlugins(daemon)).plugins[0]?.current).toBeNull();

    await approve(dialog).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.getByText("On", { exact: true })).toBeVisible();
    await expect(peerRow.getByText("On", { exact: true })).toBeVisible();
    await evidence(page, "approved");
    await row.getByRole("button", { name: "Turn off" }).click();
    await expect(peerRow.getByText("Off", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: "Turn on" }).click();
    await expect(peerRow.getByText("On", { exact: true })).toBeVisible();

    // A changed copy waits while the approved one stays, and a copy that arrives while the window
    // is open cannot be approved by that window.
    const approved = (await readPlugins(daemon)).plugins[0]!.current!.fingerprint;
    editManifest(folder, '"version": "1.0.0"', '"version": "1.1.0"');
    await addFolder(page, folder);
    const next = page.getByRole("dialog", { name: "Approve Acme Board 1.1.0?" });
    await expect(next.getByText("It replaces Acme Board 1.0.0, which stays approved until you approve this one.")).toBeVisible();
    editManifest(folder, '"version": "1.1.0"', '"version": "1.2.0"');
    await addFolder(peer, folder);
    await expect(next.getByText("This plugin changed since you opened this window.")).toBeVisible();
    await expect(approve(next)).toBeDisabled();
    await evidence(page, "changed-while-open");
    expect((await readPlugins(daemon)).plugins[0]!.current!.fingerprint).toBe(approved);
    await next.getByRole("button", { name: "Read the new version" }).click();
    const latest = page.getByRole("dialog", { name: "Approve Acme Board 1.2.0?" });
    await expect(latest.getByRole("heading", { name: "Approve Acme Board 1.2.0?" })).toBeFocused();
    await approve(latest).click();
    await expect(latest).toHaveCount(0);
    await expect(row.getByRole("heading", { name: "Acme Board 1.2.0" })).toBeVisible();
    const after = (await readPlugins(daemon)).plugins[0]!;
    expect(after.previous?.fingerprint).toBe(approved);

    await row.getByRole("button", { name: "Remove" }).click();
    await row.getByRole("button", { name: "Remove plugin" }).click();
    await expect(peerRow).toHaveCount(0);
  } finally {
    await peer.close();
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon()).catch(() => undefined);
    await application.close();
  }
});
