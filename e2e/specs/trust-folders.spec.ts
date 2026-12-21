import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page, Route } from "@playwright/test";

import { expect, test, waitForSeededFlags } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { daemonApi } from "../fixtures/copilot.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { seedRepo } from "../fixtures/daemon.ts";
import { openRepositorySetup } from "../fixtures/setup-panel.ts";
import { tempDir } from "../../test/temp-root.mjs";

const EVIDENCE = artifactsDir("trust-folders");

/**
 * Settings > Trust's trusted folders (`trusted-folders` preview, phases 3 and 5 of
 * docs/plans/trusted-folders/).
 *
 * Add repositories groups the workspace's repositories under each indexed directory with a
 * switch that trusts the whole directory, and a typed folder path trusts and indexes it. The
 * matrix draws each trusted folder as one collapsible row, collapsed by default, with the
 * repositories it covers nested under it, and stopping trust asks first, naming who loses it.
 * A repository that lands in a trusted folder after its directories were walked is tagged
 * **new** until the operator marks arrivals seen.
 * Every claim about a grant is also read back from the daemon's own allowlists, because a pill
 * that changes without the write is a lie.
 *
 * Nothing here dispatches, so no agent binary runs and no model tokens are spent.
 */

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/trust-folders/${name}.png`);
}

async function setFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "trusted-folders", enabled }, "PUT");
}

/** One subsystem's stored repository allowlist, read straight from the daemon. */
async function allowlist(baseURL: string, route: string): Promise<string[]> {
  const res = await fetch(`${baseURL}/api/${route}/config`);
  return ((await res.json()) as { repoAllowlist: string[] }).repoAllowlist;
}

async function expectAllowlists(baseURL: string, folderGrants: string[], shipping: string[]): Promise<void> {
  for (const owner of ["foreman", "workflows", "inspector"]) {
    await expect.poll(async () => (await allowlist(baseURL, owner)).sort()).toEqual([...folderGrants].sort());
  }
  await expect.poll(async () => (await allowlist(baseURL, "shipping")).sort()).toEqual([...shipping].sort());
}

/** What the window does when the operator comes back to it from a terminal. */
async function returnToWindow(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

function panes(page: Page): { addPane: Locator; list: Locator; table: Locator } {
  const addPane = page.getByRole("group", { name: "Add repositories" });
  return {
    addPane,
    list: addPane.getByRole("list", { name: "Repositories to add" }),
    table: page.getByRole("table", { name: "Repository trust grants" }),
  };
}

/**
 * Open Settings > Trust on a page that was loaded after the lists were seeded.
 *
 * The `dashboard` fixture boots the app before the test body, so a list seeded through the
 * daemon's API afterwards is not in the page: `goto` to a hash route only navigates inside the
 * running app, which keeps the allowlists it read at boot until its next 4 s poll. An Add that
 * resolves its paths while that poll lands finds the lists changed under it and refuses, by
 * design, saying nothing was added. Reloading makes the page's first read of every allowlist
 * come after the seed, so no later poll can change what an add planned against.
 */
async function openTrustAfterSeeding(page: Page, baseURL: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/#/settings/trust`);
  await page.reload();
}

/** A nested row's folder-granted cell, by the name a screen reader reads it with. */
const folderCell = (table: Locator, grant: string, repo: string, folder: string): Locator =>
  table.getByRole("img", { name: `${grant} for ${repo}: granted by ${folder}` });

/**
 * A folder of repositories OUTSIDE the daemon's home. The fixture's `MISSION_HOME` is also its
 * `HOME`, so every folder under `~` - the seeded workspace included - is inside Mission Control's
 * state directory, which the daemon rightly refuses to trust as a folder. The bare origins
 * `seedRepo` makes go beside the folder, not inside it, so they are not scanned as repositories.
 */
function repositoryFolder(names: string[]): { folder: string; repos: string[] } {
  const folder = join(realpathSync(tempDir("mc-e2e-folder-")), "code");
  mkdirSync(folder, { recursive: true });
  return { folder, repos: names.map((name) => seedRepo(folder, name)) };
}

/** Add a directory to the config-backed repository index, as Settings > Setup > Repositories does. */
async function indexDirectory(daemon: DaemonHandle, path: string): Promise<void> {
  const view = await daemonApi<{ revision: string; directories: { path: string }[] }>(daemon, "/api/repo-index");
  await daemonApi(daemon, "/api/repo-index", {
    directories: [...view.directories.map((row) => ({ path: row.path })), { path }],
    revision: view.revision,
  }, "PUT");
}

/** Take a directory out of the config-backed repository index. */
async function unindexDirectory(daemon: DaemonHandle, path: string): Promise<void> {
  const view = await daemonApi<{ revision: string; directories: { path: string }[] }>(daemon, "/api/repo-index");
  await daemonApi(daemon, "/api/repo-index", {
    directories: view.directories.filter((row) => row.path !== path).map((row) => ({ path: row.path })),
    revision: view.revision,
  }, "PUT");
}

/** A walk that started after this call, as Trust's focus re-read asks for. */
async function rescan(daemon: DaemonHandle): Promise<void> {
  await daemonApi(daemon, "/api/repos?rescan=1");
}

/** The time the daemon serves for an arrival not yet marked seen, or null. */
async function unseenArrival(daemon: DaemonHandle, folder: string, repo: string): Promise<number | null> {
  const view = await daemonApi<{ folders: { path: string; coveredRepos: { path: string; firstSeenAt: number | null }[] }[] }>(daemon, "/api/trust/folders");
  return view.folders.find((f) => f.path === folder)?.coveredRepos.find((c) => c.path === repo)?.firstSeenAt ?? null;
}

