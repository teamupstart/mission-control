import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { WorktreeActionPreview, WorktreeInventory } from "../../src/shared/worktrees.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

/**
 * Settings > Worktrees > Leftover checkouts, driven the way a person drives it, against the
 * isolated daemon. Real directories, a real repository and a real archive library: an orphaned
 * checkout's local file is archived before the folder goes, a dead Git registration is pruned,
 * a pool's empty slot folder is removed from its disclosure, and Storage's worktrees row links
 * to the group. No agent is launched, so no model tokens are spent.
 */

const EVIDENCE = artifactsDir("worktree-leftovers");
/** An executed cleanup finishes in the background; archive capture and `du` are real disk work. */
const EXECUTES_MS = 30_000;

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/worktree-leftovers/${name}.png`);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
}

/** Older than the ten minutes a folder must settle before it is offered for removal. */
function settle(path: string): void {
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(path, hourAgo, hourAgo);
}

test("leftover checkouts are previewed, archived and removed from Settings, and Storage links to them", async ({ dashboard, daemon }) => {
  // Set explicitly, so the spec holds whatever the flag's stage.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "leftover-checkouts", enabled: true },
  })).ok()).toBe(true);

  // A native pool for the seeded repository makes it a repository Mission Control knows about.
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "leftover fixture pool" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { leaseId: string; path: string };
  expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
    data: { leaseId: lease.leaseId },
  })).ok()).toBe(true);
  const inventory = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const pool = inventory.repositories.find((repo) => repo.root === daemon.repo || repo.name === "demo-repo")!;
  expect(pool).toBeTruthy();

  // 1. An orphaned disposable checkout: its registration went with a re-clone, and it holds a
  //    note no commit has.
  const tasksRoot = join(daemon.home, "worktrees");
  mkdirSync(tasksRoot, { recursive: true });
  const orphan = join(tasksRoot, "task-gone");
  git(daemon.repo, "worktree", "add", "--detach", orphan);
  rmSync(join(git(daemon.repo, "rev-parse", "--absolute-git-dir"), "worktrees", "task-gone"), { recursive: true });
  writeFileSync(join(orphan, "notes.md"), "unfinished thoughts\n");
  settle(orphan);
  // 2. A check residue: an empty observability folder a crashed attempt left behind.
  const residue = join(daemon.home, "check-worktrees", "attempt-crashed");
  mkdirSync(join(residue, "observability"), { recursive: true });
  settle(residue);
  // 3. A dead registration: its checkout was deleted by hand.
  const gone = join(daemon.home, "elsewhere", "deleted-by-hand");
  git(daemon.repo, "worktree", "add", "--detach", gone);
  rmSync(gone, { recursive: true });
  // 4. An empty slot folder no slot row names.
  const emptyOrdinal = join(pool.poolPath, "99");
  mkdirSync(emptyOrdinal);

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Leftover checkouts" });
  await expect(group.getByRole("heading", { name: "Leftover checkouts" })).toBeVisible();
  // The manual surface says it is not the only remover: automatic cleanup takes the same classes.
  await expect(group.getByText("Folders, checkouts and Git registrations that no task, check or slot owns. Remove them here; while its preview is on, automatic cleanup also removes those that pass every proof.")).toBeVisible();
  await expect(group.getByText(/never touched/)).toBeVisible();
  const orphanRow = group.getByRole("listitem", { name: "Leftover task-gone" });
  await expect(orphanRow).toContainText("orphaned checkout");
  await expect(orphanRow).toContainText(orphan);
  await expect(group.getByRole("listitem", { name: "Leftover attempt-crashed" })).toContainText("empty folder");
  const registrations = group.getByRole("listitem", { name: `Dead registrations in ${pool.root}` });
  await expect(registrations).toContainText(gone);
  await shoot(dashboard, "01-leftover-group");

  // The orphan: its local file must be acknowledged, then it is archived and the folder removed.
  const previewed = dashboard.waitForResponse((response) => response.url().endsWith("/api/worktrees/actions/preview"));
  await orphanRow.getByRole("button", { name: "Preview removing task-gone" }).click();
  const preview = await (await previewed).json() as WorktreeActionPreview;
  expect(preview.affected.map((item) => item.path)).toEqual([orphan]);
  // The preview measured the checkout on disk, and the dialog shows that size beside its path.
  const measured = preview.affected[0]!.diskBytes ?? 0;
  expect(measured).toBeGreaterThan(0);
  expect(measured).toBeLessThan(1024 * 1024);
  expect(preview.requiredAcknowledgements).toEqual(["local-files"]);
  const dialog = dashboard.getByRole("dialog", { name: "removeLeftovers worktree preview" });
  await expect(dialog.getByRole("listitem").filter({ has: dashboard.getByText(orphan, { exact: true }) })).toContainText(`leftover · ${Math.round(measured / 1024)} KiB`);
  await expect(dialog.getByRole("heading", { name: "Remove 1 leftover checkout" })).toBeVisible();
  await expect(dialog.getByText(orphan, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Archives 1 local file from/)).toBeVisible();
  await expectContentClearsBorder(dialog);
  const execute = dialog.getByRole("button", { name: "Execute" });
  await expect(execute).toBeDisabled();
  await shoot(dashboard, "02-orphan-preview");
  await dialog.getByRole("checkbox", { name: /I understand: 1 local file/ }).check();
  await expect(execute).toBeEnabled();
  await execute.click();
  await expect(dialog).toHaveCount(0);
  await expect(orphanRow).toHaveCount(0, { timeout: EXECUTES_MS });
  await expect.poll(() => existsSync(orphan), { timeout: EXECUTES_MS }).toBe(false);
  const archived = withDaemonDb(daemon, (db) => db.prepare(
    "SELECT status, title FROM archive_capture_jobs WHERE kind = 'checkout' AND task_id = 'task-gone'",
  ).all() as Array<{ status: string; title: string }>);
  expect(archived).toEqual([{ status: "published", title: "Local files left in leftover checkout task-gone" }]);

  // The dead registration: pruned alone from the repository's worktree list, through its own
  // Prune beside the repository-wide preview.
  await expect(registrations.getByRole("button", { name: `Preview prune in ${pool.root}` })).toBeVisible();
  await registrations.getByRole("button", { name: `Preview pruning ${gone}` }).click();
  const prune = dashboard.getByRole("dialog", { name: "pruneRegistrations worktree preview" });
  await expect(prune.getByRole("heading", { name: "Prune 1 dead registration" })).toBeVisible();
  await expect(prune.getByText(/the way git worktree prune does, and only these/)).toBeVisible();
  await expectContentClearsBorder(prune);
  await prune.getByRole("button", { name: "Execute" }).click();
  await expect(registrations).toHaveCount(0, { timeout: EXECUTES_MS });
  expect(git(daemon.repo, "worktree", "list", "--porcelain")).not.toContain(gone);

  // The empty slot folder, from its pool's disclosure beside Destroy.
  const poolRow = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = poolRow.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(poolRow.getByText(/no slot record names: 99/)).toBeVisible();
  await poolRow.getByRole("button", { name: "Remove 1 empty folder" }).scrollIntoViewIfNeeded();
  await shoot(dashboard, "03-pool-empty-folder");
  await poolRow.getByRole("button", { name: "Remove 1 empty folder" }).click();
  const folders = dashboard.getByRole("dialog", { name: "removeEmptyOrdinals worktree preview" });
  await expect(folders.getByText(emptyOrdinal, { exact: true })).toBeVisible();
  await expectContentClearsBorder(folders);
  await folders.getByRole("button", { name: "Execute" }).click();
  await expect(poolRow.getByRole("button", { name: "Remove 1 empty folder" })).toHaveCount(0, { timeout: EXECUTES_MS });
  // The control hides once the cleanup is queued; the folder goes when the queue has rechecked it.
  await expect.poll(() => existsSync(emptyOrdinal), { timeout: EXECUTES_MS }).toBe(false);
  await shoot(dashboard, "04-after-removals");

  // Storage: the worktrees row says what the leftovers take and hands off to the group.
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  const categories = dashboard.getByRole("table", { name: "What is in the state directory" });
  const row = categories.getByRole("row", { name: /Disposable and check worktrees/ });
  await expect(row).toContainText(/in 1 leftover|1 leftover, not measured yet/);
  await row.scrollIntoViewIfNeeded();
  await shoot(dashboard, "05-storage-row");
  await row.getByRole("button", { name: "Open Leftover checkouts" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees/);
  await expect(dashboard.getByRole("region", { name: "Leftover checkouts" }).getByRole("listitem", { name: "Leftover attempt-crashed" })).toBeVisible();
  // Storage removed nothing itself.
  expect(existsSync(residue)).toBe(true);
});

test("the group, its pool control and Storage's link stay hidden while the flag is switched off", async ({ dashboard, daemon }) => {
  // The flag is default-on (an untouched install is covered by flag-graduation-defaults.spec.ts),
  // so this is an operator's explicit off.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "leftover-checkouts", enabled: false },
  })).ok()).toBe(true);
  const residue = join(daemon.home, "check-worktrees", "attempt-hidden");
  mkdirSync(residue, { recursive: true });
  settle(residue);
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await expect(dashboard.getByRole("heading", { name: "Pools" })).toBeVisible();
  await expect(dashboard.getByRole("region", { name: "Leftover checkouts" })).toHaveCount(0);
  expect((await dashboard.request.get(`${daemon.baseURL}/api/worktrees/leftovers`)).status()).toBe(404);
  expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/actions/preview`, {
    data: { action: "removeLeftovers", entries: ["check/attempt-hidden"] },
  })).status()).toBe(404);

  // Switching it on shows the group in the open window without a reload.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "leftover-checkouts", enabled: true },
  })).ok()).toBe(true);
  await dashboard.getByRole("button", { name: "Refresh" }).first().click();
  await expect(dashboard.getByRole("region", { name: "Leftover checkouts" }).getByRole("listitem", { name: "Leftover attempt-hidden" })).toBeVisible();
  expect(existsSync(residue)).toBe(true);
});

