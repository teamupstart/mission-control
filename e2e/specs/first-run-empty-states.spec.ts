import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { tempDir } from "../../test/temp-root.mjs";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo, type DaemonHandle } from "../fixtures/daemon.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { setupRow } from "../fixtures/setup-panel.ts";

/**
 * A brand new install with no repositories is told where to go, instead of meeting an empty
 * field: the Repo field says nothing is indexed and opens Setup's directory editor, a GitHub
 * slug or URL is explained before submit, a disabled Dispatch button names what is missing,
 * the empty fleet offers Dispatch and repository setup, and the setup banner opens the failing
 * Setup row. And an install WITH repositories sees the field and the fleet it always had.
 *
 * Cloning from GitHub is on by default, and where it is on the first-run card and the Repo
 * field's clone row replace the notes asserted here (`first-run-clone-card.spec.ts` and
 * `clone-from-repo-field.spec.ts` cover them). The note cases therefore switch cloning off, as an
 * install that chose to would have it; the doors, banner and fleet cases that never meet the card
 * run on the default.
 *
 * Nothing here dispatches, so no agent binary runs and no model tokens are spent.
 */

const EVIDENCE = artifactsDir("first-run-empty-states");

/**
 * The one indexed directory: real and empty, OUTSIDE the daemon's state home, as an operator's
 * `~/code` with nothing cloned into it yet would be. Indexed through the saved configuration
 * (not `MISSION_WORKSPACE_DIRS`), because a new install's index is the editable one, and Setup's
 * add-directory control, which every door below opens, is drawn only for that.
 */
const EMPTY_CODE = join(realpathSync(tempDir("mc-e2e-first-run-")), "code");
mkdirSync(EMPTY_CODE, { recursive: true });

const REPO_FIELD = "search repos or type a path…";
const TASK_FIELD = "What should this agent do?";
const EMPTY_NOTE = "No repositories on this machine yet.";
const GITHUB_NOTE = "That is a GitHub repository. Mission Control dispatches into a checkout on this machine.";

