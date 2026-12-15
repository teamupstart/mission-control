import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { createFakeClaude } from "../../test/helpers/home-dispatch-fake-claude.ts";
import { tempDir } from "../../test/temp-root.mjs";

// The `mctl setup` sub-menu under the Headless mode flag row (FR-05, plan 0.8). It draws the daemon's
// readiness rows, so this spec drives the real routes with a fake `claude` and a fake login shell:
// nothing here installs into the operator's machine or spends a token.

const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Read when a test starts, not when the file is imported: a bare `playwright test --list` loads every spec
// without a build, and `dist/mod` only exists after one.
const builtModVersion = (): string => (JSON.parse(readFileSync(join(repoRoot, "dist", "mod", "mission-controller", ".claude-plugin", "plugin.json"), "utf8")) as { version: string }).version;

const scratch = tempDir("mission-e2e-headless-setup-");
const claude = createFakeClaude();

// A packaged app, only as far as the `mctl` command needs one: a bundle path and a script inside it.
const bundle = join(scratch, "Applications", "Mission Control.app");
const executable = join(bundle, "Contents", "MacOS", "Mission Control");
const appRoot = join(bundle, "Contents", "Resources", "app");
mkdirSync(dirname(executable), { recursive: true });
mkdirSync(join(appRoot, "dist", "cli"), { recursive: true });
writeFileSync(executable, "#!/bin/sh\nexit 0\n");
chmodSync(executable, 0o755);
writeFileSync(join(appRoot, "dist", "cli", "mctl.mjs"), "// fake\n");

// The login shell the daemon asks for PATH. It answers the probe from the fixture home's profile, so
// adding the line to `~/.zprofile` is what puts `~/.local/bin` on PATH, as it would for a person.
const shell = join(scratch, "login-shell");
writeFileSync(shell, [
  "#!/bin/sh",
  'case "$*" in *__MISSION_PATH__*) ;; *) exec /bin/sh "$@" ;; esac',
  // The host's own ~/.local/bin (a real mctl on a developer machine) must not leak into the fixture's PATH.
  "p=$(printf '%s' \"$PATH\" | tr ':' '\\n' | grep -v '/\\.local/bin$' | paste -sd: -)",
  `if [ -f "$HOME/.zprofile" ] && grep -q '\\.local/bin' "$HOME/.zprofile"; then p="$HOME/.local/bin:$p"; fi`,
  "printf '__MISSION_PATH__%s__MISSION_PATH__' \"$p\"",
  "",
].join("\n"));
chmodSync(shell, 0o755);

// A launchctl that keeps loaded jobs as files, so the service row is read without touching the operator's launchd.
const loadedJobs = join(scratch, "loaded-jobs");
mkdirSync(loadedJobs, { recursive: true });
const launchctl = join(scratch, "launchctl");
writeFileSync(launchctl, [
  "#!/bin/sh",
  'case "$1" in',
  '  print) l=${2##*/}; [ -f "' + loadedJobs + '/$l" ] && { echo "pid = $(curl -s http://127.0.0.1:$MISSION_PORT/api/health | grep -o \'"pid":[0-9]*\' | cut -d: -f2)"; exit 0; } || exit 113 ;;',
  '  bootstrap) l=$(basename "$3" .plist); : > "' + loadedJobs + '/$l"; exit 0 ;;',
  '  bootout) rm -f "' + loadedJobs + '/${2##*/}"; exit 0 ;;',
  "esac",
  "exit 0",
  "",
].join("\n"));
chmodSync(launchctl, 0o755);

test.use({
  daemonEnv: {
    MISSION_LAUNCHCTL_BIN: launchctl,
    MISSION_CLAUDE_BIN: claude.path,
    MISSION_CLAUDE_MANAGED_DIR: join(scratch, "managed"),
    MISSION_APP_EXECUTABLE: executable,
    MISSION_APP_ROOT: appRoot,
    SHELL: shell,
  },
});

test.beforeEach(() => {
  claude.update({ plugins: [], marketplaces: [], failures: {}, stagedVersion: builtModVersion() });
});

