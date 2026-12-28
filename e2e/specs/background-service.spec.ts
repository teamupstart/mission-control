import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { tempDir } from "../../test/temp-root.mjs";

// Settings > Setup > Background service. The daemon here is real, but launchctl is a fake script that keeps
// "loaded" jobs as files, so nothing touches the operator's launchd, and the packaged app is a stub bundle.

const scratch = tempDir("mission-e2e-background-service-");
const loadedDir = join(scratch, "loaded");
mkdirSync(loadedDir, { recursive: true });

const bundle = join(scratch, "Applications", "Mission Control.app");
const executable = join(bundle, "Contents", "MacOS", "Mission Control");
const appRoot = join(bundle, "Contents", "Resources", "app");
mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
writeFileSync(executable, "#!/bin/sh\nexit 0\n");
chmodSync(executable, 0o755);

const launchctl = join(scratch, "launchctl");
writeFileSync(launchctl, [
  "#!/bin/sh",
  'verb="$1"; target="$2"',
  'if [ "$verb" = print ] && [ -f "' + scratch + '/deny-print" ]; then echo "launchctl denied" >&2; exit 1; fi',
  'case "$verb" in',
  '  print) l=${target##*/}; [ -f "' + loadedDir + '/$l" ] && { [ -f "' + scratch + '/pid-override" ] && { echo "pid = $(cat "' + scratch + '/pid-override")"; exit 0; }; echo "pid = $(curl -s http://127.0.0.1:$MISSION_PORT/api/health | grep -o \'"pid":[0-9]*\' | cut -d: -f2)"; exit 0; } || exit 113 ;;',
  '  kill) rm -f "' + scratch + '/pid-override"; exit 0 ;;',
  '  bootstrap) l=$(basename "$3" .plist); : > "' + loadedDir + '/$l"; exit 0 ;;',
  '  bootout) l=${target##*/}; rm -f "' + loadedDir + '/$l"; exit 0 ;;',
  "  *) exit 0 ;;",
  "esac",
  "",
].join("\n"));
chmodSync(launchctl, 0o755);

test.use({
  daemonEnv: { MISSION_APP_EXECUTABLE: executable, MISSION_APP_ROOT: appRoot, MISSION_LAUNCHCTL_BIN: launchctl },
});

const panel = (page: Page): Locator => page.getByRole("region", { name: "Background service" });
const pill = (page: Page): Locator => panel(page).locator(".setup-status");

/** The Headless mode, as an operator turns it on in Settings > Feature flags. */
async function enablePreview(page: Page, baseURL: string, enabled = true): Promise<void> {
  expect((await page.request.put(`${baseURL}/api/feature-flags`, { data: { kind: "flag", id: "headless-mode", enabled } })).ok()).toBe(true);
}

async function open(page: Page, baseURL: string, previewOn = true): Promise<void> {
  await enablePreview(page, baseURL, previewOn);
  await page.goto(`${baseURL}/#/settings/setup`);
  await expect(panel(page)).toBeVisible();
}

// The fake launchd directory is shared by the file's tests, so they run one at a time.
test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  for (const name of readdirSync(loadedDir)) rmSync(join(loadedDir, name), { force: true });
});

test("with Headless mode on, install needs consent, then runs, restarts and turns off", async ({ dashboard: page, daemon }) => {
  await open(page, daemon.baseURL);
  await expect(pill(page)).toHaveText("Not installed");
  await expect(panel(page)).toContainText("run only while the app is open");

  // Asking shows exactly what will run, and installs nothing.
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  const dialog = page.getByRole("dialog", { name: "Install the background service" });
  await expect(dialog).toContainText("at every login, with no window open");
  await expect(dialog).toContainText("spend model tokens unattended");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pill(page)).toHaveText("Not installed");
  expect(readdirSync(loadedDir)).toEqual([]);

  // Agreeing writes both LaunchAgents and loads them.
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  await page.getByRole("dialog", { name: "Install the background service" }).getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");
  expect(readdirSync(loadedDir).sort()).toEqual(["com.mission-control.daemon", "com.mission-control.foreman"]);
  const plist = join(daemon.home, "Library", "LaunchAgents", "com.mission-control.daemon.plist");
  expect(readFileSync(plist, "utf8")).toContain("ELECTRON_RUN_AS_NODE");
  await expect(panel(page)).toContainText("Quitting the app leaves them running");
  await expect(panel(page).getByRole("button", { name: "Install background service" })).toHaveCount(0);

  // launchctl reports old processes until SIGTERM, then the fixture daemon owns health.
  writeFileSync(join(scratch, "pid-override"), "99999");
  await panel(page).getByRole("button", { name: "Restart service" }).click();
  await expect(panel(page).getByRole("button", { name: "Restart service" })).toBeEnabled();
  await expect(pill(page)).toHaveText("Running");

  // The way out never depends on the headless-mode flag.
  await panel(page).getByRole("button", { name: "Turn off background service" }).click();
  await expect(pill(page)).toHaveText("Not installed");
  expect(readdirSync(loadedDir)).toEqual([]);
  expect(existsSync(plist)).toBe(false);
});