async function shoot(page: Page, name: string, { keepPointer = false } = {}): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Kept only for a shot of the tooltip the pointer is holding open.
  if (!keepPointer) await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/first-run-empty-states/${name}.png`);
}

/** Replace the indexed directories with `paths`, as Setup's editor saves them. */
async function indexDirectories(daemon: DaemonHandle, paths: string[]): Promise<void> {
  const url = `${daemon.baseURL}/api/repo-index`;
  const { revision } = await (await fetch(url)).json() as { revision: number };
  const response = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision, directories: paths.map((path) => ({ path })) }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** An install that switched cloning from GitHub off, which is when these notes are what the Repo field shows. */
async function switchCloningOff(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "repository-clone", enabled: false }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** Index only the empty folder, and load the dashboard again so it reads that install. */
async function startEmpty(page: Page, daemon: DaemonHandle): Promise<void> {
  await indexDirectories(daemon, [EMPTY_CODE]);
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
}

async function openDispatch(page: Page): Promise<Locator> {
  // Exact: the empty fleet's own "Dispatch your first agent" is a second button on this page.
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Setup is open on its Repositories family, at the add-directory control, and flashed it. */
async function expectRepositorySetup(page: Page): Promise<void> {
  await expect(page).toHaveURL(/#\/settings\/setup$/);
  const rail = page.getByRole("navigation", { name: "Setup families" });
  await expect(rail.getByRole("button", { name: /^Repositories(:|$)/ })).toHaveAttribute("aria-current", "true");
  await expect(page.getByLabel("Directory to index")).toBeVisible();
  await expect(page.locator('[data-anchor="setup/repositories-add"]')).toHaveClass(/settings-flash/);
}

test.describe("on an install with no repositories", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("the Repo field says nothing is indexed, names what each disabled button is missing, and opens repository setup", async ({
    dashboard,
    daemon,
  }) => {
    // Tall enough that the Repo note and the footer's buttons are both in one shot.
    await dashboard.setViewportSize({ width: 1280, height: 1100 });
    await switchCloningOff(daemon);
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);

    await expect(dialog.getByText("0 repos found", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/type to filter/)).toHaveCount(0);
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();
    const door = dialog.getByRole("button", { name: "Set up repositories" });
    await expect(door).toBeVisible();

    const dispatchNow = dialog.getByRole("button", { name: "Dispatch now" });
    const backlog = dialog.getByRole("button", { name: "Add to backlog" });
    await expect(dispatchNow).toBeDisabled();
    await expect(dispatchNow).toHaveAccessibleDescription("Choose a repository first");
    await expect(backlog).toBeDisabled();
    await expect(backlog).toHaveAccessibleDescription("Choose a repository first");
    await dialog.getByPlaceholder(TASK_FIELD).fill("Add a changelog entry for the new flag.");
    await expect(dispatchNow).toBeDisabled();
    await expect(dispatchNow).toHaveAccessibleDescription("Choose a repository first");
    // And a pointer reads the same sentence. The bubble is paint only (`aria-hidden`; the
    // description above is what a screen reader gets), so it is found by what it shows.
    await dispatchNow.hover({ force: true });
    await expect(dashboard.locator(".tooltip").filter({ hasText: "Choose a repository first" })).toBeVisible();
    await shoot(dashboard, "01-dispatch-empty-index", { keepPointer: true });

    const typedRepo = join(EMPTY_CODE, "widgets");
    const typedTask = "Add a changelog entry for the new flag.";
    await dialog.getByPlaceholder(REPO_FIELD).fill(typedRepo);
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();

    await door.click();
    await expect(dialog).toBeHidden();
    await expectRepositorySetup(dashboard);
    await dashboard.getByLabel("Directory to index").scrollIntoViewIfNeeded();
    await shoot(dashboard, "02-repository-setup");

    const reopened = await openDispatch(dashboard);
    await expect(reopened.getByPlaceholder(REPO_FIELD)).toHaveValue(typedRepo);
    await expect(reopened.getByPlaceholder(TASK_FIELD)).toHaveValue(typedTask);
  });

  test("a GitHub slug or URL is explained before submit, and a missing task is named", async ({
    dashboard,
    daemon,
  }) => {
    await switchCloningOff(daemon);
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);
    const repo = dialog.getByPlaceholder(REPO_FIELD);
    const dispatchNow = dialog.getByRole("button", { name: "Dispatch now" });

    await repo.fill("acme/widgets");
    await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Set up repositories" })).toBeVisible();
    await expect(dispatchNow).toBeDisabled();
    await expect(dispatchNow).toHaveAccessibleDescription("Describe the task first");
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toHaveAccessibleDescription("Describe the task first");
    await shoot(dashboard, "03-slug-note");

    await repo.fill("https://github.com/acme/widgets/tree/main/src");
    await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();
    await repo.fill("git@github.com:acme/widgets.git");
    await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();

    await repo.fill("https://gitlab.com/acme/widgets");
    await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();
    await repo.fill(join(EMPTY_CODE, "widgets"));
    await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();

    // The note never blocks submit; the daemon's refusal of a non-checkout is the backstop.
    await repo.fill("acme/widgets");
    await dialog.getByPlaceholder(TASK_FIELD).fill("Add a changelog entry for the new flag.");
    await expect(dispatchNow).toBeEnabled();
    await expect(dispatchNow).toHaveAccessibleDescription(/Provision a worktree and launch the agent now/);
  });

  test("Guided dispatch's Repo question carries the same note", async ({ dashboard, daemon }) => {
    await switchCloningOff(daemon);
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);
    await dialog.getByRole("switch", { name: "Guided" }).click();
    await expect(dialog.getByRole("navigation", { name: "Guided dispatch" })).toBeVisible();
    await expect(dialog.getByText("Which repo is this for?")).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();
    await shoot(dashboard, "04-guided-empty-index");

    await dialog.getByRole("button", { name: "Set up repositories" }).click();
    await expect(dialog).toBeHidden();
    await expectRepositorySetup(dashboard);
  });

  test("the empty fleet offers Dispatch and repository setup", async ({ dashboard, daemon }) => {
    await switchCloningOff(daemon);
    await startEmpty(dashboard, daemon);
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await expect(dashboard.getByText(/session in a terminal pane and it will appear/)).toBeVisible();
    await expect(dashboard.getByText(EMPTY_NOTE)).toBeVisible();
    await shoot(dashboard, "05-empty-fleet");

    await dashboard.getByRole("button", { name: "Dispatch your first agent" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await dashboard.getByRole("button", { name: "Set up repositories" }).click();
    await expectRepositorySetup(dashboard);
  });

  test("the fleet's doors stand down once a checkout is cloned into the indexed folder", async ({
    dashboard,
    daemon,
  }) => {
    // Its own folder, because this case puts a repository in it.
    const folder = join(realpathSync(tempDir("mc-e2e-first-run-clone-")), "code");
    mkdirSync(folder, { recursive: true });
    await indexDirectories(daemon, [folder]);
    await dashboard.reload();
    const banner = dashboard.getByRole("status", { name: "Machine setup needs attention" });
    const firstDispatch = dashboard.getByRole("button", { name: "Dispatch your first agent" });
    await expect(firstDispatch).toBeVisible();
    await expect(banner).toBeVisible();

    // A terminal clone, then the window regaining focus.
    seedRepo(folder, "widgets");
    await dashboard.evaluate(() => window.dispatchEvent(new Event("focus")));

    await expect(firstDispatch).toHaveCount(0);
    await expect(dashboard.getByRole("button", { name: "Set up repositories" })).toHaveCount(0);
    await expect(dashboard.getByText(EMPTY_NOTE)).toHaveCount(0);
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await expect(banner).toHaveCount(0);
  });
});

/** An empty folder named by `MISSION_WORKSPACE_DIRS`, so the index is the environment's, not editable. */
const ENV_EMPTY_CODE = join(realpathSync(tempDir("mc-e2e-first-run-env-")), "code");
mkdirSync(ENV_EMPTY_CODE, { recursive: true });

test.describe("on an install whose empty index is set by MISSION_WORKSPACE_DIRS", () => {
  test.use({ daemonEnv: { MISSION_WORKSPACE_DIRS: ENV_EMPTY_CODE } });

  test("both doors land on how to add a directory to the environment, not on a missing control", async ({
    dashboard,
    daemon,
  }) => {
    await switchCloningOff(daemon);
    await dashboard.reload();
    const notice = dashboard.locator('[data-anchor="setup/repositories-add"]');
    const expectEnvironmentNotice = async (): Promise<void> => {
      await expect(dashboard).toHaveURL(/#\/settings\/setup$/);
      const rail = dashboard.getByRole("navigation", { name: "Setup families" });
      await expect(rail.getByRole("button", { name: /^Repositories(:|$)/ })).toHaveAttribute("aria-current", "true");
      // The add control is not drawn for an environment-owned index.
      await expect(dashboard.getByLabel("Directory to index")).toHaveCount(0);
      await expect(dashboard.getByText("Set by the environment.")).toBeVisible();
      await expect(notice).toHaveText("To index another directory, add it to MISSION_WORKSPACE_DIRS and restart the daemon.");
      await expect(notice).toHaveClass(/settings-flash/);
    };

    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByText(EMPTY_NOTE)).toBeVisible();
    await dialog.getByRole("button", { name: "Set up repositories" }).click();
    await expect(dialog).toBeHidden();
    await expectEnvironmentNotice();
    await shoot(dashboard, "09-environment-index");

    await dashboard.goto(`${new URL(dashboard.url()).origin}/#/fleet`);
    await dashboard.getByRole("button", { name: "Set up repositories" }).click();
    await expectEnvironmentNotice();
  });
});