const menu = (page: Page): Locator => page.getByRole("region", { name: "mctl setup" });
const row = (page: Page, label: string): Locator => menu(page).getByRole("listitem").filter({ hasText: label });
const pill = (page: Page, label: string): Locator => row(page, label).locator(".setup-status");

async function openMenu(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Headless mode:/ });
  await expect(flag).toHaveAttribute("aria-pressed", "false");
  await flag.click();
  await expect(flag).toHaveAttribute("aria-pressed", "true");
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByText("Checking this machine...")).toHaveCount(0);
}

test("the sub-menu is absent with the flag off and appears when it is turned on", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Headless mode:/ });
  await expect(flag).toHaveAttribute("aria-pressed", "false");
  await expect(menu(page)).toHaveCount(0);
  await expect(page.getByText("mctl setup", { exact: true })).toHaveCount(0);

  await flag.click();
  await expect(menu(page)).toBeVisible();
  // Directly under its own row, and a real button toggles it.
  const toggle = menu(page).getByRole("button", { name: /mctl setup/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(row(page, "Claude Code")).toBeHidden();
  await toggle.click();
  await expect(row(page, "Claude Code")).toBeVisible();

  // The settings search finds it by either name.
  await flag.click();
  await expect(menu(page)).toHaveCount(0);
  const filter = page.getByRole("textbox", { name: "Filter feature flags" });
  for (const query of ["mctl", "headless setup"]) {
    await filter.fill(query);
    await expect(page.getByRole("button", { name: /^Headless mode:/ })).toBeVisible();
  }
});

test("a fresh machine reads amber, and the mctl command walks to the not-on-PATH state with its line", async ({ dashboard: page, context, daemon }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openMenu(page, daemon.baseURL);

  // Six rows, in `mctl setup` order, coloured like the Setup checklist.
  await expect(menu(page).getByRole("listitem")).toHaveText([/mctl command/, /Claude Code/, /Mods can load/, /Mission Control mod/, /Mod is current/, /Foreman background service/]);
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveText("3 to fix");
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveClass(/setup-status-missing/);
  await expect(pill(page, "mctl command")).toHaveText("Not installed");
  await expect(pill(page, "mctl command")).toHaveClass(/setup-status-missing/);
  await expect(pill(page, "Claude Code")).toHaveText("Found");
  await expect(pill(page, "Claude Code")).toHaveClass(/setup-status-satisfied/);
  // Whether the mod can load is only knowable once it is installed, so on a fresh machine it is muted, not amber.
  await expect(pill(page, "Mods can load")).toHaveClass(/setup-status-unknown/);
  await expect(pill(page, "Mission Control mod")).toHaveClass(/setup-status-missing/);
  await expect(pill(page, "Mod is current")).toHaveText("Waiting");
  await expect(pill(page, "Mod is current")).toHaveClass(/setup-status-unknown/);
  // Foreman not installed is amber like any row not set up, but read-only here
  await expect(pill(page, "Foreman background service")).toHaveClass(/setup-status-missing/);
  // Foreman is read-only here: a link to Setup and no control of its own.
  await expect(row(page, "Foreman background service").getByRole("link", { name: /Settings > Setup/ })).toHaveAttribute("href", "#/settings/setup");
  await expect(row(page, "Foreman background service").getByRole("button")).toHaveCount(0);
  await expect(row(page, "Mod is current").getByRole("button")).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) await evidence(page, "fresh");

  await row(page, "mctl command").getByRole("button", { name: "Install mctl command" }).click();
  await expect(pill(page, "mctl command")).toHaveText("Not on PATH");
  await expect(pill(page, "mctl command")).toHaveClass(/setup-status-missing/);
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveText("3 to fix");
  expect(existsSync(join(daemon.home, ".local", "bin", "mctl"))).toBe(true);
  await expect(row(page, "mctl command").getByRole("button", { name: "Install mctl command" })).toHaveCount(0);
  // The exact line, with a Copy button, and the app never writes it for the person.
  await expect(row(page, "mctl command").getByText(PATH_LINE, { exact: true })).toBeVisible();
  expect(existsSync(join(daemon.home, ".zprofile"))).toBe(false);
  await row(page, "mctl command").getByRole("button", { name: "Copy" }).click();
  await expect(row(page, "mctl command").getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(PATH_LINE);
  if (process.env.MC_E2E_EVIDENCE) await evidence(page, "not-on-path");

  // The person pastes the line into their profile; Check again reads the login shell again.
  writeFileSync(join(daemon.home, ".zprofile"), PATH_LINE + "\n");
  await menu(page).getByRole("button", { name: "Check again" }).click();
  await expect(pill(page, "mctl command")).toHaveText("Installed");
  await expect(pill(page, "mctl command")).toHaveClass(/setup-status-satisfied/);
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveText("2 to fix");
});

