import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

test("an upgraded pool with no setup record asks for preservation confirmation", async ({ dashboard, daemon }) => {
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "existing pool" },
  });
  expect(acquire.status()).toBe(201);
  withDaemonDb(daemon, db => {
    expect(Number(db.prepare("UPDATE worktree_pools SET setup_history_known = 0").run().changes)).toBe(1);
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const paused = pool.getByText("The sweep is paused for this pool.", { exact: false });
  await expect(paused).toBeVisible();
  const save = pool.getByRole("button", { name: "Save paths" });
  await expect(save).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paused.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(dir, "upgraded-pool-review.png") });
  }
  await save.click();
  await expect(paused).toHaveCount(0);
  await expect(save).toBeDisabled();
});

test("setup changes pause sweeping until paths are confirmed, even if setup is removed", async ({ dashboard, daemon }) => {
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.tools/\n.local/\n");
  const configure = async (policy: { setupArgv: string[] | null; preservePaths?: string[] }) => {
    const response = await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, {
      data: { repositories: { [join(daemon.repo, ".git")]: policy } },
    });
    expect(response.ok()).toBe(true);
  };
  await configure({ setupArgv: [process.execPath, "-e", "void 0"], preservePaths: [".old-tools"] });
  await configure({
    setupArgv: [process.execPath, "-e", 'const fs = require("node:fs"); fs.mkdirSync(".tools"); fs.writeFileSync(".tools/compiler", "installed");'],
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
  mkdirSync(join(lease.path, ".local"));
  const diagnostic = join(lease.path, ".local/diagnostic.txt");
  writeFileSync(diagnostic, "old output");
  await configure({ setupArgv: null });
  await release(lease.leaseId);
  expect(readFileSync(tool, "utf8")).toBe("installed");
  expect(existsSync(diagnostic)).toBe(true);

  const reused = await acquire();
  expect(reused.path).toBe(lease.path);
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const paused = pool.getByText("The sweep is paused for this pool.", { exact: false });
  await expect(paused).toBeVisible();
  const paths = pool.getByRole("textbox", { name: /Preserved dependency paths/ });
  await expect(paths).toHaveValue(".old-tools");
  const defaults = pool.getByRole("button", { name: "Use global defaults" });
  const [reset] = await Promise.all([
    dashboard.waitForResponse(response => response.url().endsWith("/api/worktrees/config") && response.request().method() === "PUT"),
    defaults.click(),
  ]);
  expect(reset.ok()).toBe(true);
  await expect(paused).toBeVisible();
  await expect(paths).toHaveValue(".old-tools");
  await release(reused.leaseId);
  expect(readFileSync(tool, "utf8")).toBe("installed");
  expect(existsSync(diagnostic)).toBe(true);
  const confirmed = await acquire();
  expect(confirmed.path).toBe(lease.path);
  const save = pool.getByRole("button", { name: "Save paths" });
  await expect(save).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paused.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(dir, "setup-sweep-paused.png") });
  }
  await paths.fill(".old-tools\n.tools");
  await save.click();
  await expect(paused).toHaveCount(0);
  await release(confirmed.leaseId);
  expect(readFileSync(tool, "utf8")).toBe("installed");
  expect(existsSync(diagnostic)).toBe(false);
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