test.describe("the setup banner on an install with no repositories", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" }, setupReminder: true });

  test("Open Setup opens the first row that needs attention, and that is the repository row", async ({
    dashboard,
    daemon,
  }) => {
    await indexDirectories(daemon, [EMPTY_CODE]);
    // Which rows need attention is the daemon's reading of this machine; the banner's link
    // follows the first. Asserted here rather than assumed, so a runner with another gap says so.
    // Polled, because the daemon's repository scan settles behind the index change.
    await expect.poll(async () => {
      const checks = await (await fetch(`${daemon.baseURL}/api/setup/checks`)).json() as {
        banner: { attentionRowIds: { source: string; id: string }[] };
      };
      return checks.banner.attentionRowIds[0];
    }, { timeout: 15_000 }).toEqual({ source: "derived", id: "indexed-repositories" });
    await dashboard.reload();

    const banner = dashboard.getByRole("status", { name: "Machine setup needs attention" });
    await expect(banner).toBeVisible();
    const open = banner.getByRole("link", { name: "Open Setup" });
    await expect(open).toHaveAttribute("href", "#/settings/setup?anchor=setup%2Fderived-indexed-repositories");
    await shoot(dashboard, "06-banner");

    await open.click();
    await expect(dashboard).toHaveURL(/#\/settings\/setup$/);
    const rail = dashboard.getByRole("navigation", { name: "Setup families" });
    await expect(rail.getByRole("button", { name: /^Repositories(:|$)/ })).toHaveAttribute("aria-current", "true");
    const row = setupRow(dashboard, "derived-indexed-repositories");
    await expect(row).toContainText("At least one detected repository");
    await expect(row).toHaveClass(/settings-flash/);
    await shoot(dashboard, "07-banner-opened-row");
  });
});

test.describe("on an install with repositories", () => {
  test("the Repo field and the fleet are as they were, and a GitHub slug is still explained", async ({
    dashboard,
    daemon,
  }) => {
    await switchCloningOff(daemon);
    await dashboard.reload();
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await expect(dashboard.getByText(EMPTY_NOTE)).toHaveCount(0);
    await expect(dashboard.getByRole("button", { name: "Dispatch your first agent" })).toHaveCount(0);
    await expect(dashboard.getByRole("button", { name: "Set up repositories" })).toHaveCount(0);

    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByText(/^\d+ repos? found - type to filter$/)).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toHaveCount(0);
    await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);

    const repo = dialog.getByPlaceholder(REPO_FIELD);
    await repo.fill("acme/widgets");
    await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();
    await shoot(dashboard, "08-slug-note-with-repositories");

    // Explained even while the picker matches a checkout by path; only taking it clears the note.
    await repo.fill("workspace/demo-repo");
    await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();
    const option = dashboard.getByRole("option", { name: /demo-repo/ });
    await expect(option).toBeVisible();
    await option.click();
    await expect(repo).not.toHaveValue("workspace/demo-repo");
    await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
  });
});