test("a failing action shows its message in its own row, and the next try works", async ({ dashboard: page, daemon }) => {
  await openMenu(page, daemon.baseURL);
  claude.update({ failures: { "marketplace add": { exitCode: 1, stderr: "marketplace refused", times: 1 } } });
  await row(page, "Mission Control mod").getByRole("button", { name: "Install mod" }).click();
  const alert = row(page, "Mission Control mod").getByRole("alert");
  await expect(alert).toContainText("marketplace refused");
  await expect(pill(page, "Mission Control mod")).toHaveClass(/setup-status-missing/);
  // Every other row is untouched, and the controls are back.
  await expect(menu(page).getByRole("alert")).toHaveCount(1);
  await row(page, "Mission Control mod").getByRole("button", { name: "Install mod" }).click();
  await expect(pill(page, "Mission Control mod")).toHaveText("Installed");
  await expect(pill(page, "Mod is current")).toHaveText("Current");
  await expect(menu(page).getByRole("alert")).toHaveCount(0);
});

test("a failed Run full setup says why in the footer, and a failed Check again keeps the rows and says it could not read", async ({ dashboard: page, daemon }) => {
  await openMenu(page, daemon.baseURL);
  claude.update({ failures: { "marketplace add": { exitCode: 1, stderr: "marketplace refused", times: 10 } } });
  await menu(page).getByRole("button", { name: "Run full setup" }).click();
  const alert = menu(page).getByRole("alert");
  await expect(alert).toHaveCount(1);
  await expect(alert).toContainText("marketplace refused");
  // The failure is the run's, not a row's, and the controls are usable again.
  await expect(menu(page).getByRole("listitem").getByRole("alert")).toHaveCount(0);
  await expect(menu(page).getByRole("button", { name: "Run full setup" })).toBeEnabled();
  claude.update({ failures: {} });

  // Recovery through a different control: a successful Check again describes the rows as they are now, so
  // the run's old message goes.
  await menu(page).getByRole("button", { name: "Check again" }).click();
  await expect(menu(page).getByRole("button", { name: "Check again" })).toBeEnabled();
  await expect(menu(page).getByRole("alert")).toHaveCount(0);

  // A read that fails after a good one leaves the rows where they were and shows the error.
  await page.route(url => new URL(url).pathname === "/api/headless/setup", route => route.request().method() === "GET" ? route.fulfill({ status: 500, body: "{}" }) : route.continue());
  await menu(page).getByRole("button", { name: "Check again" }).click();
  await expect(menu(page).getByRole("alert").filter({ hasText: "could not read the setup checks" })).toBeVisible();
  await expect(menu(page).getByRole("listitem")).toHaveCount(6);
  await expect(pill(page, "Claude Code")).toHaveText("Found");
});