test.describe("with the trusted-folders preview on", () => {
  // A config-backed index, so a folder outside the seeded workspace can be indexed.
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test.beforeEach(async ({ daemon }) => {
    await setFlag(daemon, true);
  });

  test("trust a folder through its switch, see a clone land under it, then stop trusting it", async ({ dashboard, daemon }) => {
    const { folder, repos: [api, web] } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const toggle = addPane.getByRole("switch", { name: `Trust every repository in ${folder}` });
    const group = list.getByRole("list", { name: `Repositories in ${folder}` });

    // Empty: the folder is a group with its switch off, and the matrix has no folder row.
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(group.getByRole("checkbox", { name: `Select ${api}` })).toBeVisible();
    await expect(group.getByRole("checkbox", { name: `Select ${web}` })).toBeVisible();
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toHaveCount(0);
    await expect(dashboard.getByText("No repositories yet. Pick some on the left and add them.")).toBeVisible();
    await shoot(dashboard, "01-empty");

    // Trust it: one folder entry in the Foreman, Workflows and GitHub Inspector lists, none in
    // Shipping's, and one collapsed row naming how many repositories it covers.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expectAllowlists(daemon.baseURL, [folder], []);
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await expect(folderRow).toHaveAttribute("aria-expanded", "false");
    await expect(folderCell(table, "Foreman sends live", api!, folder)).toHaveCount(0);
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews"]) {
      await expect(table.getByRole("img", { name: `${grant} for every repository in ${folder}: granted` })).toBeVisible();
    }
    await expect(table.getByText("per repo")).toBeVisible();
    // Its repositories are trusted by it now, so neither can be picked.
    await expect(group.getByRole("checkbox")).toHaveCount(0);
    await expect(group.getByText("trusted by folder")).toHaveCount(2);

    // Expanded, the covered repositories are nested under it with dashed, untoggleable cells
    // and a YOLO merges cell of their own.
    await folderRow.click();
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");
    for (const repo of [api!, web!]) {
      await expect(folderCell(table, "Foreman sends live", repo, folder)).toBeVisible();
      await expect(folderCell(table, "GitHub Inspector posts reviews", repo, folder)).toBeVisible();
      await expect(table.getByRole("button", { name: `Grant: YOLO merges for ${repo}` })).toBeVisible();
    }
    await shoot(dashboard, "02-trusted-expanded");

    // A repository cloned into the folder while Trust is open is covered at once, and appears
    // under it when the window regains focus.
    const cloned = seedRepo(folder, "cloned-into-folder");
    await returnToWindow(dashboard);
    await expect(table.getByRole("button", { name: `${folder}, 3 repositories` })).toBeVisible();
    await expect(folderCell(table, "Workflows act", cloned, folder)).toBeVisible();
    await shoot(dashboard, "03-clone-appears");

    // Stop trusting it from the row: the confirmation names every repository that loses trust.
    await table.getByRole("button", { name: `Stop trusting ${folder}` }).click();
    const confirm = dashboard.getByRole("group", { name: `Stop trusting ${folder}?` });
    await expect(confirm).toContainText("These lose all trust:");
    for (const name of ["api", "web", "cloned-into-folder"]) await expect(confirm).toContainText(name);
    await shoot(dashboard, "04-revoke-confirm");
    await confirm.getByRole("button", { name: `Stop trusting ${folder}` }).click();

    await expect(confirm).toHaveCount(0);
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [], []);
    // Its repositories return to Add repositories, pickable again.
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    for (const repo of [api!, web!, cloned]) {
      await expect(group.getByRole("checkbox", { name: `Select ${repo}` })).toBeVisible();
    }
    await shoot(dashboard, "05-revoked");
  });

  test("a nested repository's YOLO cell is its own, and Keep each as its own grant leaves per-repository rows", async ({ dashboard, daemon }) => {
    const { folder, repos: [api, web] } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    // YOLO is armed, and demo-repo may merge with nothing reviewing it: the positive control.
    await daemonApi(daemon, "/api/shipping/config", { autoMerge: true, repoAllowlist: [daemon.repo] }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    const blindSpot = dashboard.locator(".trust-trap-note");
    await expect(blindSpot).toContainText("demo-repo");
    const toggle = addPane.getByRole("switch", { name: `Trust every repository in ${folder}` });
    await toggle.click();
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await folderRow.click();

    // YOLO merges is never the folder's: the click writes this repository's own entry.
    await table.getByRole("button", { name: `Grant: YOLO merges for ${api}` }).click();
    await expectAllowlists(daemon.baseURL, [folder], [daemon.repo, api!]);
    await expect(table.getByRole("button", { name: `Revoke: YOLO merges for ${api}` })).toBeVisible();
    // GitHub Inspector reviews `api` through the folder, so YOLO there is not a blind spot -
    // while demo-repo, which nothing reviews, still is.
    await expect(blindSpot).toContainText("demo-repo");
    await expect(blindSpot).not.toContainText("api");

    // Switching the group off asks the same question, beside the switch.
    await toggle.click();
    const confirm = dashboard.getByRole("group", { name: `Stop trusting ${folder}?` });
    await expect(confirm).toContainText(/Loses all trust: .*web/);
    await expect(confirm).toContainText(/Loses some grants: .*api \(Foreman, Workflows, GitHub Inspector\)/);
    await shoot(dashboard, "06-switch-off-confirm");
    await confirm.getByRole("button", { name: "Keep each as its own grant instead" }).click();

    // The folder entry is gone and each repository holds the three grants as its own.
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [api!, web!], [daemon.repo, api!]);
    for (const repo of [api!, web!]) {
      await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${repo}` })).toBeVisible();
    }
    await shoot(dashboard, "07-kept-as-own-grants");
  });
});

test.describe("a repository that arrives in a trusted folder", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test.beforeEach(async ({ daemon }) => {
    await setFlag(daemon, true);
  });

  test("is tagged new on the folder row, its nested row and its group until Mark seen, which a reload keeps", async ({ dashboard, daemon }) => {
    const { folder, repos: [api] } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const group = list.getByRole("list", { name: `Repositories in ${folder}` });
    // The walk this page opened with saw `api`: what is already there when a folder is first
    // walked is never an arrival.
    await expect(group.getByRole("checkbox", { name: `Select ${api}` })).toBeVisible();
    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    const folderRow = table.getByRole("button", { name: `${folder}, 1 repository` });
    await expect(folderRow).toBeVisible();
    await expect(table.getByText("+1 new")).toHaveCount(0);
    await expect(table.getByRole("button", { name: "Mark seen" })).toHaveCount(0);

    // Cloned in a terminal while Trust is open; the operator comes back to the window.
    const cloned = seedRepo(folder, "arrived");
    await returnToWindow(dashboard);
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
    // Collapsed, the chip already says it; opened, the arrival's own row carries the tag.
    await table.getByRole("button", { name: `${folder}, 2 repositories` }).click();
    const arrivedRow = table.locator(".trust-repo.is-nested", { hasText: "arrived" });
    await expect(arrivedRow.getByText("new", { exact: true })).toBeVisible();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "api" }).getByText("new", { exact: true })).toHaveCount(0);
    // In Add repositories the arrival leads its folder's group, tagged.
    await expect(group.getByRole("listitem").first()).toContainText("arrived");
    await expect(group.getByRole("listitem").first().getByText("new", { exact: true })).toBeVisible();
    await expect(group.getByText("new", { exact: true })).toHaveCount(1);
    // The daemon says when it first saw the arrival, and nothing about the repository already there.
    const view = await daemonApi<{ folders: { path: string; coveredRepos: { path: string; firstSeenAt: number | null }[] }[] }>(daemon, "/api/trust/folders");
    const covered = view.folders.find((f) => f.path === folder)!.coveredRepos;
    expect(covered.find((c) => c.path === api)!.firstSeenAt).toBeNull();
    expect(covered.find((c) => c.path === cloned)!.firstSeenAt).toEqual(expect.any(Number));
    await shoot(dashboard, "08-arrival-tagged");

    // Mark seen clears every tag, and the daemon now holds that arrival as seen.
    await table.getByRole("button", { name: "Mark seen" }).click();
    await expect(table.getByText("+1 new")).toHaveCount(0);
    await expect(table.getByRole("button", { name: "Mark seen" })).toHaveCount(0);
    await expect(arrivedRow.getByText("new", { exact: true })).toHaveCount(0);
    await expect(group.getByText("new", { exact: true })).toHaveCount(0);
    expect(await unseenArrival(daemon, folder, cloned)).toBeNull();
    await shoot(dashboard, "09-arrival-marked-seen");

    // Reloaded, nothing is new again: the acknowledgement is stored, not held by the page.
    await dashboard.reload();
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await expect(table.getByText("+1 new")).toHaveCount(0);
    await expect(group.getByRole("listitem").filter({ hasText: "arrived" })).toBeVisible();
    await expect(group.getByText("new", { exact: true })).toHaveCount(0);
  });
});

test.describe("a Mark seen the daemon does not save", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("keeps the arrival tagged and says so, and a retry that saves clears it for good", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder });
    await daemonApi(daemon, "/api/repos?rescan=1");
    const cloned = seedRepo(folder, "arrived");
    await daemonApi(daemon, "/api/repos?rescan=1");
    const firstSeenAt = await unseenArrival(daemon, folder, cloned);
    expect(firstSeenAt).toEqual(expect.any(Number));

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { table } = panes(dashboard);
    const chip = table.getByText("+1 new", { exact: true });
    const markSeen = table.getByRole("button", { name: "Mark seen" });
    await expect(chip).toBeVisible();

    // The daemon refuses the acknowledgement, as it would with its disk full.
    const refuse = async (route: Route) => {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "database or disk is full" }) });
    };
    await dashboard.route("**/api/trust/folders/arrivals/seen", refuse);
    await markSeen.click();
    const alert = dashboard.getByRole("alert").filter({ hasText: "Couldn't mark the new repositories seen" });
    await expect(alert).toBeVisible();
    await expect(chip).toBeVisible();
    await expect(markSeen).toBeVisible();
    await expect(alert).toContainText("database or disk is full");
    expect(await unseenArrival(daemon, folder, cloned)).toBe(firstSeenAt);
    await shoot(dashboard, "10-mark-seen-refused");

    // Still unacknowledged after a reload: nothing was stored.
    await dashboard.unroute("**/api/trust/folders/arrivals/seen", refuse);
    await dashboard.reload();
    await expect(chip).toBeVisible();

    // A retry that saves clears the tag, the message and, after a reload, still nothing is new.
    await markSeen.click();
    await expect(chip).toHaveCount(0);
    expect(await unseenArrival(daemon, folder, cloned)).toBeNull();
    await expect(dashboard.getByText("Couldn't mark the new repositories seen")).toHaveCount(0);
    await dashboard.reload();
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await expect(chip).toHaveCount(0);
  });
});

test.describe("an arrival out of the index while another is marked seen", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("is still new when its directory is indexed again, because it was never shown to be marked seen", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder: first } = repositoryFolder(["api"]);
    const { folder: second } = repositoryFolder(["web"]);
    for (const folder of [first, second]) {
      await indexDirectory(daemon, folder);
      await daemonApi(daemon, "/api/trust/folders", { path: folder });
    }
    await rescan(daemon);

    // An arrival in the first folder that nobody marks seen; then that folder leaves the index.
    const hidden = seedRepo(first, "hidden-arrival");
    await rescan(daemon);
    const hiddenAt = await unseenArrival(daemon, first, hidden);
    expect(hiddenAt).toEqual(expect.any(Number));
    await unindexDirectory(daemon, first);
    await rescan(daemon);

    // A later arrival in the second folder is the only one Trust shows, and it is marked seen.
    const later = seedRepo(second, "later-arrival");
    await rescan(daemon);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { table } = panes(dashboard);
    const folderCellOf = (folder: string, count: number) =>
      table.locator(".trust-repo.trust-folder-c", { has: dashboard.getByRole("button", { name: `${folder}, ${count} ${count === 1 ? "repository" : "repositories"}` }) });
    await expect(folderCellOf(second, 2).getByText("+1 new", { exact: true })).toBeVisible();
    await expect(table.getByText(/^\+\d+ new$/)).toHaveCount(1);
    await table.getByRole("button", { name: "Mark seen" }).click();
    await expect(table.getByText(/^\+\d+ new$/)).toHaveCount(0);
    expect(await unseenArrival(daemon, second, later)).toBeNull();

    // The first folder is indexed again: its arrival was never shown, so it is still new.
    await indexDirectory(daemon, first);
    await rescan(daemon);
    expect(await unseenArrival(daemon, first, hidden)).toBe(hiddenAt);
    await dashboard.reload();
    await expect(folderCellOf(first, 2).getByText("+1 new", { exact: true })).toBeVisible();
    await expect(folderCellOf(second, 2).getByText(/new$/)).toHaveCount(0);
    await table.getByRole("button", { name: `${first}, 2 repositories` }).click();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "hidden-arrival" }).getByText("new", { exact: true })).toBeVisible();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "later-arrival" })).toHaveCount(0);
    await shoot(dashboard, "11-hidden-arrival-still-new");
  });
});

test.describe("Mark seen under the matrix filter", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("marks only the arrivals the filter keeps; one it hides stays new", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder });
    await rescan(daemon);
    const kept = seedRepo(folder, "alpha-arrival");
    const hidden = seedRepo(folder, "zulu-arrival");
    await rescan(daemon);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { table } = panes(dashboard);
    await expect(table.getByText("+2 new", { exact: true })).toBeVisible();

    // Filtered to one arrival: the folder opens on it, and its chip counts only it.
    const filter = dashboard.getByRole("searchbox", { name: "Filter trusted repositories" });
    await filter.fill("alpha-arrival");
    await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "zulu-arrival" })).toHaveCount(0);
    await table.getByRole("button", { name: "Mark seen" }).click();
    await expect(table.getByText(/^\+\d+ new$/)).toHaveCount(0);
    expect(await unseenArrival(daemon, folder, kept)).toBeNull();
    expect(await unseenArrival(daemon, folder, hidden)).toEqual(expect.any(Number));

    // The filter cleared: the arrival it hid is still new.
    await filter.fill("");
    await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
    await table.getByRole("button", { name: `${folder}, 3 repositories` }).click();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "zulu-arrival" }).getByText("new", { exact: true })).toBeVisible();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "alpha-arrival" }).getByText("new", { exact: true })).toHaveCount(0);
  });
});

test.describe("a repository cloned into a folder before it is trusted", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("is not tagged new when the folder is trusted, while one cloned after is", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await rescan(daemon);
    const before = seedRepo(folder, "cloned-before-trust");
    await rescan(daemon);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await expect(table.getByText(/^\+\d+ new$/)).toHaveCount(0);
    expect(await unseenArrival(daemon, folder, before)).toBeNull();

    const after = seedRepo(folder, "cloned-after-trust");
    await returnToWindow(dashboard);
    await expect(table.getByRole("button", { name: `${folder}, 3 repositories` })).toBeVisible();
    await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
    expect(await unseenArrival(daemon, folder, after)).toEqual(expect.any(Number));
  });
});

test.describe("Mark seen with more arrivals than one request takes", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("sends them in batches of 10,000 in order, stops at a refused batch leaving the rest tagged, and a retry finishes", async ({ dashboard, daemon }) => {
    test.setTimeout(120_000);
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder });
    await rescan(daemon);

    // 20,001 unseen arrivals in the real trusted folder's view, which the daemon would only hold
    // after that many clones. This route plays the daemon's part for them: it serves each one
    // until a Mark seen request marks it, and refuses the second request, as a full disk would.
    const SYNTHETIC = 20_001;
    const synthetic = Array.from({ length: SYNTHETIC }, (_, i) => ({ path: `${folder}/synthetic/r${String(i).padStart(5, "0")}`, firstSeenAt: 1_797_000_000_000 + i }));
    const marked = new Set<string>();
    const requests: { size: number; paths: string[] }[] = [];
    const withSynthetic = async (): Promise<Record<string, unknown>> => {
      const view = await daemonApi<{ folders: { path: string; coveredRepos: { path: string; firstSeenAt: number | null }[] }[] }>(daemon, "/api/trust/folders");
      for (const f of view.folders) {
        // A marked arrival is still covered, served with no time, as the daemon serves it.
        if (f.path === folder) f.coveredRepos = [...f.coveredRepos, ...synthetic.map((a) => ({ path: a.path, firstSeenAt: marked.has(a.path) ? null : a.firstSeenAt }))];
      }
      return view;
    };
    await dashboard.route("**/api/trust/folders", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ json: await withSynthetic() });
    });
    await dashboard.route("**/api/trust/folders/arrivals/seen", async (route) => {
      const { arrivals } = route.request().postDataJSON() as { arrivals: { path: string; firstSeenAt: number }[] };
      requests.push({ size: arrivals.length, paths: arrivals.map((a) => a.path) });
      if (requests.length === 2) {
        await route.fulfill({ status: 500, json: { error: "The record of which repositories were seen could not be saved: database or disk is full" } });
        return;
      }
      for (const a of arrivals) marked.add(a.path);
      await route.fulfill({ json: { ...(await withSynthetic()), indexWarning: null, repositoryScanError: null } });
    });

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { table } = panes(dashboard);
    await expect(table.getByText(`+${SYNTHETIC} new`, { exact: true })).toBeVisible();
    await table.getByRole("button", { name: "Mark seen" }).click();

    // The first batch is marked; the second is refused; no third is sent.
    const alert = dashboard.getByRole("alert").filter({ hasText: "Couldn't mark the new repositories seen" });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("database or disk is full");
    await expect(table.getByText(`+${SYNTHETIC - 10_000} new`, { exact: true })).toBeVisible();
    await expect(table.getByRole("button", { name: `${folder}, ${SYNTHETIC + 1} repositories` })).toBeVisible();
    await dashboard.waitForTimeout(500);
    expect(requests.map((r) => r.size)).toEqual([10_000, 10_000]);
    // In order: the first request is the first 10,000 shown, the second the next 10,000.
    const order = synthetic.map((a) => a.path);
    expect(requests[0]!.paths).toEqual(order.slice(0, 10_000));
    expect(requests[1]!.paths).toEqual(order.slice(10_000, 20_000));
    await shoot(dashboard, "12-mark-seen-batch-refused");

    // Retried, only what is still new is sent, in batches again, and every tag clears.
    await table.getByRole("button", { name: "Mark seen" }).click();
    await expect(table.getByText(/^\+\d+ new$/)).toHaveCount(0);
    await expect(alert).toHaveCount(0);
    expect(requests.slice(2).map((r) => r.size)).toEqual([10_000, 1]);
    expect(requests.slice(2).flatMap((r) => r.paths)).toEqual(order.slice(10_000));
    expect(marked.size).toBe(SYNTHETIC);
  });
});

test.describe("a clone made while its trusted folder is out of the index", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("is tagged new once the folder is indexed again", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder });
    await rescan(daemon);
    // The trusted folder leaves the index and a walk runs; only then is a repository cloned in.
    await unindexDirectory(daemon, folder);
    await rescan(daemon);
    const cloned = seedRepo(folder, "cloned-while-unindexed");
    await rescan(daemon);
    // Back in the index: the folder was walked before, and this repository was not there then.
    await indexDirectory(daemon, folder);
    await rescan(daemon);
    expect(await unseenArrival(daemon, folder, cloned)).toEqual(expect.any(Number));

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { table } = panes(dashboard);
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await expect(folderRow).toBeVisible();
    await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
    await folderRow.click();
    await expect(table.locator(".trust-repo.is-nested", { hasText: "cloned-while-unindexed" }).getByText("new", { exact: true })).toBeVisible();
    // `api` was there when the folder was first walked: not an arrival.
    await expect(table.locator(".trust-repo.is-nested", { hasText: "api" }).getByText("new", { exact: true })).toHaveCount(0);
  });
});

test.describe("the trusted folder rows", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test.beforeEach(async ({ daemon }) => {
    await setFlag(daemon, true);
  });

  test("the filter opens a folder for a nested match, keeps a folder-path match whole, and hides a folder that does not match", async ({ dashboard, daemon }) => {
    const { folder, repos: [api, web] } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    // A repository of its own, outside the folder, whose name matches the folder's name: it
    // makes the name-first filter match "code" by name, so the folder row stays only because
    // its own path matches.
    const { repos: [codegen] } = repositoryFolder(["codegen"]);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    await addPane.getByRole("textbox", { name: "Repository or folder path" }).fill(codegen!);
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expectAllowlists(daemon.baseURL, [folder, codegen!], []);
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await expect(folderRow).toHaveAttribute("aria-expanded", "false");
    const filter = dashboard.getByRole("searchbox", { name: "Filter trusted repositories" });

    // A nested repository matches: its collapsed folder opens, showing only the match.
    await filter.fill("api");
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");
    await expect(folderCell(table, "Foreman sends live", api!, folder)).toBeVisible();
    await expect(folderCell(table, "Foreman sends live", web!, folder)).toHaveCount(0);
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${codegen}` })).toHaveCount(0);
    await shoot(dashboard, "13-filter-nested-match");
    // The filter opened it, and a click still closes it - and opens it again.
    await folderRow.click();
    await expect(folderRow).toHaveAttribute("aria-expanded", "false");
    await folderRow.click();
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");

    // The folder's own path matches (and no nested repository does): the row stays, closed, and
    // opening it shows every repository it covers.
    await filter.fill("code");
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${codegen}` })).toBeVisible();
    await expect(folderRow).toHaveAttribute("aria-expanded", "false");
    await folderRow.click();
    await expect(folderCell(table, "Foreman sends live", api!, folder)).toBeVisible();
    await expect(folderCell(table, "Foreman sends live", web!, folder)).toBeVisible();
    await shoot(dashboard, "14-filter-folder-match");

    // Nothing matches: the folder row goes, and the matrix says why it is empty.
    await filter.fill("no-such-repository");
    await expect(folderRow).toHaveCount(0);
    await expect(dashboard.getByText("No trusted repositories match that filter.")).toBeVisible();

    await filter.fill("");
    await expect(folderRow).toBeVisible();
  });

  test("removing a nested repository's own grants keeps the folder's", async ({ dashboard, daemon }) => {
    const { folder, repos: [api, web] } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);

    // `api` is added on its own first, so it holds its own Foreman, Workflows and GitHub
    // Inspector entries, then the folder is trusted over it and it is given YOLO merges too.
    await addPane.getByRole("textbox", { name: "Repository or folder path" }).fill(api!);
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expectAllowlists(daemon.baseURL, [api!], []);
    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    await expectAllowlists(daemon.baseURL, [api!, folder], []);
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await folderRow.click();
    await table.getByRole("button", { name: `Grant: YOLO merges for ${api}` }).click();
    await expectAllowlists(daemon.baseURL, [api!, folder], [api!]);
    // Its own entries draw as solid toggles; `web`, which holds nothing of its own, has no
    // remove button at all.
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${api}` })).toBeVisible();
    await expect(table.getByRole("button", { name: `Remove every grant for ${web}` })).toHaveCount(0);
    await shoot(dashboard, "15-nested-own-grants");

    await table.getByRole("button", { name: `Remove every grant for ${api}` }).click();

    // Every entry of its own is gone from all four lists; the folder's entry stays.
    await expectAllowlists(daemon.baseURL, [folder], []);
    // It is still nested under the folder, trusted through it: dashed cells where it held its
    // own, and a YOLO merges cell it can grant again.
    await expect(folderRow).toHaveAttribute("aria-expanded", "true");
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews"]) {
      await expect(folderCell(table, grant, api!, folder)).toBeVisible();
      await expect(table.getByRole("button", { name: `Revoke: ${grant} for ${api}` })).toHaveCount(0);
    }
    await expect(table.getByRole("button", { name: `Grant: YOLO merges for ${api}` })).toBeVisible();
    await expect(table.getByRole("button", { name: `Remove every grant for ${api}` })).toHaveCount(0);
    await expect(folderRow).toBeVisible();
    await shoot(dashboard, "16-nested-own-grants-removed");
  });

  test("a group switch cannot be flipped while a typed folder is still being trusted, and both end up trusted", async ({ dashboard, daemon }) => {
    const { folder: typedFolder } = repositoryFolder(["side"]);
    const { folder: groupFolder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, groupFolder);

    // Hold the first folder write at the daemon's door; record every one that is sent.
    const posts: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await dashboard.route("**/api/trust/folders", async (route) => {
      if (route.request().method() === "POST") {
        posts.push((route.request().postDataJSON() as { path: string }).path);
        if (posts.length === 1) await held;
      }
      await route.continue();
    });

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    await addPane.getByRole("textbox", { name: "Repository or folder path" }).fill(typedFolder);
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expect.poll(() => posts.length).toBe(1);

    // While the typed folder's write is still out, the group switch waits: no second folder
    // write can race it, and none is sent.
    const groupSwitch = addPane.getByRole("switch", { name: `Trust every repository in ${groupFolder}` });
    await expect(groupSwitch).toBeDisabled();
    await dashboard.waitForTimeout(300);
    expect(posts).toEqual([typedFolder]);

    // Once it answers, the switch is live again and trusts the second folder.
    release();
    await expect(table.getByRole("button", { name: `${typedFolder}, 1 repository` })).toBeVisible();
    await expect(groupSwitch).toBeEnabled();
    await groupSwitch.click();
    await expect.poll(() => posts).toEqual([typedFolder, groupFolder]);
    // The pane ends on what the daemon holds: both folders, each with its repositories.
    await expect(table.getByRole("button", { name: `${typedFolder}, 1 repository` })).toBeVisible();
    await expect(table.getByRole("button", { name: `${groupFolder}, 2 repositories` })).toBeVisible();
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${groupFolder}` })).toHaveAttribute("aria-checked", "true");
    await expectAllowlists(daemon.baseURL, [typedFolder, groupFolder], []);
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("a folder trusted for Foreman only reads off, keeps its repositories pickable, and switching it on completes it", async ({ dashboard, daemon }) => {
    const { folder: tools, repos: [cli] } = repositoryFolder(["cli"]);
    await indexDirectory(daemon, tools);
    // An entry in one list only, as one saved through Foreman's own allowlist would be.
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const toggle = addPane.getByRole("switch", { name: `Trust every repository in ${tools}` });

    // It does not give every repository the three grants, so the switch is off and `cli` can
    // still be picked for the ones it lacks; the row says which the folder gives.
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(list.getByRole("checkbox", { name: `Select ${cli}` })).toBeVisible();
    await expect(table.getByRole("img", { name: `Foreman sends live for every repository in ${tools}: granted` })).toBeVisible();
    await expect(table.getByRole("img", { name: `Workflows act for every repository in ${tools}: not granted` })).toBeVisible();
    await shoot(dashboard, "19-partial-folder");

    // Switching on completes the entry rather than asking to remove it.
    await toggle.click();
    await expect(dashboard.getByRole("group", { name: new RegExp("^Stop trusting") })).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expectAllowlists(daemon.baseURL, [tools], []);
    await expect(list.getByRole("checkbox", { name: `Select ${cli}` })).toHaveCount(0);
  });

  test("adding a repository a Foreman-only folder covers gives it the grants it lacks and leaves the folder's", async ({ dashboard, daemon }) => {
    const { folder: tools, repos: [cli] } = repositoryFolder(["cli"]);
    await indexDirectory(daemon, tools);
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);

    await expect(table.getByRole("img", { name: `Foreman sends live for every repository in ${tools}: granted` })).toBeVisible();
    // The folder gives it Foreman only, so it is pickable; pick it and add it.
    await list.getByRole("checkbox", { name: `Select ${cli}` }).check();
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();

    // It gains the default grants of its own; the folder's Foreman entry stays, and no YOLO.
    await expect.poll(async () => (await allowlist(daemon.baseURL, "foreman")).sort()).toEqual([cli!, tools].sort());
    await expect.poll(async () => allowlist(daemon.baseURL, "workflows")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "shipping")).toEqual([]);
    await expect(addPane.getByText(/is already/)).toHaveCount(0);

    // It is no longer pickable; its group lists it as in the matrix, and its row, nested under
    // the folder, holds the three as its own.
    await expect(list.getByRole("checkbox", { name: `Select ${cli}` })).toHaveCount(0);
    await expect(list.getByRole("list", { name: `Repositories in ${tools}` }).getByText("in the matrix")).toBeVisible();
    await table.getByRole("button", { name: `${tools}, 1 repository` }).click();
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews"]) {
      await expect(table.getByRole("button", { name: `Revoke: ${grant} for ${cli}` })).toBeVisible();
    }
    await expect(table.getByRole("button", { name: `Grant: YOLO merges for ${cli}` })).toBeVisible();
    // The folder row still shows what it grants on its own: Foreman only.
    await expect(table.getByRole("img", { name: `Foreman sends live for every repository in ${tools}: granted` })).toBeVisible();
    await expect(table.getByRole("img", { name: `Workflows act for every repository in ${tools}: not granted` })).toBeVisible();
    await shoot(dashboard, "24-partial-folder-add");
  });

  test("an add made while the page's Foreman list is stale keeps the folder's entry the daemon holds", async ({ dashboard, daemon }) => {
    const { folder: tools, repos: [cli] } = repositoryFolder(["cli"]);
    await indexDirectory(daemon, tools);

    // Hold the page's view of Foreman's list at what it was before the folder's entry existed:
    // every read the page makes answers [] until the add is clicked. The folder view is read
    // as usual, so the pane knows the folder grants Foreman.
    let stale = true;
    let staleReads = 0;
    await dashboard.route("**/api/foreman/config", async (route) => {
      if (route.request().method() !== "GET" || !stale) {
        await route.continue();
        return;
      }
      staleReads += 1;
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, repoAllowlist: [] } });
    });
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    await expect(table.getByRole("img", { name: `Foreman sends live for every repository in ${tools}: granted` })).toBeVisible();
    await expect.poll(() => staleReads).toBeGreaterThan(0);

    await list.getByRole("checkbox", { name: `Select ${cli}` }).check();
    // Stale through the add's own request, so a regression that rebuilt Foreman's list from a
    // fresh read at add time could not slip through; released only for the final UI checks.
    const sent = dashboard.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/trust/grants");
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    await sent;
    stale = false;

    // The add extended Foreman's list as the daemon holds it, so the folder's entry survives
    // beside the repository's own, and the folder row still grants Foreman.
    await expect.poll(async () => (await allowlist(daemon.baseURL, "foreman")).sort()).toEqual([cli!, tools].sort());
    await expect.poll(async () => allowlist(daemon.baseURL, "workflows")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([cli]);
    await expect(table.getByRole("img", { name: `Foreman sends live for every repository in ${tools}: granted` })).toBeVisible();
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  /** Refuse the next grant change with the daemon's own 409 shape; let every other request through. */
  async function refuseNextGrantChange(page: Page, error: string): Promise<void> {
    let refused = false;
    await page.route("**/api/trust/grants", async (route) => {
      if (refused) {
        await route.continue();
        return;
      }
      refused = true;
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error }) });
    });
  }

  test("a refused grant change during an add writes nothing, says why, and the grant can be retried", async ({ dashboard, daemon }) => {
    const refusal = "The Foreman allowlist would hold 501 entries, and it holds at most 500. Nothing was changed.";
    await refuseNextGrantChange(dashboard, refusal);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);

    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    // The three grants are one change: none landed, the daemon's sentence and the add's own
    // report say so, and the repository is kept as an ungranted row to grant from.
    await expect(addPane.getByText(refusal)).toBeVisible();
    await expect(addPane.getByText(/Couldn't grant Foreman, Workflows, GitHub Inspector for the new repository/)).toBeVisible();
    await expectAllowlists(daemon.baseURL, [], []);
    const grantForeman = table.getByRole("button", { name: `Grant: Foreman sends live for ${daemon.repo}` });
    await expect(grantForeman).toBeVisible();
    await shoot(dashboard, "25-grant-change-refused-add");

    // Retried from its row, the grant lands.
    await grantForeman.click();
    await expect.poll(async () => allowlist(daemon.baseURL, "foreman")).toEqual([daemon.repo]);
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toBeVisible();
  });

  test("a refused grant change when removing a row removes nothing, says why, and finishes on retry", async ({ dashboard, daemon }) => {
    // Its own Foreman, Workflows and GitHub Inspector entries, and its own YOLO merges too.
    for (const owner of ["foreman", "workflows", "inspector", "shipping"]) {
      await daemonApi(daemon, `/api/${owner}/config`, { repoAllowlist: [daemon.repo] }, owner === "workflows" ? "PATCH" : "PUT");
    }
    await expectAllowlists(daemon.baseURL, [daemon.repo], [daemon.repo]);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    // The fixture opened the dashboard before the lists were seeded; reload so the row is drawn
    // from them, with all three of its own cells.
    await dashboard.reload();
    const { table } = panes(dashboard);
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews", "YOLO merges"]) {
      await expect(table.getByRole("button", { name: `Revoke: ${grant} for ${daemon.repo}` })).toBeVisible();
    }
    const refusal = "\"/\" is the filesystem root. Name the folder that holds your repositories.";
    await refuseNextGrantChange(dashboard, refusal);
    const remove = table.getByRole("button", { name: `Remove every grant for ${daemon.repo}` });

    // The three removals are one change: refused, none lands - nor does the YOLO merges one
    // that would follow it - and the pane shows why.
    await remove.click();
    await expect(dashboard.getByText(refusal)).toBeVisible();
    await dashboard.waitForTimeout(300);
    await expectAllowlists(daemon.baseURL, [daemon.repo], [daemon.repo]);
    await expect(table.getByRole("button", { name: `Revoke: YOLO merges for ${daemon.repo}` })).toBeVisible();
    await shoot(dashboard, "26-remove-refused");

    // Retried, every one of its own grants goes, the row with them, and the message clears.
    await remove.click();
    await expectAllowlists(daemon.baseURL, [], []);
    await expect(remove).toHaveCount(0);
    await expect(dashboard.getByText(refusal)).toHaveCount(0);
  });

  test("a repository stored with and without a trailing slash is one row, and removing it leaves no spelling behind", async ({ dashboard, daemon }) => {
    // Any trusted folder turns on the matrix's folder handling; this one covers nothing here.
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");
    // demo-repo's own grants, its YOLO merges stored with a trailing slash.
    for (const owner of ["foreman", "workflows", "inspector"]) {
      await daemonApi(daemon, `/api/${owner}/config`, { repoAllowlist: [folder, daemon.repo] }, owner === "workflows" ? "PATCH" : "PUT");
    }
    await daemonApi(daemon, "/api/shipping/config", { autoMerge: true, repoAllowlist: [`${daemon.repo}/`] }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    // The fixture opened the dashboard before the lists were seeded; reload so the row is drawn
    // from them.
    await dashboard.reload();
    const { table } = panes(dashboard);

    // One row, holding every grant either spelling holds - and no false blind spot, since its own
    // GitHub Inspector grant reviews it.
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews", "YOLO merges"]) {
      await expect(table.getByRole("button", { name: new RegExp(`^Revoke: ${grant} for ${daemon.repo}/?$`) })).toHaveCount(1);
    }
    await expect(table.getByRole("button", { name: new RegExp(`^Remove every grant for ${daemon.repo}/?$`) })).toHaveCount(1);
    await expect(dashboard.locator(".trust-trap-note")).toHaveCount(0);

    await table.getByRole("button", { name: new RegExp(`^Remove every grant for ${daemon.repo}/?$`) }).click();
    await expectAllowlists(daemon.baseURL, [folder], []);
    await expect(table.getByRole("button", { name: new RegExp(`^Remove every grant for ${daemon.repo}/?$`) })).toHaveCount(0);
  });

  test("a refused Grant the review changes nothing, says why, and grants it on retry", async ({ dashboard, daemon }) => {
    // The blind spot: YOLO is armed and may merge in the repository, which GitHub Inspector
    // may not review.
    await daemonApi(daemon, "/api/shipping/config", { autoMerge: true, repoAllowlist: [daemon.repo] }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const blindSpot = dashboard.getByText(/YOLO may merge in .*, but GitHub Inspector\s+may not review there/);
    await expect(blindSpot).toBeVisible();
    const refusal = "The GitHub Inspector allowlist would hold 501 entries, and it holds at most 500. Nothing was changed.";
    await refuseNextGrantChange(dashboard, refusal);
    const grantReview = dashboard.getByRole("button", { name: "Grant the review" });

    await grantReview.click();
    await expect(dashboard.getByText(refusal)).toBeVisible();
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([]);
    await expect(blindSpot).toBeVisible();
    await shoot(dashboard, "27-grant-review-refused");

    await grantReview.click();
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([daemon.repo]);
    await expect(blindSpot).toHaveCount(0);
    await expect(dashboard.getByText(refusal)).toHaveCount(0);
    await expect.poll(async () => allowlist(daemon.baseURL, "shipping")).toEqual([daemon.repo]);
  });

  test("a late folder-write answer never leaves another client's folder editable as a repository", async ({ dashboard, daemon }) => {
    const { folder: mine } = repositoryFolder(["api"]);
    const { folder: theirs } = repositoryFolder(["web"]);
    await indexDirectory(daemon, mine);
    await indexDirectory(daemon, theirs);

    // This page's folder write commits at the daemon, but its answer is held back.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let committed = false;
    await dashboard.route("**/api/trust/folders", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      committed = true;
      await held;
      await route.fulfill({ response });
    });

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    await addPane.getByRole("switch", { name: `Trust every repository in ${mine}` }).click();
    await expect.poll(() => committed).toBe(true);
    // While this folder write is out, adding a repository waits too: a grant written now would be
    // planned against folders the write is about to change.
    await panes(dashboard).list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await expect(addPane.getByRole("button", { name: "Add 1 repository" })).toBeDisabled();

    // Meanwhile another client trusts a second folder; the page's lists and folder view catch up.
    await daemonApi(daemon, "/api/trust/folders", { path: theirs }, "POST");
    await expect(table.getByRole("button", { name: `${theirs}, 1 repository` })).toBeVisible({ timeout: 15_000 });

    // The late answer, which knows only this page's folder, arrives last. It must not be taken
    // as current: the second folder stays a folder row, never a repository row with live cells.
    // Wait until the answer has been delivered and a folder read sent after it has finished -
    // the read that certifies the view - so nothing still in flight can change what is asserted.
    let delivered = false;
    let readsAfter = 0;
    dashboard.on("requestfinished", (req) => {
      if (new URL(req.url()).pathname !== "/api/trust/folders") return;
      if (req.method() === "POST") delivered = true;
      else if (req.method() === "GET" && delivered) readsAfter += 1;
    });
    release();
    await expect.poll(() => delivered).toBe(true);
    await expect.poll(() => readsAfter).toBeGreaterThan(0);
    await expect(table.getByRole("button", { name: `${mine}, 1 repository` })).toBeVisible();
    await expect(table.getByRole("button", { name: `${theirs}, 1 repository` })).toBeVisible();
    await expect(dashboard.getByText(/Grant controls are paused/)).toHaveCount(0);
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${theirs}` })).toHaveCount(0);
    await expect(table.getByRole("button", { name: `Remove every grant for ${theirs}` })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [mine, theirs], []);
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("the folder switches wait while an add is out, so a folder cannot overtake the add's plan", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    // Hold the add's path resolution: the add has picked, and not yet planned against the folders.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await dashboard.route("**/api/repos/resolve", async (route) => {
      await held;
      await route.continue();
    });
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const toggle = addPane.getByRole("switch", { name: `Trust every repository in ${folder}` });
    await expect(toggle).toBeEnabled();
    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    await expect(addPane.getByRole("button", { name: "Adding…" })).toBeVisible();
    await expect(toggle).toBeDisabled();

    release();
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toBeVisible();
    await expect(toggle).toBeEnabled();
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("an add whose folders change while its paths resolve writes nothing and keeps the picks", async ({ dashboard, daemon }) => {
    // Hold the add's path resolution.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let resolving = 0;
    await dashboard.route("**/api/repos/resolve", async (route) => {
      resolving += 1;
      await held;
      await route.continue();
    });
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list } = panes(dashboard);
    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    await expect.poll(() => resolving).toBe(1);

    // Another client trusts a folder while the paths resolve, and the folder view cannot be read
    // again: the pane cannot tell whether that folder covers the pick.
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await dashboard.route("**/api/trust/folders", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "workspace scan unavailable: timed out" }) });
        return;
      }
      await route.continue();
    });
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");
    await expect(dashboard.getByText(/Grant controls are paused/)).toBeVisible({ timeout: 15_000 });

    // The add resumes, sees the folders changed, and writes nothing; the pick stays for a retry.
    release();
    await expect(addPane.getByText("Trusted folders changed while adding, so nothing was added. Add again once they have been read.")).toBeVisible();
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeChecked();
    await expectAllowlists(daemon.baseURL, [folder], []);
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("a first grant on a row retires every staged spelling of its path", async ({ dashboard, daemon }) => {
    // Any trusted folder turns on the matrix's folder handling; this one covers nothing here.
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");
    // demo-repo: its own YOLO merges as `repo`, and an ungranted staged row as `repo/`.
    await daemonApi(daemon, "/api/shipping/config", { repoAllowlist: [daemon.repo] }, "PUT");
    await daemonApi(daemon, "/api/ui/config", { trustStaged: [`${daemon.repo}/`] }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    await dashboard.reload();
    await waitForSeededFlags(dashboard);
    const { table } = panes(dashboard);
    // Rows are merged by spelling only once the folder view is known: before it answers, `repo` and
    // `repo/` are drawn as two rows with their grant controls held. Count once it has.
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toBeVisible();
    const grantForeman = table.getByRole("button", { name: new RegExp(`^Grant: Foreman sends live for ${daemon.repo}/?$`) });
    await expect(grantForeman).toHaveCount(1);
    await expect(grantForeman).toBeEnabled();

    await grantForeman.click();
    await expect.poll(async () => (await allowlist(daemon.baseURL, "foreman")).map((p) => p.replace(/\/$/, ""))).toEqual([folder, daemon.repo]);
    // The staged spelling is retired with the first grant, not left to hold the row open.
    await expect.poll(async () => (await daemonApi<{ config: { trustStaged: string[] } }>(daemon, "/api/ui/config")).config.trustStaged).toEqual([]);
  });

  test("a folder another client trusts while this page's add is in flight survives the add", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api"]);
    await indexDirectory(daemon, folder);
    // Hold this page's grant change at the daemon's door, after the page has read the lists and
    // sent the add.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let sent = 0;
    await dashboard.route("**/api/trust/grants", async (route) => {
      sent += 1;
      await held;
      await route.continue();
    });

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    await expect.poll(() => sent).toBe(1);

    // Another client trusts the folder meanwhile. A whole-list write built from what this page
    // read would now drop it; the add's change is applied to the lists as the daemon holds them.
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");
    await expectAllowlists(daemon.baseURL, [folder], []);
    release();

    for (const owner of ["foreman", "workflows", "inspector"]) {
      await expect.poll(async () => (await allowlist(daemon.baseURL, owner)).sort()).toEqual([daemon.repo, folder].sort());
    }
    await expect(table.getByRole("button", { name: `${folder}, 1 repository` })).toBeVisible();
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toBeVisible();
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("a grant a Foreman-only folder gains elsewhere, while its view cannot refresh, pauses controls until the view catches up", async ({ dashboard, daemon }) => {
    const { folder: tools } = repositoryFolder(["cli"]);
    await indexDirectory(daemon, tools);
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    await dashboard.reload();
    const { addPane, table } = panes(dashboard);
    await expect(table.getByRole("img", { name: `Workflows act for every repository in ${tools}: not granted` })).toBeVisible();
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${tools}` })).toBeEnabled();

    // Folder-view reads fail; then another client adds the same folder path to Workflows' list.
    // No new path appears anywhere - only one list changes - and that alone must stale the view.
    const failing = "**/api/trust/folders";
    await dashboard.route(failing, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "workspace scan unavailable: timed out" }) });
        return;
      }
      await route.continue();
    });
    await daemonApi(daemon, "/api/workflows/config", { repoAllowlist: [tools] }, "PATCH");
    await expect(dashboard.getByText(/Grant controls are paused/)).toBeVisible({ timeout: 15_000 });
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${tools}` })).toBeDisabled();
    // Removing the folder is paused too: its impact would be drawn from the stale view.
    await expect(table.getByRole("button", { name: `Stop trusting ${tools}` })).toBeDisabled();

    // Once a read answers, the folder row shows the Workflows grant it now gives.
    await dashboard.unroute(failing);
    await expect(table.getByRole("img", { name: `Workflows act for every repository in ${tools}: granted` })).toBeVisible({ timeout: 15_000 });
    await expect(dashboard.getByText(/Grant controls are paused/)).toHaveCount(0);
  });


  test("a folder trusted elsewhere while the folder view cannot refresh pauses every grant control until it can", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    // The pane has read the folders once: none are trusted yet, and its controls are live.
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${folder}` })).toBeEnabled();

    // Every later read of the folder view fails; then the folder is trusted by another client.
    const failing = "**/api/trust/folders";
    await dashboard.route(failing, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "workspace scan unavailable: timed out" }) });
        return;
      }
      await route.continue();
    });
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");

    // The allowlists now hold an entry the retained view never saw. It is drawn as a row, but
    // nothing that writes a grant through it can be used, and the pane says why.
    const folderAsRepo = table.getByRole("button", { name: `Revoke: Foreman sends live for ${folder}` });
    await expect(folderAsRepo).toBeVisible({ timeout: 15_000 });
    await expect(folderAsRepo).toBeDisabled();
    await expect(table.getByRole("button", { name: `Remove every grant for ${folder}` })).toBeDisabled();
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${folder}` })).toBeDisabled();
    await expect(dashboard.getByText(/so a folder entry cannot be told from a repository\. Grant controls are paused/)).toBeVisible();
    await shoot(dashboard, "28-stale-folder-view");

    // Once a read answers again, the entry is the folder row it is.
    await dashboard.unroute(failing);
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible({ timeout: 15_000 });
    await expect(folderAsRepo).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [folder], []);
  });

  test("a repository with grants of its own under a Foreman-only folder gets its missing grant from its row, keeping its own", async ({ dashboard, daemon }) => {
    const { folder: tools, repos: [cli] } = repositoryFolder(["cli"]);
    await indexDirectory(daemon, tools);
    // The folder is in Foreman's list only; `cli` holds its own GitHub Inspector and YOLO entries.
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");
    await daemonApi(daemon, "/api/inspector/config", { repoAllowlist: [cli] }, "PUT");
    await daemonApi(daemon, "/api/shipping/config", { repoAllowlist: [cli] }, "PUT");

    await openTrustAfterSeeding(dashboard, daemon.baseURL);
    const { addPane, list, table } = panes(dashboard);
    await expect(table.getByRole("button", { name: `${tools}, 1 repository` })).toBeVisible();

    // It has a row, so Add repositories does not offer it again, and typing it says so. Its
    // group still lists and counts it, as in the matrix.
    await expect(list.getByRole("checkbox", { name: `Select ${cli}` })).toHaveCount(0);
    const group = list.getByRole("list", { name: `Repositories in ${tools}` });
    await expect(group.getByText("in the matrix")).toBeVisible();
    await expect(group.getByText("trusted by folder")).toHaveCount(0);
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    await path.fill(cli!);
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expect(addPane.getByText(`${cli} is already in the matrix.`)).toBeVisible();

    // Its row, under the folder, is where the missing grant is.
    await table.getByRole("button", { name: `${tools}, 1 repository` }).click();
    await expect(folderCell(table, "Foreman sends live", cli!, tools)).toBeVisible();
    await expect(table.getByRole("button", { name: `Revoke: GitHub Inspector posts reviews for ${cli}` })).toBeVisible();
    await expect(table.getByRole("button", { name: `Revoke: YOLO merges for ${cli}` })).toBeVisible();
    await table.getByRole("button", { name: `Grant: Workflows act for ${cli}` }).click();

    // Workflows gains it; its own Inspector and YOLO entries and the folder's Foreman stay.
    await expect.poll(async () => allowlist(daemon.baseURL, "workflows")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "shipping")).toEqual([cli]);
    await expect.poll(async () => allowlist(daemon.baseURL, "foreman")).toEqual([tools]);
    await expect(table.getByRole("button", { name: `Revoke: Workflows act for ${cli}` })).toBeVisible();
    await expect(folderCell(table, "Foreman sends live", cli!, tools)).toBeVisible();
    await shoot(dashboard, "23-partial-own-grant");
  });

  test("removing an outer folder names what a repository listed under a narrower inner folder loses", async ({ dashboard, daemon }) => {
    // `code` holds `tools`, which holds `cli`. `tools` is trusted for Foreman only.
    const { folder: code, repos: [cli] } = repositoryFolder(["tools/cli"]);
    const tools = join(code, "tools");
    await daemonApi(daemon, "/api/foreman/config", { repoAllowlist: [tools] }, "PUT");

    await openTrustAfterSeeding(dashboard, daemon.baseURL);
    const { addPane, table } = panes(dashboard);
    await expect(table.getByRole("button", { name: `${tools}, 0 repositories` })).toBeVisible();
    await addPane.getByRole("textbox", { name: "Repository or folder path" }).fill(code);
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expect.poll(async () => (await allowlist(daemon.baseURL, "foreman")).sort()).toEqual([code, tools].sort());
    await expect.poll(async () => allowlist(daemon.baseURL, "workflows")).toEqual([code]);
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([code]);

    // Collapsed, the outer row counts `cli`, which it covers, though the matrix lists it under
    // the deeper folder; opened, it says where `cli` is.
    const outerRow = table.getByRole("button", { name: `${code}, 1 repository` });
    await outerRow.click();
    await expect(table.getByText("1 repository inside it is listed under a trusted folder within it.")).toBeVisible();
    await table.getByRole("button", { name: `${tools}, 1 repository` }).click();
    await expect(folderCell(table, "Workflows act", cli!, code)).toBeVisible();

    // Removing the outer folder takes `cli`'s Workflows and GitHub Inspector, and the
    // confirmation says so, though the matrix lists `cli` under the inner folder.
    await table.getByRole("button", { name: `Stop trusting ${code}`, exact: true }).click();
    const confirm = dashboard.getByRole("group", { name: `Stop trusting ${code}?` });
    await expect(confirm).toContainText(/Loses some grants: .*cli \(Workflows, GitHub Inspector\)/);
    await shoot(dashboard, "20-overlap-revoke");
    await confirm.getByRole("button", { name: `Stop trusting ${code}` }).click();

    await expect.poll(async () => allowlist(daemon.baseURL, "foreman")).toEqual([tools]);
    await expect.poll(async () => allowlist(daemon.baseURL, "workflows")).toEqual([]);
    await expect.poll(async () => allowlist(daemon.baseURL, "inspector")).toEqual([]);
    await expect(table.getByRole("img", { name: `Workflows act for ${cli}: granted by ${code}` })).toHaveCount(0);
    await expect(table.getByRole("button", { name: `Grant: Workflows act for ${cli}` })).toBeVisible();
  });

  test("while the folders cannot be read, a folder entry is never offered as a repository to edit", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await daemonApi(daemon, "/api/trust/folders", { path: folder }, "POST");
    await expectAllowlists(daemon.baseURL, [folder], []);

    // Every read of the folder view fails; the allowlists themselves still answer.
    const failing = "**/api/trust/folders";
    await dashboard.route(failing, (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "workspace scan unavailable: timed out" }),
    }));
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);

    // The folder entry cannot be told from a repository, so it is drawn as one - but nothing
    // that would write a grant through it can be used, and the pane says why.
    await expect(dashboard.getByText(/so a folder entry cannot be told from a repository\. Grant controls are paused/)).toBeVisible();
    for (const grant of ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews"]) {
      await expect(table.getByRole("button", { name: `Revoke: ${grant} for ${folder}` })).toBeDisabled();
    }
    await expect(table.getByRole("button", { name: `Grant: YOLO merges for ${folder}` })).toBeDisabled();
    await expect(table.getByRole("button", { name: `Remove every grant for ${folder}` })).toBeDisabled();
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${folder}` })).toBeDisabled();
    await expect(addPane.getByText(/Waiting for Trusted folders to answer before adding/)).toBeVisible();
    await shoot(dashboard, "21-folders-unknown");

    // Once the folders can be read, the pane retries by itself - no reload, no config change -
    // and the entry is the folder row it is, with the controls back.
    await dashboard.unroute(failing);
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible({ timeout: 15_000 });
    await expect(addPane.getByRole("switch", { name: `Trust every repository in ${folder}` })).toBeEnabled();
    await expect(dashboard.getByText(/Grant controls are paused/)).toHaveCount(0);
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${folder}` })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [folder], []);
  });

  test("a folder whose coverage is unknown after a scan error never confirms removal as covering nothing", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);

    // The trust commits but its answer's scan could not run, and every read after it is held,
    // so the pane cannot learn the folder's coverage yet.
    let answered = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await dashboard.route("**/api/trust/folders", async (route) => {
      const method = route.request().method();
      if (method === "POST") {
        const response = await route.fetch();
        const body = await response.json() as { folders: { coveredRepos: unknown[] }[]; repositoryScanError: string | null };
        body.folders = body.folders.map((f) => ({ ...f, coveredRepos: [] }));
        body.repositoryScanError = "workspace scan unavailable: timed out";
        answered = true;
        await route.fulfill({ response, json: body });
        return;
      }
      if (method === "GET" && answered) await held;
      await route.continue();
    });

    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    await expectAllowlists(daemon.baseURL, [folder], []);
    const unknownRow = table.getByRole("button", { name: `${folder}, repositories unknown` });
    await expect(unknownRow).toBeVisible();

    // No read against the lists as they now stand has answered, so removing the folder is paused
    // rather than confirmed from a view that knows neither who is inside nor what it grants.
    // (What the confirmation says when coverage alone is unknown is pinned by its render test.)
    const stopTrusting = table.getByRole("button", { name: `Stop trusting ${folder}` });
    await expect(stopTrusting).toBeDisabled();
    await expect(dashboard.getByText("No indexed repository is inside it")).toHaveCount(0);
    await shoot(dashboard, "22-coverage-unknown-paused");

    // When a read answers, the count fills in and the confirmation names who loses trust.
    release();
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await stopTrusting.click();
    const confirm = dashboard.getByRole("group", { name: `Stop trusting ${folder}?` });
    await expect(confirm).toContainText(/These lose all trust: .*api.*web/);
    await expect(confirm.getByRole("button", { name: "Keep each as its own grant instead" })).toBeVisible();
    await dashboard.unrouteAll({ behavior: "wait" });
  });

  test("a trust whose repository scan could not answer is read again, and the folder's coverage fills in", async ({ dashboard, daemon }) => {
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);

    // The write reaches the daemon and commits, but its answer says the scan behind it could
    // not run, so it lists no covered repositories: unknown, not none.
    let answered = false;
    let readsAfter = 0;
    await dashboard.route("**/api/trust/folders", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = await response.json() as { folders: { coveredRepos: unknown[] }[]; repositoryScanError: string | null };
      body.folders = body.folders.map((f) => ({ ...f, coveredRepos: [] }));
      body.repositoryScanError = "workspace scan unavailable: timed out";
      answered = true;
      await route.fulfill({ response, json: body });
    });
    dashboard.on("request", (req) => {
      if (answered && req.method() === "GET" && new URL(req.url()).pathname === "/api/trust/folders") readsAfter += 1;
    });

    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    await expectAllowlists(daemon.baseURL, [folder], []);
    // Read again, the folder covers both repositories rather than the none the write answered.
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    expect(readsAfter).toBeGreaterThan(0);
    await expect(table.getByRole("button", { name: `${folder}, 0 repositories` })).toHaveCount(0);
  });
});


