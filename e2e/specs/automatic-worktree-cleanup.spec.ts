import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, Route } from "@playwright/test";
import type { WorktreeInventory } from "../../src/shared/worktrees.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expect, test } from "../fixtures/test.ts";

test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

/**
 * Settings > Worktrees > Automatic cleanup, against the isolated daemon and real directories:
 * Dry run reports what a sweep would reclaim and moves nothing, On moves the leftovers into the
 * holding area, a held checkout restores intact, a folder changed in the last ten minutes is
 * skipped with its reason, and turning the preview off hides the group in an open window. No
 * agent is launched, so no model tokens are spent.
 */

const EVIDENCE = artifactsDir("automatic-worktree-cleanup");
/**
 * A sweep is real work: every automatic removal re-reads owners, Git state and process occupancy
 * (a full process scan) before, during and after its move, exactly as an operator's removal does.
 */
const SWEEP_MS = 150_000;

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.getByRole("region", { name: "Automatic cleanup" }).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/automatic-worktree-cleanup/${name}.png`);
}

/** The viewport around `target`: for a region taller than the window, where a region shot would stitch. */
async function shootAround(page: Page, target: import("@playwright/test").Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/automatic-worktree-cleanup/${name}.png`);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
}

function settle(path: string): void {
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(path, hourAgo, hourAgo);
}

