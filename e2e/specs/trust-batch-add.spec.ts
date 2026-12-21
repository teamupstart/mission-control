import { mkdirSync } from "node:fs";
import { basename } from "node:path";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

const EVIDENCE = artifactsDir("trust-batch-add");

/**
 * Trust adds many repositories at once, and an add grants the defaults.
 *
 * Runs on the default Trusted folders path (`trusted-folders` is default-on): the path field
 * takes a repository or a folder, and an add writes its grants through `POST /api/trust/grants`.
 *
 * The page is two panes side by side: "Add repositories" picks any number of the workspace's
 * checkouts (or a typed path) and adds them in one batch, and "Trusted" is the matrix with a
 * filter of its own. Every repository an add writes gets Foreman, Workflows and GitHub
 * Inspector, and never YOLO merges. Each claim is asserted against the daemon's own stored
 * allowlists as well as the cells, because a pill that flips without the route is a lie.
 *
 * Twin repositories are opted in so the picker holds four rows, two of which share a name -
 * the case where the row has to say which is which. Nothing here dispatches, so no agent
 * binary runs and no model tokens are spent.
 */

test.use({ daemonEnv: { MC_E2E_TWIN_REPOS: "1" } });

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/trust-batch-add/${name}.png`);
}

/** One subsystem's stored repository allowlist, read straight from the daemon. */
async function allowlist(baseURL: string, route: string): Promise<string[]> {
  const res = await fetch(`${baseURL}/api/${route}/config`);
  return ((await res.json()) as { repoAllowlist: string[] }).repoAllowlist;
}

const GRANTED = ["Foreman sends live", "Workflows act", "GitHub Inspector posts reviews"];

for (const subsystem of ["foreman", "inspector"] as const) {
  test(`adding finishes while the ${subsystem} status refresh is stalled`, async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const addPane = dashboard.getByRole("group", { name: "Add repositories" });
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    const button = addPane.getByRole("button", { name: /^Add/ });
    await path.fill(daemon.repo);
    await expect(button).toBeEnabled();

    // Only the post-save read is stalled. All grant writes reach the real daemon.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    await dashboard.route(`**/api/${subsystem}/status`, async (route) => {
      reads += 1;
      await held;
      await route.continue();
    });
    try {
      await button.click();
      await expect.poll(() => reads).toBeGreaterThan(0);
      for (const owner of ["foreman", "workflows", "inspector"]) {
        await expect.poll(() => allowlist(daemon.baseURL, owner)).toEqual([daemon.repo]);
      }
      // A saved batch must release the form even if optional status never answers.
      await expect(button).toHaveText("Add repositories", { timeout: 5000 });
      await expect(path).toHaveValue("");
      await addPane.getByRole("checkbox", { name: `Select ${daemon.secondRepo}` }).check();
      await expect(button).toBeEnabled();
      await shoot(dashboard, `${subsystem}-status-stalled-ready`);
      await button.click();
      await expect(button).toHaveText("Add repositories", { timeout: 5000 });
      const table = dashboard.getByRole("table", { name: "Repository trust grants" });
      await expect(table.locator(".trust-repo-path")).toHaveCount(2);
      for (const grant of GRANTED) {
        await expect(table.getByRole("button", { name: new RegExp(`^Revoke: ${grant} for `) }))
          .toHaveCount(2);
      }
      await shoot(dashboard, `${subsystem}-status-stalled-added`);
    } finally {
      release();
      await dashboard.unrouteAll({ behavior: "wait" });
    }
  });
}

for (const { subsystem, duringWrite } of [
  { subsystem: "foreman", duringWrite: false },
  { subsystem: "foreman", duringWrite: true },
  { subsystem: "inspector", duringWrite: true },
]) {
  test(`${subsystem} ${duringWrite ? "poll during a save" : "earlier refresh"} cannot revoke a grant during successive adds`, async ({ dashboard, daemon }) => {
    // Control polling with the page clock so host speed cannot mask the ordering.
    const now = Date.now();
    await dashboard.clock.install({ time: now });
    await dashboard.clock.pauseAt(now + 1000);
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    // The fixture already opened the dashboard, and a goto that changes only the hash keeps that
    // document: its polls were started on real timers before the clock existed, so a 4 s tick
    // could read the config this spec holds and counts. A fresh document runs every timer on it.
    await dashboard.reload();
    const addPane = dashboard.getByRole("group", { name: "Add repositories" });
    const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
    const button = addPane.getByRole("button", { name: /^Add/ });
    await path.fill(daemon.repo);
    await expect(button).toBeEnabled();

    let releaseFirst!: () => void;
    let releaseLater!: () => void;
    let releaseWrite!: () => void;
    let releasePoll!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const later = new Promise<void>((resolve) => { releaseLater = resolve; });
    const write = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const poll = new Promise<void>((resolve) => { releasePoll = resolve; });
    let reads = 0;
    let writes = 0;
    // Trusted folders is on by default, so an add's grants go to the daemon as one change to all
    // three lists (`POST /api/trust/grants`) rather than one whole-list PUT per subsystem. Holding
    // the second add's change still opens the window in which a stale snapshot could revoke.
    await dashboard.route("**/api/trust/grants", async (route) => {
      writes += 1;
      if (writes === 2) await write;
      await route.continue();
    });
    await dashboard.route(`**/api/${subsystem}/config`, async (route) => {
      const response = await route.fetch();
      reads += 1;
      await (reads === 1 ? first : reads === 2 && duringWrite ? poll : later);
      await route.fulfill({ response });
    });
    try {
      await button.click();
      await expect(button).toHaveText("Add repositories");
      await expect.poll(() => reads).toBe(1);

      await path.fill(daemon.secondRepo);
      await button.click();
      await expect.poll(() => writes).toBe(2);
      if (duringWrite) {
        // Start an actual interval poll while B's PUT is pending. A's earlier refresh
        // remains held, so only this newer poll can publish the stale [A] snapshot.
        await dashboard.clock.runFor(4000);
        await expect.poll(() => reads).toBe(2);
      }
      // A's snapshot arrives after B's optimistic update but before B's PUT can finish.
      const stale = dashboard.waitForResponse((response) =>
        response.url().endsWith(`/api/${subsystem}/config`) && response.request().method() === "GET");
      if (duringWrite) releasePoll();
      else releaseFirst();
      await (await stale).finished();
      await dashboard.clock.runFor(100);
      releaseWrite();
      await expect(button).toHaveText("Add repositories");
      await expect.poll(() => allowlist(daemon.baseURL, subsystem))
        .toEqual([daemon.repo, daemon.secondRepo]);
      // The matrix agrees: the stale snapshot never takes the second repository's cell away.
      const column = subsystem === "foreman" ? "Foreman sends live" : "GitHub Inspector posts reviews";
      const table = dashboard.getByRole("table", { name: "Repository trust grants" });
      await expect(table.getByRole("button", { name: `Revoke: ${column} for ${daemon.secondRepo}` })).toBeVisible();

      const third = daemon.twinRepos![0];
      await path.fill(third);
      await button.click();
      await expect(button).toHaveText("Add repositories");
      for (const owner of ["foreman", "workflows", "inspector"]) {
        expect(await allowlist(daemon.baseURL, owner)).toEqual([daemon.repo, daemon.secondRepo, third]);
      }
      await shoot(dashboard, `${subsystem}-${duringWrite ? "poll" : "refresh"}-successive-adds-preserved`);
    } finally {
      releaseFirst();
      releaseLater();
      releaseWrite();
      releasePoll();
      await dashboard.unrouteAll({ behavior: "wait" });
    }
  });
}

test("several picked repositories are added in one batch with every grant but YOLO", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);

  const addPane = dashboard.getByRole("group", { name: "Add repositories" });
  const table = dashboard.getByRole("table", { name: "Repository trust grants" });
  const addButton = addPane.getByRole("button", { name: /^Add/ });

  // Both panes, and the button that adds, are on screen without scrolling anything.
  await expect(addPane).toBeInViewport();
  await expect(table.getByText("Repository", { exact: true })).toBeInViewport();
  await expect(addButton).toBeInViewport({ ratio: 1 });
  await expect(addButton).toHaveText("Add repositories");
  await expect(addButton).toBeDisabled();
  // The legend says what an add writes before anything is picked.
  await expect(addPane.getByText("New repositories get")).toBeVisible();
  await expect(addPane.getByText("YOLO merges off")).toBeVisible();

  const checkboxes = addPane.getByRole("checkbox");
  await expect(checkboxes).toHaveCount(4);
  await expect(addPane.getByText("4 available")).toBeVisible();

  // Search narrows the list by name, and Select all shown picks exactly what it shows. The
  // two `shared-lib` rows say which folder each lives in.
  const search = addPane.getByRole("searchbox", { name: "Search repositories to add" });
  await search.fill("shared");
  await expect(checkboxes).toHaveCount(2);
  await expect(addPane.getByText("alpha", { exact: true })).toBeVisible();
  await expect(addPane.getByText("beta", { exact: true })).toBeVisible();
  await addPane.getByRole("button", { name: "Select all shown" }).click();
  await expect(addPane.getByText("2 selected")).toBeVisible();

  // Picks survive a search that hides them, so a batch can be built from several searches.
  await search.fill("");
  await expect(checkboxes).toHaveCount(4);
  await addPane.getByRole("checkbox", { name: `Select ${daemon.repo}` }).check();
  await expect(addPane.getByText("3 selected")).toBeVisible();
  await expect(addButton).toHaveText("Add 3 repositories");
  await shoot(dashboard, "picked-three");

  await addButton.click();

  // One batch: all three rows arrive, tagged new, and the picker no longer offers them.
  await expect(table.locator(".trust-repo-path")).toHaveCount(3);
  await expect(table.getByText("new", { exact: true })).toHaveCount(3);
  await expect(checkboxes).toHaveCount(1);
  await expect(addPane.getByRole("checkbox", { name: `Select ${daemon.secondRepo}` }))
    .toBeVisible();
  await expect(addButton).toHaveText("Add repositories");

  // Every new row holds the three default grants and offers YOLO as a deliberate click.
  for (const grant of GRANTED) {
    await expect(table.getByRole("button", { name: new RegExp(`^Revoke: ${grant} for `) }))
      .toHaveCount(3);
  }
  await expect(table.getByRole("button", { name: /^Grant: YOLO merges for / })).toHaveCount(3);
  await expect(table.getByRole("button", { name: `Revoke: Foreman sends live for ${daemon.repo}` }))
    .toHaveAttribute("aria-pressed", "true");

  // And the daemon's own lists moved - three in each default-granted list, none in Shipping's.
  for (const route of ["foreman", "workflows", "inspector"]) {
    await expect
      .poll(async () => (await allowlist(daemon.baseURL, route)).length, {
        message: `${route} should hold the whole batch`,
      })
      .toBe(3);
    expect(await allowlist(daemon.baseURL, route)).toContain(daemon.repo);
  }
  expect(await allowlist(daemon.baseURL, "shipping")).toEqual([]);
  await shoot(dashboard, "added-three");

  // The trusted pane filters by name, and says so when nothing matches.
  const filter = dashboard.getByRole("searchbox", { name: "Filter trusted repositories" });
  await filter.fill("shared");
  await expect(table.locator(".trust-repo-path")).toHaveCount(2);
  await expect(table.locator(".trust-repo-path")).toHaveText(["shared-lib", "shared-lib"]);
  await shoot(dashboard, "filtered-trusted");
  await filter.fill("no-such-repo");
  await expect(table.locator(".trust-repo-path")).toHaveCount(0);
  await expect(dashboard.getByText("No trusted repositories match that filter.")).toBeVisible();
  await filter.fill("");
  await expect(table.locator(".trust-repo-path")).toHaveCount(3);

  // Survives a reload: the rows come from the allowlists, not from page state.
  await dashboard.reload();
  await expect(table.locator(".trust-repo-path")).toHaveCount(3);
  await expect(table.getByText("new", { exact: true })).toHaveCount(0);
});

test("a typed path is added with the defaults, and a path already trusted is refused", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  // Hold the Inspector's config back until the path is typed. This is the race CI found: an
  // add made before that config loaded skipped the Inspector's write and left the new repo
  // with two grants out of three. The add must wait for it instead.
  let releaseInspector: () => void = () => {};
  const inspectorHeld = new Promise<void>((resolve) => {
    releaseInspector = resolve;
  });
  await dashboard.route("**/api/inspector/config", async (route) => {
    if (route.request().method() === "GET") await inspectorHeld;
    await route.continue();
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);

  const addPane = dashboard.getByRole("group", { name: "Add repositories" });
  const table = dashboard.getByRole("table", { name: "Repository trust grants" });
  const path = addPane.getByRole("textbox", { name: "Repository or folder path" });
  // With Trusted folders on by default a typed path may be a folder, so its button reads Add path.
  const addOne = addPane.getByRole("button", { name: "Add path" });

  await path.fill(daemon.repo);
  await expect(addPane.getByText("Waiting for GitHub Inspector to answer before adding"))
    .toBeVisible();
  await expect(addOne).toBeDisabled();
  // Enter is held too, not just the button.
  await path.press("Enter");
  await expect(path).toHaveValue(daemon.repo);
  await expect(table.locator(".trust-repo-path")).toHaveCount(0);

  releaseInspector();
  await expect(addOne).toBeEnabled();
  await expect(addPane.getByText(/Waiting for/)).toHaveCount(0);
  await path.press("Enter");

  await expect(table.locator(".trust-repo-path")).toHaveText([basename(daemon.repo)]);
  await expect(path).toHaveValue("");
  for (const grant of GRANTED) {
    await expect(table.getByRole("button", { name: `Revoke: ${grant} for ${daemon.repo}` }))
      .toBeVisible();
  }
  await expect(table.getByRole("button", { name: `Grant: YOLO merges for ${daemon.repo}` }))
    .toBeVisible();
  await expect.poll(() => allowlist(daemon.baseURL, "foreman")).toEqual([daemon.repo]);
  expect(await allowlist(daemon.baseURL, "shipping")).toEqual([]);

  // The same checkout again is refused rather than written twice, and the typed path stays
  // so it can be corrected.
  await path.fill(daemon.repo);
  await addOne.click();
  await expect(addPane.getByText(`${daemon.repo} is already in the matrix.`)).toBeVisible();
  await expect(path).toHaveValue(daemon.repo);
  await expect(table.locator(".trust-repo-path")).toHaveCount(1);
  expect(await allowlist(daemon.baseURL, "foreman")).toEqual([daemon.repo]);
  await shoot(dashboard, "already-trusted");
});
