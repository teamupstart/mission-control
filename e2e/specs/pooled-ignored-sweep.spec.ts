import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

async function openPool(dashboard: import("@playwright/test").Page, baseURL: string) {
  await dashboard.goto(`${baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  return pool;
}

// The sweep runs on native slots only while `lease-owned-slot-state` is off. That flag is
// default-on, so these specs are an operator's explicit off.
test.beforeEach(async ({ dashboard, daemon }) => {
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "lease-owned-slot-state", enabled: false },
  })).ok()).toBe(true);
});

test("an upgraded pool with no setup record returns its slot with no review", async ({ dashboard, daemon }) => {
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.terraform/\n");
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "existing pool" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string; leaseId: string };
  withDaemonDb(daemon, db => {
    expect(Number(db.prepare("UPDATE worktree_pools SET setup_history_known = 0").run().changes)).toBe(1);
  });
  mkdirSync(join(lease.path, ".terraform/providers"), { recursive: true });
  const output = join(lease.path, ".terraform/providers/okta");
  writeFileSync(output, "provider left by the old daemon");
  const pool = await openPool(dashboard, daemon.baseURL);
  await expect(pool.getByText("paused", { exact: false })).toHaveCount(0);
  const hint = pool.getByText("other ignored output moves to the pool’s evidence folder", { exact: false });
  await expect(hint).toBeVisible();
  await expect(pool.getByRole("button", { name: "Save paths" })).toBeDisabled();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await hint.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(dir, "upgraded-pool-no-review.png") });
  }
  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  expect(existsSync(output)).toBe(false);
  await expect(pool.getByText("paused", { exact: false })).toHaveCount(0);
});

test("setup runs again after the sweep archived its tools, and saved paths keep them", async ({ dashboard, daemon }) => {
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.tools/\n.local/\n");
  const configure = async (policy: { setupArgv?: string[] | null; preservePaths?: string[] }) => {
    const response = await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, {
      data: { repositories: { [join(daemon.repo, ".git")]: policy } },
    });
    expect(response.ok()).toBe(true);
  };
  await configure({
    setupArgv: [process.execPath, "-e", 'const fs = require("node:fs"); fs.mkdirSync(".tools", { recursive: true }); fs.appendFileSync(".tools/compiler", "installed\\n");'],
  });
  const acquire = async () => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label: "setup tools" },
    });
    expect(response.status()).toBe(201);
    return await response.json() as { path: string; leaseId: string };
  };
  const release = async (leaseId: string) => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId } });
    expect(response.ok()).toBe(true);
  };
  const lease = await acquire();
  const tool = join(lease.path, ".tools/compiler");
  expect(readFileSync(tool, "utf8")).toBe("installed\n");
  mkdirSync(join(lease.path, ".local"));
  const diagnostic = join(lease.path, ".local/diagnostic.txt");
  writeFileSync(diagnostic, "old output");
  await release(lease.leaseId);
  expect(existsSync(tool)).toBe(false);
  expect(existsSync(diagnostic)).toBe(false);

  const reused = await acquire();
  expect(reused.path).toBe(lease.path);
  expect(readFileSync(tool, "utf8")).toBe("installed\n");
  const pool = await openPool(dashboard, daemon.baseURL);
  await expect(pool.getByRole("group", { name: "Setup argv for new and swept slots" })).toBeVisible();
  await expect(pool.getByText("paused", { exact: false })).toHaveCount(0);
  const paths = pool.getByRole("textbox", { name: /Preserved dependency paths/ });
  const save = pool.getByRole("button", { name: "Save paths" });
  await paths.fill(".tools");
  await expect(save).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paths.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(dir, "setup-reruns-after-sweep.png") });
  }
  await save.click();
  await expect(save).toBeDisabled();
  mkdirSync(join(reused.path, ".local"));
  writeFileSync(diagnostic, "new output");
  await release(reused.leaseId);
  expect(readFileSync(tool, "utf8")).toBe("installed\n");
  expect(existsSync(diagnostic)).toBe(false);

  const defaults = pool.getByRole("button", { name: "Use global defaults" });
  const [reset] = await Promise.all([
    dashboard.waitForResponse(response => response.url().endsWith("/api/worktrees/config") && response.request().method() === "PUT"),
    defaults.click(),
  ]);
  expect(reset.ok()).toBe(true);
  await expect(paths).toHaveValue("");
});

test("the sweep is on by default and disabling it reaches a second window", async ({ dashboard, context, daemon }) => {
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "sweep settings" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string };
  await dashboard.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = peer.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const paths = pool.getByRole("textbox", { name: /Preserved dependency paths/ });
  const toggle = dashboard.getByRole("button", { name: /^Sweep ignored worktree files:/ });
  const advanced = dashboard.getByRole("button", { name: /Advanced/ });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeHidden();
  await advanced.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(paths).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await toggle.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(dir, "default-on.png") });
  }
  const save = pool.getByRole("button", { name: "Save paths" });
  await paths.fill("cache/../outside");
  await expect(save).toBeDisabled();
  const invalid = pool.getByRole("alert");
  await expect(invalid).toContainText("repository-relative paths");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await invalid.scrollIntoViewIfNeeded();
    await peer.screenshot({ path: join(dir, "invalid-path.png") });
  }
  await paths.fill("cache/*/deps");
  await save.hover();
  await expect(peer.locator(".tooltip")).toHaveText("Save the dependency paths to keep in this repository’s pooled worktrees");
  await save.click();
  await expect(save).toBeDisabled();
  await peer.reload();
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(paths).toHaveValue("cache/*/deps");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paths.scrollIntoViewIfNeeded();
    await peer.screenshot({ path: join(dir, "paths.png") });
  }
  await paths.fill("");
  await save.click();
  await expect(save).toBeDisabled();
  await peer.reload();
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(paths).toHaveValue("");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(paths).toHaveCount(0);
  writeFileSync(join(lease.path, "setup-tool"), "installed");
  withDaemonDb(daemon, db => {
    expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'returning', return_cleanup_ignored = '[]'
      WHERE path = ? AND state = 'leased'`).run(lease.path).changes)).toBe(1);
  });
  await peer.reload();
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(paths).toBeVisible();
  await paths.fill("setup-tool");
  await save.click();
  await expect(save).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paths.scrollIntoViewIfNeeded();
    await peer.screenshot({ path: join(dir, "opt-out-return-paths.png") });
  }
  await toggle.click();
  await expect(paths).toBeVisible();
});