test("a legacy npm install-service job is named, and replaced only after consent", async ({ dashboard: page, daemon }) => {
  const agents = join(daemon.home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const plist = join(agents, "com.mission-control.daemon.plist");
  writeFileSync(plist, "<plist><string>/repo/scripts/start-service.mjs</string></plist>\n");
  writeFileSync(join(loadedDir, "com.mission-control.daemon"), "");

  await open(page, daemon.baseURL);
  await expect(pill(page)).toHaveText("Legacy job");
  await expect(panel(page)).toContainText("never runs Foreman");
  await panel(page).getByRole("button", { name: "Replace with background service" }).click();
  expect(readFileSync(plist, "utf8")).toContain("start-service.mjs");
  await page.getByRole("dialog", { name: "Install the background service" }).getByRole("button", { name: "Replace and install" }).click();
  await expect(pill(page)).toHaveText("Running");
  expect(readFileSync(plist, "utf8")).not.toContain("start-service.mjs");
});

test("the doctor row in the headless sub-menu reads the same service", async ({ dashboard: page, daemon }) => {
  await open(page, daemon.baseURL);
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  await page.getByRole("dialog", { name: "Install the background service" }).getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);

  const item = page.getByRole("region", { name: "mctl setup" }).getByRole("listitem").filter({ hasText: "Foreman background service" });
  await expect(item).toContainText("loaded and healthy");
});

test("with Headless mode off, installing is unavailable and disabling removes both jobs", async ({ dashboard: page, daemon }) => {
  await open(page, daemon.baseURL, false);
  const install = panel(page).getByRole("button", { name: "Install background service" });
  await expect(install).toBeDisabled();
  await install.hover({ force: true });
  await expect(page.getByText("Turn on Headless mode in Settings > Feature flags to install").first()).toBeVisible();
  expect(readdirSync(loadedDir)).toEqual([]);

  // The flag controls removal but never installs without consent.
  await enablePreview(page, daemon.baseURL, true);
  await page.reload();
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  await page.getByRole("dialog", { name: "Install the background service" }).getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");
  for (let cycle = 0; cycle < 2; cycle++) {
    await page.goto(daemon.baseURL + "/#/settings/feature-flags");
    await page.getByRole("button", { name: /^Headless mode:/ }).click();
    await expect.poll(() => readdirSync(loadedDir)).toEqual([]);
    await page.goto(daemon.baseURL + "/#/settings/setup");
    await expect(pill(page)).toHaveText("Not installed");
    await expect(install).toBeDisabled();
    if (cycle === 0) {
      await panel(page).screenshot({ path: "e2e/.artifacts/service-off.png" });
      await enablePreview(page, daemon.baseURL);
      await expect(install).toBeEnabled();
      expect(readdirSync(loadedDir)).toEqual([]);
      await install.click();
      await page.getByRole("button", { name: "Install and start at login" }).click();
      await expect(pill(page)).toHaveText("Running");
    }
  }
});

test("disable cannot confirm removal while launchd checks fail even without plists", async ({ dashboard: page, daemon }) => {
  await open(page, daemon.baseURL);
  await expect(pill(page)).toHaveText("Not installed");
  const deny = join(scratch, "deny-print");
  writeFileSync(deny, "");
  try {
    await page.goto(daemon.baseURL + "/#/settings/feature-flags");
    const row = page.getByRole("region", { name: "mctl setup" }).getByRole("listitem").filter({ hasText: "Foreman background service" });
    await expect(row).toContainText("Unknown");
    await enablePreview(page, daemon.baseURL, false);
    await page.goto(daemon.baseURL + "/#/settings/setup");
    await expect(pill(page)).toHaveText("Unverified", { timeout: 8000 });
    await expect(panel(page)).toContainText("launchctl denied");
    await panel(page).screenshot({ path: "e2e/.artifacts/service-unverified.png" });
  } finally {
    rmSync(deny, { force: true });
  }
  await panel(page).getByRole("button", { name: "Retry removal" }).click();
  await expect(pill(page)).toHaveText("Not installed");
  await expect(panel(page)).not.toContainText("launchctl denied");
});