test.describe("a typed folder outside the index", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("is trusted and indexed in one step, and a broad folder is refused with the daemon's sentence", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder, repos: [sideProject] } = repositoryFolder(["side-project"]);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    const add = addPane.getByRole("button", { name: /^Add/ });

    // The home directory is far too broad: the daemon refuses it and nothing is written.
    await path.fill("~/");
    await expect(add).toHaveText("Add path");
    await add.click();
    await expect(addPane.getByText(/is at or above your home directory/)).toBeVisible();
    await expect(path).toHaveValue("~/");
    await expectAllowlists(daemon.baseURL, [], []);
    await shoot(dashboard, "08-typed-refused");

    await path.fill(folder);
    await add.click();
    await expect(path).toHaveValue("");
    const folderRow = table.getByRole("button", { name: `${folder}, 1 repository` });
    await expect(folderRow).toHaveAttribute("aria-expanded", "false");
    await expectAllowlists(daemon.baseURL, [folder], []);
    await folderRow.click();
    await expect(folderCell(table, "Foreman sends live", sideProject!, folder)).toBeVisible();
    await shoot(dashboard, "09-typed-folder");

    // It joined the indexed directories, so its repositories are offered everywhere else too.
    await openRepositorySetup(dashboard, daemon.baseURL);
    await expect(dashboard.locator(".ri-row").filter({ has: dashboard.getByText(folder, { exact: true }) }))
      .toContainText("1 repository");
  });

  test("inside another repository's work tree is trusted as the folder, not added as that repository", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    // ~/code under a dotfiles repository: the typed folder sits inside the dotfiles work tree.
    const dotfiles = seedRepo(realpathSync(tempDir("mc-e2e-dotfiles-")), "dotfiles");
    const code = join(dotfiles, "code");
    mkdirSync(code, { recursive: true });
    const inner = seedRepo(code, "inner");

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    await path.fill(code);
    await addPane.getByRole("button", { name: "Add path" }).click();

    await expect(path).toHaveValue("");
    const folderRow = table.getByRole("button", { name: `${code}, 1 repository` });
    await expect(folderRow).toBeVisible();
    // The folder is the entry, never the repository whose work tree holds it.
    await expectAllowlists(daemon.baseURL, [code], []);
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${dotfiles}` })).toHaveCount(0);
    await folderRow.click();
    await expect(folderCell(table, "Foreman sends live", inner, code)).toBeVisible();
    await shoot(dashboard, "12-folder-inside-work-tree");
  });
});

test.describe("a refused folder write", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  /**
   * Refuse the next `method` request to the folder routes with the daemon's own 409 shape, and
   * let every other request through to the real daemon.
   */
  async function refuseNext(page: Page, method: "POST" | "DELETE", error: string): Promise<void> {
    let refused = false;
    await page.route("**/api/trust/folders", async (route) => {
      if (refused || route.request().method() !== method) {
        await route.continue();
        return;
      }
      refused = true;
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error }) });
    });
  }

  test("in a mixed add, a refused folder keeps only the typed path while the picked repository is granted", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    const refusal = `The GitHub Inspector allowlist already holds 500 entries, so "${folder}" was not trusted anywhere. Remove an entry in Trust first.`;
    await refuseNext(dashboard, "POST", refusal);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await path.fill(folder);
    await addPane.getByRole("button", { name: "Add 1 repository and path" }).click();

    // The picked repository is granted; the folder's refusal is shown and nothing trusts it.
    await expectAllowlists(daemon.baseURL, [daemon.repo], []);
    await expect(addPane.getByText(refusal)).toBeVisible();
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toBeVisible();
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toHaveCount(0);
    // Only what failed is kept for the retry: the typed path, not the granted pick.
    await expect(path).toHaveValue(folder);
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toHaveCount(0);
    await expect(addPane.getByText("0 selected")).toBeVisible();
    await shoot(dashboard, "17-mixed-folder-refused");

    // Retrying sends only the folder, which the daemon now trusts.
    await addPane.getByRole("button", { name: "Add path" }).click();
    await expect(path).toHaveValue("");
    await expect(table.getByRole("button", { name: `${folder}, 1 repository` })).toBeVisible();
    await expect(addPane.getByText(refusal)).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [daemon.repo, folder], []);
  });

  test("in a mixed add, lost repository grants keep the picks while the trusted folder clears the typed path", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api"]);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list, table } = panes(dashboard);
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();

    // The repository grant change and the fallback staging write fail; the folder routes and
    // every read reach the real daemon.
    const lost = new Set(["/api/trust/grants", "/api/ui/config"]);
    const failing = (url: URL): boolean => lost.has(url.pathname);
    await dashboard.route(failing, async (route) => {
      if (route.request().method() === "GET") {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "the daemon could not save it" }) });
    });

    await list.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
    await path.fill(folder);
    await addPane.getByRole("button", { name: "Add 1 repository and path" }).click();

    // The folder is trusted, so the typed path is done with; the repository was lost entirely,
    // so its pick stays for one-click retry and no row claims it.
    await expect(table.getByRole("button", { name: `${folder}, 1 repository` })).toBeVisible();
    await expect(path).toHaveValue("");
    await expect(addPane.getByText(/Couldn't add the new repository: .*the fallback row could not be saved\. Add again once the daemon answers\./))
      .toBeVisible();
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeChecked();
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [folder], []);
    // The fallback row was not saved either, so nothing is staged for it.
    const ui = await daemonApi<{ config: { trustStaged: string[] } }>(daemon, "/api/ui/config");
    expect(ui.config.trustStaged).toEqual([]);
    await shoot(dashboard, "18-mixed-repository-lost");

    // With the daemon answering again, the kept pick is one click.
    await dashboard.unroute(failing);
    await addPane.getByRole("button", { name: "Add 1 repository" }).click();
    await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` })).toBeVisible();
    await expectAllowlists(daemon.baseURL, [folder, daemon.repo], []);
  });

  test("keeps the switch off when trusting is refused, and trusting again works", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    const refusal = `The Foreman allowlist already holds 500 entries, so "${folder}" was not trusted anywhere. Remove an entry in Trust first.`;
    await refuseNext(dashboard, "POST", refusal);

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    const toggle = addPane.getByRole("switch", { name: `Trust every repository in ${folder}` });

    await toggle.click();
    // The daemon's sentence is shown in the add pane, and nothing looks trusted.
    await expect(addPane.getByText(refusal)).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(table.getByRole("button", { name: new RegExp(`^${folder}, `) })).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [], []);
    await shoot(dashboard, "10-trust-refused");

    // Trying again reaches the daemon, which trusts it, and the error goes.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
    await expect(addPane.getByText(refusal)).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [folder], []);
  });

  test("keeps the folder trusted and the confirmation open when stopping is refused, and stopping again works", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    const { folder } = repositoryFolder(["api", "web"]);
    await indexDirectory(daemon, folder);
    const refusal = "Keeping each repository as its own grant would put 501 entries in the Foreman allowlist, which holds at most 500. Nothing was changed.";

    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, table } = panes(dashboard);
    await addPane.getByRole("switch", { name: `Trust every repository in ${folder}` }).click();
    const folderRow = table.getByRole("button", { name: `${folder}, 2 repositories` });
    await expect(folderRow).toBeVisible();
    await expectAllowlists(daemon.baseURL, [folder], []);

    await refuseNext(dashboard, "DELETE", refusal);
    await table.getByRole("button", { name: `Stop trusting ${folder}` }).click();
    const confirm = dashboard.getByRole("group", { name: `Stop trusting ${folder}?` });
    await confirm.getByRole("button", { name: "Keep each as its own grant instead" }).click();

    // The sentence is shown in the matrix pane; the folder, its grants and the question stay.
    const matrixPane = dashboard.locator(".trust-matrix");
    await expect(matrixPane.getByText(refusal)).toBeVisible();
    await expect(confirm).toBeVisible();
    await expect(folderRow).toBeVisible();
    await expectAllowlists(daemon.baseURL, [folder], []);
    await shoot(dashboard, "11-stop-refused");

    // Asking again reaches the daemon, which removes the folder, and the error goes.
    await confirm.getByRole("button", { name: `Stop trusting ${folder}` }).click();
    await expect(confirm).toHaveCount(0);
    await expect(folderRow).toHaveCount(0);
    await expect(matrixPane.getByText(refusal)).toHaveCount(0);
    await expectAllowlists(daemon.baseURL, [], []);
  });
});