test("a folder a process is in is not offered until the process exits", async ({ dashboard, daemon }) => {
  // A real process with its working directory inside one leftover, as a shell left open there
  // would be; the daemon's own process-table probe has to see it.
  const busy = join(daemon.home, "check-worktrees", "attempt-in-use");
  const quiet = join(daemon.home, "check-worktrees", "attempt-idle");
  for (const path of [busy, quiet]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "build.log"), "partial\n");
    settle(path);
  }
  const holder = spawn("sleep", ["600"], { cwd: busy, stdio: "ignore" });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  try {
    await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
    const group = dashboard.getByRole("region", { name: "Leftover checkouts" });
    await expect(group.getByRole("listitem", { name: "Leftover attempt-idle" })).toBeVisible();
    await expect(group.getByRole("button", { name: "Preview removing attempt-idle" })).toBeVisible();
    await expect(group.getByRole("listitem", { name: "Leftover attempt-in-use" })).toHaveCount(0);
    if (process.env.MC_E2E_EVIDENCE === "1") {
      mkdirSync(EVIDENCE, { recursive: true });
      await group.screenshot({ path: `${EVIDENCE}06-in-use-not-offered.png`, animations: "disabled" });
    }
  } finally {
    holder.kill();
  }
  await exited;
  await dashboard.getByRole("button", { name: "Refresh" }).first().click();
  const group = dashboard.getByRole("region", { name: "Leftover checkouts" });
  await expect(group.getByRole("listitem", { name: "Leftover attempt-in-use" })).toBeVisible();
  await expect(group.getByRole("button", { name: "Preview removing attempt-in-use" })).toBeVisible();
  expect(existsSync(join(busy, "build.log"))).toBe(true);
});

test("a root that cannot be read is never reported as nothing left over", async ({ dashboard, daemon }) => {
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "leftover-checkouts", enabled: true },
  })).ok()).toBe(true);
  const checks = join(daemon.home, "check-worktrees");
  mkdirSync(checks, { recursive: true });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Leftover checkouts" });
  await expect(group.getByText(/Nothing left over/)).toBeVisible();

  chmodSync(checks, 0o000);
  try {
    await dashboard.getByRole("button", { name: "Refresh" }).first().click();
    await expect(group.getByText("The check worktrees folder could not be read, so leftovers in it are not listed.")).toBeVisible();
    await expect(group.getByText(/Nothing left over/)).toHaveCount(0);

    await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
    await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
    const categories = dashboard.getByRole("table", { name: "What is in the state directory" });
    await expect(categories.getByRole("row", { name: /Disposable and check worktrees/ })).toContainText("Not fully listed");
  } finally {
    chmodSync(checks, 0o755);
  }
});