test("a late install clears the startup notice and shows Running without a reload", async ({ dashboard: page, daemon }) => {
  // The launchd job has a different process than the daemon answering here, as when the app owns the daemon.
  writeFileSync(join(scratch, "pid-override"), "99999");
  try {
    await open(page, daemon.baseURL);
    await panel(page).getByRole("button", { name: "Install background service" }).click();
    await page.getByRole("dialog", { name: "Install the background service" }).getByRole("button", { name: "Install and start at login" }).click();
    await expect(panel(page)).toContainText("The service was registered but has not confirmed startup", { timeout: 30_000 });
    expect(readdirSync(loadedDir).sort()).toEqual(["com.mission-control.daemon", "com.mission-control.foreman"]);
    await expect(panel(page).getByRole("alert")).toHaveCount(0);
    await expect(panel(page).getByRole("button", { name: "Restart service" })).toBeEnabled();
  } finally {
    rmSync(join(scratch, "pid-override"), { force: true });
  }
  await expect(pill(page)).toHaveText("Running", { timeout: 8000 });
  await expect(panel(page)).not.toContainText("has not confirmed startup");
  await panel(page).screenshot({ path: "e2e/.artifacts/service-late-running.png" });
});

test("manual removal can be retried while Headless mode stays enabled", async ({ dashboard: page, daemon }) => {
  await open(page, daemon.baseURL);
  const install = panel(page).getByRole("button", { name: "Install background service" });
  await install.click();
  await page.getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");
  const remove = panel(page).getByRole("button", { name: "Turn off background service" });
  await expect(remove).toBeEnabled();
  const deny = join(scratch, "deny-print");
  writeFileSync(deny, "");
  const retry = panel(page).getByRole("button", { name: "Retry removal" });
  try {
    await remove.click();
    await expect(pill(page)).toHaveText("Unverified");
    await expect(retry).toBeEnabled();
    await panel(page).screenshot({ path: "e2e/.artifacts/service-enabled-retry.png" });
    await retry.hover();
    const label = "Try again to stop and unregister the daemon and Foreman";
    await expect(retry).toHaveAccessibleDescription(label);
    await expect(page.locator(".tooltip").filter({ hasText: label })).toBeVisible();
  } finally {
    rmSync(deny, { force: true });
  }
  await retry.click();
  await expect(pill(page)).toHaveText("Not installed");
  await expect(install).toBeEnabled();
  expect(readdirSync(loadedDir)).toEqual([]);
});

test("an upgrade notice survives reload and clears on explicit reinstall", async ({ dashboard: page, daemon }) => {
  // The desktop and daemon both write this receipt before removing an old installation.
  const { startupRemovalNotice } = await import("../../scripts/launchd-service.mjs");
  writeFileSync(startupRemovalNotice(daemon.home), "headless-off\n");
  await open(page, daemon.baseURL, false);
  const warning = panel(page).getByText(/removed at startup because Headless mode was off/);
  await expect(warning).toBeVisible();
  await page.reload();
  await expect(warning).toBeVisible();
  await panel(page).screenshot({ path: "e2e/.artifacts/service-upgrade-notice.png" });
  await enablePreview(page, daemon.baseURL);
  await expect(warning).toBeVisible();
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  await page.getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");
  await expect(warning).toHaveCount(0);
  expect(existsSync(startupRemovalNotice(daemon.home))).toBe(false);
});

test("a late verified removal clears its timeout while Headless mode remains enabled", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await open(page, daemon.baseURL);
  await panel(page).getByRole("button", { name: "Install background service" }).click();
  await page.getByRole("button", { name: "Install and start at login" }).click();
  await expect(pill(page)).toHaveText("Running");
  const remove = panel(page).getByRole("button", { name: "Turn off background service" });
  await expect(remove).toBeEnabled();
  // Delay only visibility of the result. The real uninstall and subsequent status check still run.
  const previous = await (await page.request.get(daemon.baseURL + "/api/service")).json();
  await page.route("**/api/service", route => route.fulfill({ json: previous }));
  await remove.click();
  const timeout = panel(page).getByText(/service is still stopping/);
  await expect(timeout).toBeVisible({ timeout: 110_000 });
  await page.unroute("**/api/service");
  await expect(pill(page)).toHaveText("Not installed");
  await expect(timeout).toHaveCount(0);
  await expect(panel(page).getByRole("button", { name: "Install background service" })).toBeEnabled();
});