test("Run full setup turns every row green, and Check again refreshes a row changed outside the app", async ({ dashboard: page, daemon }) => {
  // The command and the Foreman service are not steps of `mctl setup`: the person owns the profile line
  // and the service has its own controls in Settings > Setup. Set them up the way a person would.
  writeFileSync(join(daemon.home, ".zprofile"), PATH_LINE + "\n");
  await openMenu(page, daemon.baseURL);
  await row(page, "mctl command").getByRole("button", { name: "Install mctl command" }).click();
  await expect(pill(page, "mctl command")).toHaveText("Installed");
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveText("2 to fix");

  // Check again reads the machine, not a remembered answer: a service started elsewhere shows up.
  await expect(pill(page, "Foreman background service")).toHaveText("Not installed");
  await expect(pill(page, "Foreman background service")).toHaveClass(/setup-status-missing/);
  // Installing the service is its own consented action in Settings > Setup, not a step of this menu.
  // New installs from Settings are the opt-in Background service preview, switched on the way an operator would.
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id: "background-service", enabled: true } })).ok()).toBe(true);
  const installed = await page.request.post(daemon.baseURL + "/api/service/install", { data: { consent: true } });
  expect(installed.ok()).toBe(true);
  await menu(page).getByRole("button", { name: "Check again" }).click();
  await expect(pill(page, "Foreman background service")).toHaveText("Installed");
  await expect(pill(page, "Foreman background service")).toHaveClass(/setup-status-satisfied/);
  await expect(pill(page, "Mission Control mod")).toHaveClass(/setup-status-missing/);

  await menu(page).getByRole("button", { name: "Run full setup" }).click();
  for (const label of ["mctl command", "Claude Code", "Mods can load", "Mission Control mod", "Mod is current", "Foreman background service"]) {
    await expect(pill(page, label)).toHaveClass(/setup-status-satisfied/);
  }
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveText("Ready");
  await expect(menu(page).locator(".headless-setup-head .setup-status")).toHaveClass(/setup-status-satisfied/);
  // When everything is green the footer says how to get to it, and the full-setup button steps aside.
  await expect(menu(page).getByText("Open a new Claude Code session to see Mission Control.", { exact: false })).toBeVisible();
  await expect(menu(page).getByText("/reload-plugins")).toBeVisible();
  await expect(menu(page).getByRole("button", { name: "Run full setup" })).toHaveCount(0);
  await expect(menu(page).getByRole("alert")).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) await evidence(page, "ready");
});

test("Run full setup turns on Skills and the retro skill, and Settings > Skills shows them on", async ({ dashboard: page, daemon }) => {
  // A machine with Skills off, as a headless user's is: the master switch and the retro row both off.
  const off = await page.request.put(daemon.baseURL + "/api/skills/config", { data: { enabled: false, skills: { retro: false } } });
  expect(off.ok()).toBe(true);
  await page.goto(`${daemon.baseURL}/#/settings/skills`);
  const master = page.getByRole("checkbox", { name: "Enable Mission Control skills" });
  const retro = page.getByRole("checkbox", { name: /^Enable \/retro in every .* session Mission Control starts$/ });
  await expect(master).not.toBeChecked();
  await expect(retro).not.toBeChecked();

  await openMenu(page, daemon.baseURL);
  await menu(page).getByRole("button", { name: "Run full setup" }).click();
  await expect(menu(page).getByRole("button", { name: "Run full setup" })).toBeEnabled();
  await expect(menu(page).getByRole("alert")).toHaveCount(0);

  // Both read the one setting: what setup wrote is what the Skills panel draws.
  await page.goto(`${daemon.baseURL}/#/settings/skills`);
  await expect(master).toBeChecked();
  await expect(retro).toBeChecked();
});

async function evidence(page: Page, name: string): Promise<void> {
  const dir = artifactsDir("headless-setup-menu");
  mkdirSync(dir, { recursive: true });
  const target = menu(page);
  await page.mouse.move(0, 0);
  await target.scrollIntoViewIfNeeded();
  for (const scheme of ["light", "dark"] as const) {
    // The default skin is the dark one; Daylight is the light one.
    await page.evaluate((skin) => { if (skin) document.documentElement.dataset.skin = skin; else delete document.documentElement.dataset.skin; }, scheme === "light" ? "daylight" : "");
    await target.screenshot({ path: `${dir}${name}-${scheme}.png` });
  }
}