test.describe("Workflows settings", () => {
  test("points Trust repositories Claude Code starts in at Trusted folders while the preview is on", async ({ dashboard, daemon }) => {
    await setFlag(daemon, true);
    await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
    await expect(dashboard.getByText("Trust repositories Claude Code starts in", { exact: true })).toBeVisible();
    await expect(dashboard.getByText("Adds one repository at a time. To trust a whole folder, use Trusted folders in Trust."))
      .toBeVisible();
  });
});

test.describe("with the trusted-folders preview off", () => {
  test("Trust and Workflows render as they did before trusted folders", async ({ dashboard, daemon }) => {
    // Off explicitly, so this keeps testing the off path once the flag ships default-on.
    await setFlag(daemon, false);
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const { addPane, list } = panes(dashboard);
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();
    await expect(addPane.getByRole("switch")).toHaveCount(0);
    await expect(addPane.getByRole("textbox", { name: "Repository path" })).toBeVisible();
    await expect(dashboard.getByText(/Trusting a folder gives every repository/)).toHaveCount(0);

    await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
    await expect(dashboard.getByText("Trust repositories Claude Code starts in", { exact: true })).toBeVisible();
    await expect(dashboard.getByText(/Adds one repository at a time/)).toHaveCount(0);
  });

  test.describe("with an arrival already recorded", () => {
    test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

    test("draws no new tag, chip or Mark seen while the preview is off, and all of them once it is on", async ({ dashboard, daemon }) => {
      // Record a real arrival while the preview is on: trust the folder, walk it, clone into it
      // and walk again, exactly as Trust's focus re-read would.
      await setFlag(daemon, true);
      const { folder, repos: [api] } = repositoryFolder(["api"]);
      await indexDirectory(daemon, folder);
      await daemonApi(daemon, "/api/trust/folders", { path: folder });
      await daemonApi(daemon, "/api/repos?rescan=1");
      const cloned = seedRepo(folder, "arrived");
      await daemonApi(daemon, "/api/repos?rescan=1");
      const view = await daemonApi<{ folders: { path: string; coveredRepos: { path: string; firstSeenAt: number | null }[] }[] }>(daemon, "/api/trust/folders");
      expect(view.folders.find((f) => f.path === folder)!.coveredRepos.find((c) => c.path === cloned)!.firstSeenAt)
        .toEqual(expect.any(Number));

      // Off: the folder entry is an ordinary row, the arrival an ordinary pick, and nothing says new.
      await setFlag(daemon, false);
      await dashboard.setViewportSize({ width: 1440, height: 900 });
      await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
      const { list, table } = panes(dashboard);
      await expect(table.getByRole("button", { name: `Remove every grant for ${folder}` })).toBeVisible();
      await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toBeVisible();
      await expect(list.getByRole("checkbox", { name: `Select ${api}` })).toBeVisible();
      await expect(dashboard.getByText(/^\+\d+ new$/)).toHaveCount(0);
      await expect(dashboard.getByRole("button", { name: "Mark seen" })).toHaveCount(0);
      await expect(dashboard.getByText("new", { exact: true })).toHaveCount(0);

      // On again: the same recorded arrival is tagged.
      await setFlag(daemon, true);
      await dashboard.reload();
      await expect(table.getByRole("button", { name: `${folder}, 2 repositories` })).toBeVisible();
      await expect(table.getByText("+1 new", { exact: true })).toBeVisible();
      await expect(table.getByRole("button", { name: "Mark seen" })).toBeVisible();
      const group = list.getByRole("list", { name: `Repositories in ${folder}` });
      await expect(group.getByRole("listitem").first().getByText("new", { exact: true })).toBeVisible();
    });
  });
});
