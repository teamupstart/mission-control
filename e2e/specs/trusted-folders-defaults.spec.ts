import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { daemonApi } from "../fixtures/copilot.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { openRepositorySetup } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";

const EVIDENCE = artifactsDir("trusted-folders-defaults");

/**
 * Trusted folders as the default (phase 6 of docs/plans/trusted-folders/).
 *
 * A fresh install trusts every default indexed directory that exists, silently, and never sees
 * the Setup offer. An install that upgraded into the feature trusts nothing by itself and sees a
 * one-time card in Settings > Setup > Repositories instead, listing the same existing default
 * folders a fresh install would have trusted, an empty one included; either answer retires it.
 *
 * No describe sets the `trusted-folders` flag: what runs is the shipped default. Each daemon
 * starts from the config-backed index defaults (`~/workspace`, `~/code`, `~/dev`, `~/upstart`)
 * with an OS home of its own beside the state directory, as on a real machine, so the seeded
 * `~/workspace` - the only default that exists here - is a folder the daemon may trust. An
 * upgrade is simulated as `inspector-defaults.spec.ts` simulates one: the fresh-install row is
 * deleted from the stopped daemon's database before it restarts on the same home.
 *
 * Nothing here dispatches, so no agent binary runs and no model tokens are spent.
 */
test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1", MC_E2E_HOME_OUTSIDE_STATE: "1" } });

const WORKSPACE_ROW = /^~\/workspace, \d+ repositor(y|ies)$/;

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/trusted-folders-defaults/${name}.png`);
}

/** The three lists a trusted folder is written to, read straight from the daemon. */
async function expectFolderGrants(daemon: DaemonHandle, entries: string[]): Promise<void> {
  for (const owner of ["foreman", "workflows", "inspector"]) {
    await expect.poll(async () => (await daemonApi<{ repoAllowlist: string[] }>(daemon, `/api/${owner}/config`)).repoAllowlist)
      .toEqual(entries);
  }
  // Never YOLO merges.
  await expect.poll(async () => (await daemonApi<{ repoAllowlist: string[] }>(daemon, "/api/shipping/config")).repoAllowlist)
    .toEqual([]);
}

async function offerShown(daemon: DaemonHandle): Promise<boolean> {
  return (await daemonApi<{ show: boolean }>(daemon, "/api/trust/folders/offer")).show;
}

/**
 * Setup > Repositories, settled: the indexed-directory editor has drawn, so a card that is not
 * there is absent rather than not loaded yet, and the daemon agrees the offer is hidden.
 */
async function expectNoOfferCard(page: Page, daemon: DaemonHandle): Promise<void> {
  await openRepositorySetup(page, daemon.baseURL);
  await expect(page.getByRole("button", { name: "Rescan now" })).toBeVisible();
  expect(await offerShown(daemon)).toBe(false);
  await expect(page.getByRole("article", { name: "Trust your repository folders" })).toHaveCount(0);
}

/** Stop trusting the seeded workspace from its row in Trust, through the confirmation. */
async function stopTrustingWorkspace(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/trust`);
  const table = page.getByRole("table", { name: "Repository trust grants" });
  await table.getByRole("button", { name: "Stop trusting ~/workspace" }).click();
  const confirm = page.getByRole("group", { name: "Stop trusting ~/workspace?" });
  await confirm.getByRole("button", { name: "Stop trusting ~/workspace" }).click();
  await expect(table.getByRole("button", { name: WORKSPACE_ROW })).toHaveCount(0);
  await expectFolderGrants(daemon, []);
}

/**
 * Turn this fresh install into one upgraded from before trusted folders: nothing trusted, offer
 * owed. `beforeRestart` changes the home while the daemon is down, as an operator's disk would.
 */
async function upgradedInstall(page: Page, daemon: DaemonHandle, beforeRestart: () => void = () => {}): Promise<void> {
  await stopTrustingWorkspace(page, daemon);
  await daemon.shutdown();
  beforeRestart();
  withDaemonDb(daemon, (db) => db.prepare("DELETE FROM app_config WHERE key = 'trustedFolders.offer'").run());
  await daemon.restart();
}

test.describe("a fresh install", () => {
  test("trusts the existing default folder silently and never offers it, even after it is revoked", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 900 });

    // Already trusted with no click: one folder entry in each of the three lists.
    await expectFolderGrants(daemon, [daemon.workspace]);
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    const table = dashboard.getByRole("table", { name: "Repository trust grants" });
    await expect(table.getByRole("button", { name: WORKSPACE_ROW })).toBeVisible();
    await expect(table.getByRole("img", { name: "Foreman sends live for every repository in ~/workspace: granted" })).toBeVisible();
    await expect(dashboard.getByRole("switch", { name: "Trust every repository in ~/workspace" })).toHaveAttribute("aria-checked", "true");
    // Every subsystem has answered, so the pane draws what is in force rather than a cached guess.
    await expect(dashboard.getByText(/^Can't reach the daemon for /)).toHaveCount(0);
    await shoot(dashboard, "01-fresh-trusted");

    // Setup has no offer card: there is nothing to offer a fresh install.
    await expectNoOfferCard(dashboard, daemon);
    await shoot(dashboard, "02-fresh-setup-no-card");

    // Revoking what was seeded does not bring the offer back.
    await stopTrustingWorkspace(dashboard, daemon);
    await expectNoOfferCard(dashboard, daemon);
  });
});

test.describe("an upgraded install", () => {
  test("trusts nothing until the Setup card is accepted, and the card does not return", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    // An empty default folder is offered too: it is one a fresh install would have trusted.
    const code = join(dirname(daemon.workspace), "code");
    await upgradedInstall(dashboard, daemon, () => mkdirSync(code));
    await expectFolderGrants(daemon, []);

    await openRepositorySetup(dashboard, daemon.baseURL);
    const card = dashboard.getByRole("article", { name: "Trust your repository folders" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Foreman, Workflows and GitHub Inspector");
    await expect(card).toContainText("YOLO merges stay per repository");
    const workspace = card.getByRole("checkbox", { name: /^~\/workspace \d+ repositor/ });
    await expect(workspace).toBeChecked();
    await expect(card.getByRole("checkbox", { name: "~/code no repositories yet" })).toBeChecked();
    await shoot(dashboard, "03-upgraded-offer-card");

    await card.getByRole("button", { name: "Trust selected folders" }).click();
    await expect(card).toHaveCount(0);
    await expectFolderGrants(daemon, [daemon.workspace, code]);

    await dashboard.reload();
    await expectNoOfferCard(dashboard, daemon);
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    await expect(dashboard.getByRole("table", { name: "Repository trust grants" }).getByRole("button", { name: WORKSPACE_ROW })).toBeVisible();
    await shoot(dashboard, "04-upgraded-trusted");
  });

  test("Not now trusts nothing, and the card does not return", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 900 });
    await upgradedInstall(dashboard, daemon);

    await openRepositorySetup(dashboard, daemon.baseURL);
    const card = dashboard.getByRole("article", { name: "Trust your repository folders" });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Not now" }).click();
    await expect(card).toHaveCount(0);
    await expectFolderGrants(daemon, []);

    await dashboard.reload();
    await expectNoOfferCard(dashboard, daemon);
    await shoot(dashboard, "05-not-now");
  });
});