test("sweep modes save independently of the task worktree retention switch", async ({ dashboard, daemon }) => {
  withDaemonDb(daemon, db => {
    db.prepare("INSERT INTO app_config (key, value) VALUES ('worktrees', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ automaticCleanup: { mode: "on", holdDays: 9, pauseRetention: true } }));
  });
  await dashboard.setViewportSize({ width: 1440, height: 1100 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const cleanup = dashboard.getByRole("region", { name: "Automatic cleanup" });
  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const mode = cleanup.getByLabel("Mode", { exact: true });
  const pause = retention.getByRole("switch", { name: "Pause task worktree retention" });
  const config = async () => ((await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees/config`)).json()) as
    { config: WorktreeInventory["config"] }).config.automaticCleanup;

  await expect(mode).toHaveValue("on");
  await expect(pause).not.toBeChecked();
  await expect(pause).toHaveAccessibleDescription(/Pause or resume automatic task worktree returns/);
  await expect(cleanup.getByRole("spinbutton", { name: "Keep removed leftovers (days)" })).toHaveValue("9");
  expect(await config()).toEqual({ mode: "on", holdDays: 9, pauseRetention: false });
  await shootAround(dashboard, retention, "legacy-on-retention-upgrade");
  await mode.selectOption("dry-run");
  await expect(mode).toHaveValue("dry-run");
  await expect(pause).not.toBeChecked();
  expect(await config()).toMatchObject({ mode: "dry-run", pauseRetention: false });
  await shootAround(dashboard, retention, "saved-dry-run-retention-running");
  await mode.selectOption("off");
  await expect(mode).toHaveValue("off");
  await expect(cleanup.getByRole("button", { name: "Run now" })).toBeDisabled();
  expect(await config()).toMatchObject({ mode: "off", pauseRetention: false });

  await pause.check();
  await expect(pause).toBeChecked();
  await expect.poll(config).toMatchObject({ mode: "off", pauseRetention: true });
  await shootAround(dashboard, retention, "saved-off-retention-paused");
  await mode.selectOption("on");
  await expect(mode).toHaveValue("on");
  await expect(pause).toBeChecked();
  expect(await config()).toMatchObject({ mode: "on", pauseRetention: true });
  await dashboard.reload();
  await expect(pause).toBeChecked();
  await expect(mode).toHaveValue("on");
  await expect(retention.getByRole("spinbutton", { name: "Retention window (days)" }))
    .toHaveAccessibleDescription(/rechecks ownership, Git activity and process use/);
  await shootAround(dashboard, retention, "independent-retention-switch");
  await pause.uncheck();
  await expect(pause).not.toBeChecked();
  await expect.poll(config).toMatchObject({ mode: "on", pauseRetention: false });
});

test("a refused retention switch save restores the saved state and can be retried", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 1100 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const pause = retention.getByRole("switch", { name: "Pause task worktree retention" });
  const error = dashboard.getByText("That policy change did not stick: the retention pause was refused", { exact: true });
  const url = `${daemon.baseURL}/api/worktrees/config`;
  const config = async () => ((await (await dashboard.request.get(url)).json()) as
    { config: WorktreeInventory["config"] }).config.automaticCleanup;

  await expect(pause).not.toBeChecked();
  expect(await config()).toMatchObject({ mode: "on", pauseRetention: false });
  const refusePause = async (route: Route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    expect(route.request().postDataJSON()).toEqual({ automaticCleanup: { pauseRetention: true } });
    await route.fulfill({ status: 400, json: { error: "the retention pause was refused" } });
  };

  await dashboard.route(url, refusePause);
  await pause.click();
  await expect(error).toBeVisible();
  await expect(pause).not.toBeChecked();
  await expect(pause).toBeEnabled();
  expect(await config()).toMatchObject({ mode: "on", pauseRetention: false });
  await shootAround(dashboard, retention, "retention-switch-save-refused");

  await dashboard.unroute(url, refusePause);
  await pause.click();
  await expect(pause).toBeChecked();
  await expect.poll(config).toMatchObject({ mode: "on", pauseRetention: true });
  await expect(error).toHaveCount(0);
  await expect(pause).toBeEnabled();
});

test("retention warns about pool resets when the automatic worktree cleanup flag is disabled", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 1100 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const windowField = retention.getByRole("spinbutton", { name: "Retention window (days)" });
  const warning = retention.getByText(/retention can archive local edits and non-ignored untracked files/);
  const setCleanupFlag = (enabled: boolean) => dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "automatic-worktree-cleanup", enabled },
  });

  await expect(windowField).toHaveAccessibleDescription(/rechecks ownership, Git activity and process use/);
  await expect(warning).toHaveCount(0);
  expect((await setCleanupFlag(false)).ok()).toBe(true);
  await expect(warning).toBeVisible();
  await expect(windowField).toHaveAccessibleDescription(/reset the pooled checkout.*clears that work from the checkout.*keeps unpushed commits on their branch/);
  await shootAround(dashboard, retention, "retention-window-warning-flag-disabled");

  expect((await setCleanupFlag(true)).ok()).toBe(true);
  await expect(windowField).toHaveAccessibleDescription(/rechecks ownership, Git activity and process use/);
  await expect(warning).toHaveCount(0);
});

test("automatic cleanup reports in Dry run, holds leftovers when On, restores one, and hides when disabled", async ({ dashboard, daemon }) => {
  test.setTimeout(6 * 60_000);
  // A native pool makes the seeded repository one Mission Control knows about.
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "sweep fixture pool" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { leaseId: string };
  expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } })).ok()).toBe(true);
  const inventory = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const pool = inventory.repositories.find((repo) => repo.root === daemon.repo || repo.name === "demo-repo")!;

  // What a crashed check, a re-clone and a hand-deleted checkout leave behind.
  const tasksRoot = join(daemon.home, "worktrees");
  mkdirSync(tasksRoot, { recursive: true });
  const orphanOf = (name: string): string => {
    const path = join(tasksRoot, name);
    git(daemon.repo, "worktree", "add", "--detach", path);
    rmSync(join(git(daemon.repo, "rev-parse", "--absolute-git-dir"), "worktrees", name), { recursive: true });
    return path;
  };
  // A clean orphan is reclaimed; one holding a file no commit has is uncommitted work, left alone.
  const orphan = orphanOf("task-reclone");
  settle(orphan);
  const unfinished = orphanOf("task-unfinished");
  writeFileSync(join(unfinished, "notes.md"), "unfinished thoughts\n");
  settle(unfinished);
  const residue = join(daemon.home, "check-worktrees", "attempt-crashed");
  mkdirSync(join(residue, "observability"), { recursive: true });
  settle(residue);
  // A finished check's worktree Git still registers, clean and at a commit main already has.
  const registeredCheck = join(daemon.home, "check-worktrees", "attempt-registered");
  git(daemon.repo, "worktree", "add", "--detach", registeredCheck);
  settle(registeredCheck);
  const fresh = join(daemon.home, "check-worktrees", "attempt-running");
  mkdirSync(fresh, { recursive: true });
  const gone = join(daemon.home, "elsewhere", "deleted-by-hand");
  git(daemon.repo, "worktree", "add", "--detach", gone);
  rmSync(join(daemon.home, "elsewhere"), { recursive: true });
  const emptyOrdinal = join(pool.poolPath, "99");
  mkdirSync(emptyOrdinal);
  const before = [orphan, unfinished, residue, registeredCheck, fresh, emptyOrdinal].map(existsSync);

  // Tall enough that the whole group fits the settings pane, so each frame shows every row.
  await dashboard.setViewportSize({ width: 1280, height: 2000 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Automatic cleanup" });
  await expect(group.getByRole("heading", { name: "Automatic cleanup" })).toBeVisible();
  // The one removal that bypasses the holding area is named where the panel promises the rest.
  await expect(group.getByText(/What is removed is held below first, except an empty pool folder, which holds nothing to restore\./)).toBeVisible();
  const mode = group.getByLabel("Mode");
  await expect(mode).toHaveValue("on");

  // Dry run runs every sweep proof and moves nothing.
  await mode.selectOption("dry-run");
  await expect(mode).toHaveValue("dry-run");
  await expect(group.getByText(/moving and settling nothing\./)).toBeVisible();
  await group.getByRole("button", { name: "Run now" }).click();
  const status = group.getByRole("status");
  await expect(status).toContainText("Dry run: nothing was removed", { timeout: SWEEP_MS });
  await expect(status).toContainText("would reclaim 5");
  const tally = group.getByLabel("What the last sweep would reclaim");
  await expect(tally).toContainText(/Leftover folders and registrations\s*3 ·/);
  await expect(tally).toContainText(/Check worktrees\s*2 ·/);
  await expect(tally).toContainText(/Finished task checkouts\s*0 · 0 B/);
  await expect(status).toContainText(/would reclaim 5 \(\d+(\.\d)? KiB\)/);
  const skipped = group.getByRole("list", { name: "Skipped by the last sweep" });
  await expect(skipped).toContainText(/changed in the last ten minutes/i);
  const unfinishedSkip = skipped.getByRole("listitem").filter({ hasText: "files no commit holds" });
  await expect(unfinishedSkip).toContainText("needs you");
  await expect(group.getByText(/Holding area: 0 held/)).toBeVisible();
  expect([orphan, unfinished, residue, registeredCheck, fresh, emptyOrdinal].map(existsSync)).toEqual(before);
  await shoot(dashboard, "01-dry-run");

  // On: the same four are reclaimed, the folders into the holding area.
  await mode.selectOption("on");
  await group.getByRole("button", { name: "Run now" }).click();
  await expect(status).toContainText("reclaimed 5", { timeout: SWEEP_MS });
  await expect(status).not.toContainText("Dry run");
  const held = group.getByRole("list", { name: "Held checkouts and leftovers" });
  await expect(held.getByRole("listitem", { name: `Held ${orphan}` })).toContainText("Leftover folders and registrations");
  await expect(held.getByRole("listitem", { name: `Held ${orphan}` })).toContainText("purged in 3 days");
  await expect(group.getByText(/Holding area: 4 held/)).toBeVisible();
  await expect(held.getByRole("listitem", { name: `Held ${registeredCheck}` })).toContainText("checkout");
  expect(existsSync(registeredCheck)).toBe(false);
  expect(git(daemon.repo, "worktree", "list", "--porcelain")).toMatch(/worktree-holding\/[^/\n]+\/content/);
  expect(existsSync(orphan)).toBe(false);
  expect(readFileSync(join(unfinished, "notes.md"), "utf8")).toBe("unfinished thoughts\n");
  expect(existsSync(residue)).toBe(false);
  expect(existsSync(emptyOrdinal)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(readdirSync(join(daemon.home, "worktree-holding")).length).toBe(4);
  const after = [orphan, unfinished, residue, registeredCheck, fresh, emptyOrdinal].map(existsSync);
  console.log(`COUNTS leftovers on disk before=${before.filter(Boolean).length} after=${after.filter(Boolean).length} held=4 (clean orphan, residue, registered check worktree, dead registration) removed=1 (empty pool folder) skipped=2 (uncommitted work, changed in the last ten minutes)`);
  await shoot(dashboard, "02-on");

  // A wrong decision is recoverable: Restore puts the checkout back whole.
  await held.getByRole("button", { name: `Restore ${orphan}` }).click();
  await expect(held.getByRole("listitem", { name: `Held ${orphan}` })).toHaveCount(0, { timeout: SWEEP_MS });
  await expect(group.getByText(/Holding area: 3 held/)).toBeVisible();
  expect(existsSync(join(orphan, ".git"))).toBe(true);
  await shoot(dashboard, "03-restored");

  // A sweep's own summary never schedules another: the count holds still while nothing happens.
  const sweeps = async () => ((await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json()) as WorktreeInventory)
    .automaticCleanup!.day.sweeps;
  const settled = await sweeps();
  await dashboard.waitForTimeout(8_000);
  expect(await sweeps()).toBe(settled);

  // The holding period is a setting, saved like the retention window.
  const hold = group.getByLabel("Keep removed leftovers (days)");
  await hold.fill("7");
  await group.getByRole("button", { name: "Save holding period" }).click();
  await expect(hold).toHaveValue("7");
  await expect(group.getByText(/each purged 7 days after/)).toBeVisible();

  // A save the daemon refuses is reported in this section, not only in the page's error line.
  await dashboard.route("**/api/worktrees/config", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "the holding period was refused" }) });
  }, { times: 1 });
  await hold.fill("9");
  await group.getByRole("button", { name: "Save holding period" }).click();
  await expect(group.getByRole("alert")).toContainText("the holding period was refused");
  await expect(group.getByText(/each purged 7 days after/)).toBeVisible();

  // Off the preview, the group leaves the open window and its routes answer 404.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "automatic-worktree-cleanup", enabled: false },
  })).ok()).toBe(true);
  await expect(group).toHaveCount(0);
  await expect(dashboard.getByRole("switch", { name: "Pause task worktree retention" })).toHaveCount(0);
  expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/automatic-cleanup/run`, { data: {} })).status()).toBe(404);
  expect(existsSync(join(orphan, ".git"))).toBe(true);
});

test("a holding area larger than one page shows the rest on request, and its oldest entry restores", async ({ dashboard, daemon }) => {
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "automatic-worktree-cleanup", enabled: true },
  })).ok()).toBe(true);
  // 53 held folders, more than the 50 the view carries, written as the holding area writes them.
  const holdingRoot = join(daemon.home, "worktree-holding");
  const leftRoot = join(daemon.home, "worktrees");
  mkdirSync(leftRoot, { recursive: true });
  const now = Date.now();
  const total = 53;
  const originals: string[] = [];
  for (let i = 0; i < total; i += 1) {
    const heldAt = now - (total - i) * 60_000;
    const id = `${heldAt}-${(0xa0000000 + i).toString(16)}`;
    const originalPath = join(leftRoot, `held-${String(i).padStart(2, "0")}`);
    originals.push(originalPath);
    mkdirSync(join(holdingRoot, id, "content"), { recursive: true });
    writeFileSync(join(holdingRoot, id, "content", "notes.md"), `held ${i}\n`);
    writeFileSync(join(holdingRoot, id, "manifest.json"), JSON.stringify({
      version: 1, id, kind: "folder", class: "leftover", originalPath, source: originalPath, repoRoot: null,
      heldAt, purgeAt: heldAt + 3 * 86_400_000, bytes: 4096, state: "held",
    }));
  }
  const oldest = originals[0]!;

  await dashboard.setViewportSize({ width: 1280, height: 2000 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Automatic cleanup" });
  await expect(group.getByText(/Holding area: 53 held/)).toBeVisible();
  const held = group.getByRole("list", { name: "Held checkouts and leftovers" });
  await expect(held.getByRole("listitem")).toHaveCount(50);
  await expect(group.getByText("Showing 50 of 53, newest first.")).toBeVisible();
  await expect(held.getByRole("listitem", { name: `Held ${oldest}` })).toHaveCount(0);
  const more = group.getByRole("button", { name: "Show 3 more" });
  await dashboard.setViewportSize({ width: 1280, height: 900 });
  await shootAround(dashboard, more, "04-show-more-offered");

  await more.click();
  await expect(held.getByRole("listitem")).toHaveCount(53);
  await expect(group.getByRole("button", { name: /Show \d+ more/ })).toHaveCount(0);
  await expect(held.getByRole("listitem").last()).toHaveAccessibleName(`Held ${oldest}`);

  // The oldest entry restores, and the older entries stay shown after the refresh.
  await held.getByRole("button", { name: `Restore ${oldest}` }).click();
  await expect(held.getByRole("listitem", { name: `Held ${oldest}` })).toHaveCount(0);
  await expect(group.getByText(/Holding area: 52 held/)).toBeVisible();
  await expect(held.getByRole("listitem")).toHaveCount(52);
  await expect(held.getByRole("listitem", { name: `Held ${originals[1]}` })).toBeVisible();
  expect(readFileSync(join(oldest, "notes.md"), "utf8")).toBe("held 0\n");
  await shootAround(dashboard, held.getByRole("listitem").last(), "05-oldest-restored");

  // The route pages past the view too, and refuses an offset that is not a whole number.
  const page = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees/automatic-cleanup/held?offset=50`)).json() as
    { items: Array<{ originalPath: string }>; offset: number; total: number };
  expect(page).toMatchObject({ offset: 50, total: 52 });
  expect(page.items.map((item) => item.originalPath)).toEqual([originals[2], originals[1]]);
  expect((await dashboard.request.get(`${daemon.baseURL}/api/worktrees/automatic-cleanup/held?offset=-1`)).status()).toBe(400);
});

test("kept ignored files go when their hold ends, and older copies wait for the operator's approval", async ({ dashboard, daemon }) => {
  test.setTimeout(6 * 60_000);
  const flag = (enabled: boolean) => dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "worktree-evidence-cleanup", enabled },
  });
  const listUrl = `${daemon.baseURL}/api/worktrees/automatic-cleanup/ignored-evidence`;
  const approve = (listingFingerprint: string) => dashboard.request.post(
    `${daemon.baseURL}/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`, { data: { listingFingerprint } });
  expect((await dashboard.request.get(listUrl)).status(), "off by default").toBe(404);
  expect((await approve("0".repeat(64))).status()).toBe(404);

  // 52 copies from before copies had a manifest, one new copy past its hold, one still inside it,
  // and one whose worktree is still in the holding area.
  const day = 86_400_000;
  const now = Date.now();
  const evidence = join(daemon.home, "worktree-ignored-evidence");
  const copy = (name: string, age: number, manifest: boolean): string => {
    const createdAt = now - age * day;
    const batch = join(evidence, name, `${createdAt}-00000000-0000-4000-8000-000000000000`);
    mkdirSync(join(batch, "notes"), { recursive: true });
    writeFileSync(join(batch, "notes", "scratch.md"), `${name}\n`);
    if (manifest) writeFileSync(join(batch, ".manifest.json"), JSON.stringify({
      version: 1, createdAt, checkoutName: name, originalCheckoutPath: join(daemon.home, "worktrees", name), state: "held",
    }));
    return batch;
  };
  const older = Array.from({ length: 52 }, (_, i) => copy(`older-${String(i).padStart(2, "0")}`, 10 + i, false));
  const expired = copy("expired", 4, true);
  const recent = copy("recent", 1, true);
  const restorable = copy("restorable", 10, false);
  const heldId = `${now}-abcdef01`;
  const heldPath = join(daemon.home, "worktrees", "restorable");
  mkdirSync(join(daemon.home, "worktree-holding", heldId, "content"), { recursive: true });
  writeFileSync(join(daemon.home, "worktree-holding", heldId, "manifest.json"), JSON.stringify({
    version: 1, id: heldId, kind: "folder", class: "task-checkout", originalPath: heldPath, source: heldPath, repoRoot: null,
    heldAt: now, purgeAt: now + 3 * day, bytes: 4096, state: "held",
  }));
  expect((await flag(true)).ok()).toBe(true);

  await dashboard.setViewportSize({ width: 1280, height: 1400 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Automatic cleanup" });
  const mode = group.getByLabel("Mode");
  // The ignored-file section below it has status lines of its own.
  const status = group.getByRole("status").first();
  const waiting = group.getByRole("list", { name: "Skipped by the last sweep" }).getByRole("listitem")
    .filter({ hasText: "you must approve the list before the first purge" });
  const purged = (count: number) => group.getByText(new RegExp(`\\b${count} purged from holding`));
  const sweep = async () => {
    await group.getByRole("button", { name: "Run now" }).click();
    await expect(group.getByRole("button", { name: "Run now" })).toBeEnabled({ timeout: SWEEP_MS });
  };

  // Dry run lists the older copies as waiting and purges nothing.
  await mode.selectOption("dry-run");
  await expect(mode).toHaveValue("dry-run");
  await sweep();
  await expect(status).toContainText("Dry run: nothing was removed", { timeout: SWEEP_MS });
  await expect(waiting).toContainText("52");
  expect([...older, expired, recent, restorable].every(existsSync)).toBe(true);

  // On purges only the copy with a manifest.
  await mode.selectOption("on");
  await expect(mode).toHaveValue("on");
  await sweep();
  await expect(status).not.toContainText("Dry run", { timeout: SWEEP_MS });
  await expect(waiting).toContainText("52");
  await expect(purged(1)).toBeVisible();
  expect(existsSync(expired)).toBe(false);
  expect([...older, recent, restorable].every(existsSync)).toBe(true);
  await shootAround(dashboard, waiting, "06-older-copies-wait-for-approval");

  // Every copy, with its end date, can be read before approving. A stale list is refused.
  type Listing = { items: Array<{ id: string; purgeAt: number }>; total: number; legacyPendingApproval: boolean; listingFingerprint: string };
  const page = async (offset: number) => (await (await dashboard.request.get(`${listUrl}?offset=${offset}`)).json()) as Listing;
  const [first, second] = [await page(0), await page(50)];
  expect([first.items.length, second.items.length, first.total]).toEqual([50, 2, 52]);
  expect(first).toMatchObject({ legacyPendingApproval: true });
  expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(52);
  expect(first.items.every((item) => item.purgeAt < now)).toBe(true);
  expect((await dashboard.request.get(`${listUrl}?limit=101`)).status()).toBe(400);
  expect((await approve("not-a-fingerprint")).status()).toBe(400);
  expect((await approve("0".repeat(64))).status()).toBe(409);
  expect((await approve(first.listingFingerprint)).ok()).toBe(true);
  expect(older.every(existsSync)).toBe(true);

  await sweep();
  await expect(purged(53)).toBeVisible({ timeout: SWEEP_MS });
  await expect(waiting).toHaveCount(0);
  expect(readdirSync(evidence).sort()).toEqual(["recent", "restorable"]);
  expect(existsSync(join(restorable, "notes", "scratch.md"))).toBe(true);
  await shootAround(dashboard, purged(53), "07-approved-copies-purged");

  expect((await flag(false)).ok()).toBe(true);
  expect((await dashboard.request.get(listUrl)).status()).toBe(404);
  expect(existsSync(recent)).toBe(true);
});

/** `count` overdue copies from before manifests, oldest first, as a removal once left them. */
function seedLegacyCopies(home: string, count: number, from = 0): string[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = String(from + offset).padStart(2, "0");
    const createdAt = Date.now() - 10 * 86_400_000 + (from + offset) * 60_000;
    const path = join(home, "worktree-ignored-evidence", `finished-${index}`, `${createdAt}-00000000-0000-0000-0000-0000000000${index}`);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "output.log"), `evidence ${index}\n`);
    return path;
  });
}

/** A checkout still in the holding area, and the overdue copy that has to stay with it. */
function seedRestorableCompanion(home: string): string {
  const heldAt = Date.now() - 3_600_000;
  const id = `${heldAt}-b0000001`;
  const originalPath = join(home, "worktrees", "companion");
  mkdirSync(join(home, "worktree-holding", id, "content"), { recursive: true });
  writeFileSync(join(home, "worktree-holding", id, "content", "notes.md"), "restorable\n");
  writeFileSync(join(home, "worktree-holding", id, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "folder", class: "leftover", originalPath, source: originalPath, repoRoot: null,
    heldAt, purgeAt: heldAt + 3 * 86_400_000, bytes: 4096, state: "held",
  }));
  const copy = join(home, "worktree-ignored-evidence", "companion", `${Date.now() - 11 * 86_400_000}-00000000-0000-0000-0000-0000000000ff`);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "output.log"), "companion\n");
  return copy;
}

test("legacy ignored-file copies wait for an approval of the whole reviewed list, then drain around a restorable worktree", async ({ dashboard, daemon }) => {
  test.setTimeout(6 * 60_000);
  const legacy = seedLegacyCopies(daemon.home, 52);
  const companion = seedRestorableCompanion(daemon.home);
  const left = () => legacy.filter(existsSync).length;
  await setFeatureFlag(daemon.baseURL, "automatic-worktree-cleanup", true);

  await dashboard.setViewportSize({ width: 1280, height: 1000 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const group = dashboard.getByRole("region", { name: "Automatic cleanup" });
  await expect(group.getByLabel("Mode")).toHaveValue("on");
  const evidence = dashboard.getByRole("region", { name: "Ignored files from removed worktrees" });
  await expect(evidence).toHaveCount(0);

  // Turned on while the page is open, the listing arrives without a reload.
  await setFeatureFlag(daemon.baseURL, "worktree-evidence-cleanup", true);
  await expect(evidence.getByText(/53 copies kept .* 1 protected while the worktree can still be restored/)).toBeVisible();
  await expect(evidence.getByText(/52 copies due now, waiting for your approval\./)).toBeVisible();

  // On, a sweep deletes none of them before the approval.
  const sweep = async () => {
    const sweeps = async () => ((await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json()) as WorktreeInventory).automaticCleanup!;
    const before = (await sweeps()).last?.finishedAt ?? 0;
    await group.getByRole("button", { name: "Run now" }).click();
    await expect.poll(async () => (await sweeps()).last?.finishedAt ?? 0, { timeout: SWEEP_MS }).toBeGreaterThan(before);
  };
  await sweep();
  expect(left()).toBe(52);
  expect(existsSync(companion)).toBe(true);

  // Every copy has to be on screen before the approval is offered.
  const list = evidence.getByRole("list", { name: "Ignored-file copies due for deletion" });
  const approve = evidence.getByRole("button", { name: "Approve legacy drain" });
  await expect(list.getByRole("listitem")).toHaveCount(50);
  await expect(list.getByRole("listitem").first()).toContainText("finished-00");
  await expect(evidence.getByText("Showing 50 of 52, oldest first.")).toBeVisible();
  await expect(approve).toBeDisabled();
  await shootAround(dashboard, approve, "06-legacy-first-page");
  await evidence.getByRole("button", { name: "Show more" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(52);
  await expect(list.getByRole("listitem").last()).toContainText("finished-51");
  await expect(list).not.toContainText("companion");
  await expect(evidence.getByRole("button", { name: "Show more" })).toHaveCount(0);
  await expect(evidence.getByText(/52 legacy copies \(\d+ KiB\) were made before copies expired by themselves/)).toBeVisible();
  await expect(approve).toBeEnabled();
  await shootAround(dashboard, approve, "07-legacy-reviewed");

  // A copy that arrived since is not covered: the daemon refuses, and the list starts over.
  legacy.push(...seedLegacyCopies(daemon.home, 1, 52));
  await approve.click();
  await expect(evidence.getByRole("alert")).toHaveText("The list changed before it was approved, so nothing was approved or deleted. Review the current list again.");
  await expect(evidence.getByText("Showing 50 of 53, oldest first.")).toBeVisible();
  await expect(approve).toBeDisabled();
  expect(left()).toBe(53);
  await shootAround(dashboard, evidence.getByRole("alert"), "08-legacy-list-changed");

  await evidence.getByRole("button", { name: "Show more" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(53);
  await approve.click();
  await expect(evidence.getByText(/Approved\. 53 legacy copies .* will be deleted at the next sweep/)).toBeVisible();
  await expect(evidence.getByRole("alert")).toHaveCount(0);
  await expect(approve).toHaveCount(0);
  expect(left()).toBe(53);
  await shootAround(dashboard, evidence.getByText(/^Approved\./), "09-legacy-approved");

  await sweep();
  expect(left()).toBe(0);
  expect(readFileSync(join(companion, "output.log"), "utf8")).toBe("companion\n");
  await expect(list).toHaveCount(0);
  await expect(evidence.getByText(/1 copy kept .* 1 protected while the worktree can still be restored/)).toBeVisible();
  await shootAround(dashboard, evidence, "10-legacy-drained");

  await setFeatureFlag(daemon.baseURL, "worktree-evidence-cleanup", false);
  await expect(evidence).toHaveCount(0);
  await expect(group).toBeVisible();
  expect((await dashboard.request.get(`${daemon.baseURL}/api/worktrees/automatic-cleanup/ignored-evidence`)).status()).toBe(404);
});

test("the split view's Cleanup tab lists and approves the same copies, reached from Storage", async ({ dashboard, daemon }) => {
  test.setTimeout(4 * 60_000);
  const legacy = seedLegacyCopies(daemon.home, 51);
  for (const id of ["automatic-worktree-cleanup", "worktree-evidence-cleanup", "worktrees-split-view"]) await setFeatureFlag(daemon.baseURL, id, true);
  expect((await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, { data: { automaticCleanup: { mode: "dry-run" } } })).ok()).toBe(true);

  await dashboard.setViewportSize({ width: 1280, height: 1000 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  const removed = dashboard.getByRole("row").filter({ has: dashboard.getByRole("rowheader", { name: "Removed worktrees" }) });
  await expect(removed).toContainText("51 due in Dry run");
  await expect(removed).toContainText("51 awaiting approval");
  await removed.getByRole("button", { name: "Open Removed worktrees" }).click();
  await expect(dashboard.getByRole("tab", { name: /^Cleanup/ })).toHaveAttribute("aria-selected", "true");

  const evidence = dashboard.getByRole("region", { name: "Ignored files from removed worktrees" });
  await expect(evidence.getByText(/51 copies due now\. Preview only deletes nothing\./)).toBeVisible();
  const list = evidence.getByRole("list", { name: "Ignored-file copies due for deletion" });
  const approve = evidence.getByRole("button", { name: "Approve legacy drain" });
  await expect(list.getByRole("listitem")).toHaveCount(50);
  await expect(approve).toBeDisabled();

  // Sizes arrive after the list and refresh it, which would also ask again for a page that failed.
  await expect(list).not.toContainText("Size not measured");
  // A page that cannot be read keeps the approval back, and can be asked for again.
  await dashboard.route("**/api/worktrees/automatic-cleanup/ignored-evidence?**", (route) => route.abort(), { times: 1 });
  await evidence.getByRole("button", { name: "Show more" }).click();
  await expect(evidence.getByText("More copies could not be loaded.")).toBeVisible();
  await expect(approve).toBeDisabled();
  await evidence.getByRole("button", { name: "Try again" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(51);
  await expect(approve).toBeEnabled();
  await shootAround(dashboard, approve, "11-split-reviewed");
  await approve.click();
  await expect(evidence.getByText(/Approved\. 51 legacy copies/)).toBeVisible();

  // Approved or not, a preview deletes nothing.
  await dashboard.getByRole("button", { name: "Preview now" }).click();
  await expect(dashboard.getByText(/Last preview/)).toBeVisible({ timeout: SWEEP_MS });
  expect(legacy.every(existsSync)).toBe(true);
  expect((await dashboard.request.put(`${daemon.baseURL}/api/ui/config`, { data: { skin: "daylight" } })).ok()).toBe(true);
  await expect(dashboard.locator("html")).toHaveAttribute("data-skin", "daylight");
  await shootAround(dashboard, evidence.getByText(/^Approved\./), "12-split-approved-daylight");
});
