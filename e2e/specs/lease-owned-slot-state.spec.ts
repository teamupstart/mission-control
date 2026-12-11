import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// Lease-owned slot state (preview): a native slot keeps only its prepared layer between leases,
// lists it in Settings > Worktrees, and Rebuild layer empties it.

const EVIDENCE = artifactsDir("lease-owned-slot-state");
const FLAG = "lease-owned-slot-state";

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/lease-owned-slot-state/${name}.png`);
}

async function openPool(dashboard: Page, baseURL: string) {
  await dashboard.goto(`${baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  return pool;
}

async function setFlag(dashboard: Page, baseURL: string, enabled: boolean): Promise<void> {
  const response = await dashboard.request.put(`${baseURL}/api/feature-flags`, { data: { kind: "flag", id: FLAG, enabled } });
  expect(response.ok()).toBe(true);
}

/** A setup command that builds an ignored `.tools/compiler`, the slot's prepared layer. */
async function configureSetup(dashboard: Page, baseURL: string, repo: string): Promise<void> {
  appendFileSync(join(repo, ".git/info/exclude"), "\n.tools/\n.local/\n");
  const response = await dashboard.request.put(`${baseURL}/api/worktrees/config`, {
    data: { repositories: { [join(repo, ".git")]: {
      setupArgv: [process.execPath, "-e", 'const fs = require("node:fs"); fs.mkdirSync(".tools", { recursive: true }); fs.appendFileSync(".tools/compiler", "installed\\n");'],
    } } },
  });
  expect(response.ok()).toBe(true);
}

async function leaseAndReturn(dashboard: Page, baseURL: string, repo: string): Promise<string> {
  const acquire = await dashboard.request.post(`${baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: repo, label: "lease-owned slot" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string; leaseId: string };
  expect(readFileSync(join(lease.path, ".tools/compiler"), "utf8")).toBe("installed\n");
  // What the lease leaves behind: ignored output that is not part of the layer.
  mkdirSync(join(lease.path, ".local"));
  writeFileSync(join(lease.path, ".local/diagnostic.txt"), "lease output");
  const returned = await dashboard.request.post(`${baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  return lease.path;
}

test("with the flag on, a returned slot keeps only its layer, lists it, and Rebuild layer empties it", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, true);
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  const path = await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
  expect(existsSync(join(path, ".local"))).toBe(false);
  expect(readFileSync(join(path, ".tools/compiler"), "utf8")).toBe("installed\n");

  const pool = await openPool(dashboard, daemon.baseURL);
  const card = pool.getByRole("article", { name: "Slot 1" });
  const layer = card.getByRole("list", { name: "Prepared layer of slot 1" });
  await expect(layer.getByRole("listitem")).toHaveText([".tools"]);
  const rebuild = card.getByRole("button", { name: "Rebuild layer" });
  await expect(rebuild).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "slot-layer");

  await rebuild.click();
  const preview = dashboard.getByRole("dialog", { name: "rebuildLayer worktree preview" });
  await expect(preview.getByRole("heading", { name: "Rebuild prepared layer" })).toBeVisible();
  await expect(preview).toContainText("Removes the prepared layer (.tools).");
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "rebuild-preview");
  await preview.getByRole("button", { name: "Execute" }).click();

  await expect(layer).toHaveCount(0, { timeout: 30_000 });
  await expect(card.getByLabel("Prepared layer of slot 1")).toContainText("Not recorded");
  await expect(rebuild).toHaveCount(0);
  expect(existsSync(join(path, ".tools"))).toBe(false);
  await shoot(dashboard, "layer-rebuilt");
});

test("with the flag off, a slot shows no layer and no Rebuild layer button", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, false);
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);

  const pool = await openPool(dashboard, daemon.baseURL);
  const card = pool.getByRole("article", { name: "Slot 1" });
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Prepared layer of slot 1")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Rebuild layer" })).toHaveCount(0);
});

test("with the flag on, a manual lease starts with the main checkout's .env.local and returns without it", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, true);
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.env\n.env.*\n");
  writeFileSync(join(daemon.repo, ".env.local"), "API_URL=http://localhost:4000\n");

  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "env lease" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string; leaseId: string };
  expect(readFileSync(join(lease.path, ".env.local"), "utf8")).toBe("API_URL=http://localhost:4000\n");

  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  expect(existsSync(join(lease.path, ".env.local"))).toBe(false);
  expect(readFileSync(join(daemon.repo, ".env.local"), "utf8")).toBe("API_URL=http://localhost:4000\n");

  // The copy was lease output: Settings > Worktrees lists only what setup produced as the layer.
  const pool = await openPool(dashboard, daemon.baseURL);
  const card = pool.getByRole("article", { name: "Slot 1" });
  await expect(card.getByRole("list", { name: "Prepared layer of slot 1" }).getByRole("listitem")).toHaveText([".tools"]);
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "env-lease-returned");
});

test("with the flag off, a manual lease receives no env file", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, false);
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.env\n.env.*\n");
  writeFileSync(join(daemon.repo, ".env.local"), "API_URL=http://localhost:4000\n");
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "env lease off" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string };
  expect(existsSync(join(lease.path, ".env.local"))).toBe(false);
});
