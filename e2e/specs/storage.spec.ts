import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { IdleCachePlan, StorageView } from "../../src/shared/storage-health.ts";
import type { WorktreeInventory } from "../../src/shared/worktrees.ts";
import { formatBytes } from "../../src/web/lib/format.ts";
import type { Page, Request } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { openFeatureFlagsAdvanced, setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { tempDir } from "../../test/temp-root.mjs";

/**
 * Settings > Storage, driven the way a person drives it.
 *
 * What only this layer proves: that the Backups band reads the daemon's real copies and config,
 * that Save reaches the route and its prune comes back to the page over `storage_health`, that
 * Back up now writes a manual copy the list then shows, and that a failed capture appears in the
 * Problems list and clears when a capture succeeds. No agent is launched, so no model tokens are
 * spent.
 */

const EVIDENCE = artifactsDir("storage");

/**
 * The e2e daemon's HOME is its state directory, so for a while after it starts listening the fake
 * agents its startup probes run create `.claude` and `.codex` there and add to `agent-records`. A
 * walk that overlaps those changes is rightly unverifiable (a root directory changed under it), so
 * there is no walk for a ledger to adopt and the page stays on "Running estimate." Start each test
 * once the state home's directory entries and directory change times have held still.
 */
async function settledStateHome(home: string, quietMs = 1_000, timeoutMs = 30_000): Promise<void> {
  const signature = () => {
    const entries = readdirSync(home, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => {
      const stat = statSync(join(home, entry.name));
      return `${entry.name}:${stat.ino}:${stat.ctimeMs}`;
    });
    return `${statSync(home).ctimeMs}|${entries.sort().join("|")}`;
  };
  const deadline = Date.now() + timeoutMs;
  let last = signature();
  let since = Date.now();
  while (Date.now() - since < quietMs) {
    if (Date.now() > deadline) throw new Error(`the state home ${home} kept changing for ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 100));
    const next = signature();
    if (next !== last) { last = next; since = Date.now(); }
  }
}

// After the dashboard has loaded: loading it starts more of those probes.
test.beforeEach(async ({daemon, dashboard}) => {
  await expect(dashboard.locator("body")).toBeVisible();
  await settledStateHome(daemon.home);
});

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/storage/${name}.png`);
}

function inheritedWalkDeadline(daemon: DaemonHandle): number {
  const baseline = withDaemonDb(daemon, db => db.prepare("SELECT baseline FROM storage_schedule WHERE handed_off=1").get()?.baseline);
  expect(typeof baseline).toBe("number");
  return Number(baseline) + 6 * 3600_000;
}

function backupRoot(daemon: DaemonHandle): string {
  return join(daemon.home, "backups", "database");
}

function copiesOnDisk(daemon: DaemonHandle, prefix: string): string[] {
  return readdirSync(backupRoot(daemon)).filter((name) => name.startsWith(`${prefix}-`));
}

/**
 * Switch the free-space floor off. Its 10 GiB default would raise a real low-space problem on
 * a machine short of disk, and these tests are about backups, not the machine running them.
 */
async function withoutFreeSpaceFloor(page: Page, daemon: DaemonHandle): Promise<void> {
  const saved = await page.request.put(`${daemon.baseURL}/api/storage/limits`, { data: { freeFloorBytes: null } });
  expect(saved.ok()).toBe(true);
}

async function setStorageLedger(page: Page, daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const saved = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "storage-ledger", enabled },
  });
  expect(saved.ok()).toBe(true);
}

async function openTab(page: Page, name: "Overview" | "Backups" | "Pool caches" | "Cleanup" | "Warnings"): Promise<void> {
  await page.getByRole("tablist", { name: "Storage views" }).getByRole("tab", { name }).click();
}

const NO_AGE_OR_SIZE_LIMIT = { scheduledMaxAgeDays: null, preMigrationMaxAgeDays: null, maxTotalBytes: null };

/** Copies an earlier daemon generation left, above today's default count of 3. */
function seedScheduledCopies(daemon: DaemonHandle, count: number): void {
  mkdirSync(backupRoot(daemon), { recursive: true });
  for (let hour = 1; hour <= count; hour += 1) {
    const stamp = `20260101T0${hour}0000000Z`;
    writeFileSync(join(backupRoot(daemon), `scheduled-${stamp}-${String(hour).padStart(32, "a")}.sqlite3`), "seeded copy");
  }
}

test("scheduled backup guidance follows Open backups and stays overdue after a manual success", async ({ dashboard, daemon }) => {
  // Seed the result of a space refusal without filling the host disk or waiting three hours.
  const now = Date.now();
  const lastSuccessAt = now - 3 * 3600_000;
  const stamp = new Date(lastSuccessAt).toISOString().replace(/[-:.]/g, "");
  const copy = join(backupRoot(daemon), `scheduled-${stamp}-${"b".repeat(32)}.sqlite3`);
  mkdirSync(backupRoot(daemon), { recursive: true });
  writeFileSync(copy, "seeded copy");
  truncateSync(copy, 50 * 1024 ** 2);
  const message = "Insufficient backup workspace for snapshot: need 104857600 bytes, 67108864 available. Backup folder holds 52428800 bytes.";
  withDaemonDb(daemon, db => {
    db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('backups.status', ?)").run(JSON.stringify({
      scheduled: {
        lastSuccessAt, lastAttemptAt: now, failingSince: now, consecutiveFailures: 1,
        lastFailure: { at: now, kind: "scheduled", message },
      },
    }));
  });
  await withoutFreeSpaceFloor(dashboard, daemon);
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  const problems = dashboard.getByRole("list", { name: "Storage problems" });
  const scheduled = dashboard.getByRole("article", { name: "Scheduled backups" });
  const overdue = "No scheduled backup has succeeded in more than 2 hours.";
  await expect(problems).toContainText(overdue);
  await expect(problems).toContainText("Free up disk space");
  await expect(problems).toContainText("100 MiB");
  await expect(problems).toContainText("64 MiB");
  await expect(problems).toContainText("50 MiB");
  await shoot(dashboard, "scheduled-space-overview");
  await problems.getByRole("button", { name: "Open backups" }).click();
  await expect(dashboard.getByText(/one at a time and protects the newest verified copy/)).toBeVisible();
  await expect(scheduled).toContainText(overdue);
  await expect(scheduled).toContainText("Free up disk space");
  await expect(scheduled).toContainText("100 MiB");
  await scheduled.scrollIntoViewIfNeeded();
  await shoot(dashboard, "scheduled-space-backups");
  const failureDetails = scheduled.getByText(/^Last failure:/);
  await expect(failureDetails).toHaveAccessibleDescription("Show or hide the last scheduled backup error");
  await failureDetails.click();
  await expect(scheduled.getByText(message)).toBeVisible();
  await dashboard.getByRole("button", { name: "Back up now" }).click();
  await expect(dashboard.getByText("Backup taken.", { exact: false })).toBeVisible();
  await expect(scheduled).toContainText(overdue);
  await expect(scheduled).not.toContainText("No failures recorded");
  await expect(scheduled).not.toContainText("Free up disk space");
  await shoot(dashboard, "scheduled-overdue");
  await openTab(dashboard, "Overview");
  await expect(problems).toContainText(overdue);
  await expect(problems).toContainText("Check");
  await problems.getByRole("button", { name: "Open backups" }).click();
  await dashboard.getByLabel("Backup interval").selectOption("3");
  await dashboard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(scheduled).toContainText("No failures recorded");
  await openTab(dashboard, "Overview");
  await expect(dashboard.getByText("No storage problems.")).toBeVisible();
});

test("Storage shows backup config, status and kept copies, saves counts that prune, and Back up now adds a manual copy", async ({
  dashboard,
  daemon,
}) => {
  seedScheduledCopies(daemon, 4);
  await withoutFreeSpaceFloor(dashboard, daemon);
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await expect(dashboard.getByRole("tab", { name: "Storage" })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByText("No storage problems.")).toBeVisible();
  await openTab(dashboard, "Backups");

  const interval = dashboard.getByLabel("Backup interval");
  const scheduledCount = dashboard.getByLabel("Scheduled copies kept");
  const preMigrationCount = dashboard.getByLabel("Pre-migration copies kept");
  await expect(interval).toHaveValue("1");
  await expect(scheduledCount).toHaveValue("3");
  await expect(preMigrationCount).toHaveValue("2");

  const copies = dashboard.getByRole("table", { name: "Kept copies, newest first" });
  const scheduledRows = copies.getByRole("row").filter({ hasText: "Scheduled" });
  const manualRows = copies.getByRole("row").filter({ hasText: "Manual" });
  await expect(scheduledRows).toHaveCount(4);
  await expect(dashboard.getByRole("article", { name: "Manual backups" })).toContainText("Last success: Never");
  await shoot(dashboard, "01-backups");

  // Save lowered counts and a longer interval: the prune lands on the page and on disk.
  await scheduledCount.fill("2");
  await interval.selectOption("6");
  await dashboard.getByRole("button", { name: "Save" }).click();
  await expect(dashboard.getByText("Backup settings saved.", { exact: false })).toBeVisible();
  await expect(scheduledRows).toHaveCount(2);
  expect(copiesOnDisk(daemon, "scheduled")).toHaveLength(2);
  const stored = await (await dashboard.request.get(`${daemon.baseURL}/api/storage`)).json() as {
    config: { scheduledCount: number; preMigrationCount: number; intervalHours: number };
  };
  expect(stored.config).toEqual({ scheduledCount: 2, preMigrationCount: 2, intervalHours: 6, ...NO_AGE_OR_SIZE_LIMIT });

  // The saved values are what a fresh load reads back.
  await dashboard.reload();
  await openTab(dashboard, "Backups");
  await expect(scheduledCount).toHaveValue("2");
  await expect(interval).toHaveValue("6");
  await expect(preMigrationCount).toHaveValue("2");

  // Back up now adds one manual copy, and a second keeps exactly one.
  const backUpNow = dashboard.getByRole("button", { name: "Back up now" });
  await backUpNow.click();
  await expect(dashboard.getByText("Backup taken.", { exact: false })).toBeVisible();
  await expect(manualRows).toHaveCount(1);
  await expect(dashboard.getByRole("article", { name: "Manual backups" })).not.toContainText("Last success: Never");
  const first = copiesOnDisk(daemon, "manual");
  expect(first).toHaveLength(1);
  await backUpNow.click();
  await expect.poll(() => copiesOnDisk(daemon, "manual").join()).not.toBe(first.join());
  await expect(manualRows).toHaveCount(1);
  await expect.poll(() => copiesOnDisk(daemon, "manual")).toHaveLength(1);
  await expect(scheduledRows).toHaveCount(2);
  await shoot(dashboard, "02-saved-and-backed-up");
});

test("Save sends only the field edited here, so a setting another window saved is not put back", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Backups");
  const interval = dashboard.getByLabel("Backup interval");
  const scheduledCount = dashboard.getByLabel("Scheduled copies kept");
  await expect(interval).toHaveValue("1");

  // Another window saves a longer interval; this page still holds the config it loaded.
  const elsewhere = await dashboard.request.put(`${daemon.baseURL}/api/storage/backups/config`, {
    data: { intervalHours: 6 },
  });
  expect(elsewhere.ok()).toBe(true);

  await scheduledCount.fill("5");
  await dashboard.getByRole("button", { name: "Save" }).click();
  await expect(dashboard.getByText("Backup settings saved.", { exact: false })).toBeVisible();
  const stored = await (await dashboard.request.get(`${daemon.baseURL}/api/storage`)).json() as {
    config: { scheduledCount: number; preMigrationCount: number; intervalHours: number };
  };
  expect(stored.config).toEqual({ scheduledCount: 5, preMigrationCount: 2, intervalHours: 6, ...NO_AGE_OR_SIZE_LIMIT });
  await expect(interval).toHaveValue("6");
});

test("a save from another window reaches this page, keeps an edit in progress, and can be set back", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Backups");
  const interval = dashboard.getByLabel("Backup interval");
  const scheduledCount = dashboard.getByLabel("Scheduled copies kept");
  await expect(interval).toHaveValue("1");
  await scheduledCount.fill("5");

  const elsewhere = await dashboard.request.put(`${daemon.baseURL}/api/storage/backups/config`, {
    data: { intervalHours: 6 },
  });
  expect(elsewhere.ok()).toBe(true);
  await expect(interval).toHaveValue("6");
  await expect(scheduledCount).toHaveValue("5");

  await interval.selectOption("1");
  await dashboard.getByRole("button", { name: "Save" }).click();
  await expect(dashboard.getByText("Backup settings saved.", { exact: false })).toBeVisible();
  const stored = await (await dashboard.request.get(`${daemon.baseURL}/api/storage`)).json() as {
    config: { scheduledCount: number; preMigrationCount: number; intervalHours: number };
  };
  expect(stored.config).toEqual({ scheduledCount: 5, preMigrationCount: 2, intervalHours: 1, ...NO_AGE_OR_SIZE_LIMIT });
});

test("a failed Back up now appears in Problems and clears on the next success", async ({ dashboard, daemon }) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await expect(dashboard.getByText("No storage problems.")).toBeVisible();
  await openTab(dashboard, "Backups");

  // A backup root the daemon refuses to write into: a symlink in place of the directory.
  const elsewhere = tempDir("mission-storage-elsewhere-");
  try {
    rmSync(backupRoot(daemon), { recursive: true, force: true });
    symlinkSync(elsewhere, backupRoot(daemon));
    await dashboard.getByRole("button", { name: "Back up now" }).click();
    await expect(dashboard.getByRole("alert").filter({ hasText: "Manual database backup failed" })).toBeVisible();
    await expect(dashboard.getByRole("article", { name: "Manual backups" })).toContainText("Last failure:");

    await openTab(dashboard, "Overview");
    const problems = dashboard.getByRole("list", { name: "Storage problems" });
    await expect(problems.getByRole("listitem")).toHaveCount(1);
    await expect(problems).toContainText("Backup failed");
    await expect(problems).toContainText("Manual database backup failed: Database backup root must be a real directory");
    await shoot(dashboard, "03-backup-failed");

    // Its link lands on the Backups tab, where Back up now lives.
    await problems.getByRole("button", { name: "Open backups" }).click();
    await expect(dashboard.getByRole("tab", { name: "Backups" })).toHaveAttribute("aria-selected", "true");
    await expect(dashboard.getByRole("button", { name: "Back up now" })).toBeInViewport();

    rmSync(backupRoot(daemon), { force: true });
    mkdirSync(backupRoot(daemon), { mode: 0o700 });
    await dashboard.getByRole("button", { name: "Back up now" }).click();
    await expect(dashboard.getByRole("article", { name: "Manual backups" })).toContainText("No failures recorded");
    await openTab(dashboard, "Overview");
    await expect(dashboard.getByText("No storage problems.")).toBeVisible();
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

/** The daemon's real connect-time snapshot, read once off its event stream. */
async function realSnapshot(daemon: DaemonHandle): Promise<Record<string, unknown>> {
  const stream = await fetch(`${daemon.baseURL}/events`);
  expect(stream.ok).toBe(true);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("SSE closed before its snapshot");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  const data = text.split("\n").find((line) => line.startsWith("data: "))!;
  return JSON.parse(data.slice(6)) as Record<string, unknown>;
}

test("with the stream down after its snapshot, Back up now still shows the copy it took", async ({
  dashboard,
  daemon,
}) => {
  // The stream delivers one real snapshot, which carries a storage aggregate, and then never
  // reconnects: no `storage_health` frame can reach this page. The panel's re-read after the
  // write is the only way it can learn about the new copy, and it must not be outranked by the
  // older stream value.
  const snapshot = await realSnapshot(daemon);
  expect(snapshot.storageHealth).toBeTruthy();
  let streams = 0;
  await dashboard.route("**/events", (route) => {
    streams += 1;
    if (streams > 1) return route.abort();
    return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(snapshot)}\n\n` });
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.reload();
  await expect(dashboard.getByRole("tab", { name: "Storage" })).toHaveAttribute("aria-selected", "true");
  await openTab(dashboard, "Backups");
  await expect(dashboard.getByText("No copies are kept yet.", { exact: false })).toBeVisible();

  await dashboard.getByRole("button", { name: "Back up now" }).click();
  await expect(dashboard.getByText("Backup taken.", { exact: false })).toBeVisible();
  const copies = dashboard.getByRole("table", { name: "Kept copies, newest first" });
  await expect(copies.getByRole("row").filter({ hasText: "Manual" })).toHaveCount(1);
  await expect(dashboard.getByRole("article", { name: "Manual backups" })).not.toContainText("Last success: Never");
  expect(streams).toBeGreaterThanOrEqual(1);
});

test("a slow first read that lands after Back up now's re-read never replaces the newer copies", async ({
  dashboard,
  daemon,
}) => {
  // With the stream down, only the route reads can change the page, so the order they land in
  // is the only thing deciding what it shows.
  const snapshot = await realSnapshot(daemon);
  // Park off the app before any route is installed. A Storage page mounted in the fixture's
  // document keeps reading `/api/storage` on its own schedule, and a reload cancels whichever
  // read the hold below caught from it: that response never reaches the page, so the stale read
  // under test never lands. Every read counted here is the fresh document's.
  await dashboard.goto("about:blank");
  let streams = 0;
  await dashboard.route("**/events", (route) => {
    streams += 1;
    if (streams > 1) return route.abort();
    return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(snapshot)}\n\n` });
  });

  const released = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<Request>();
  let reads = 0;
  await dashboard.route("**/api/storage", async (route) => {
    reads += 1;
    if (reads > 1) return route.continue();
    const stale = await route.fetch();
    holding.resolve(route.request());
    await released.promise;
    return route.fulfill({ response: stale });
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  const staleRead = await holding.promise;

  await openTab(dashboard, "Backups");
  await dashboard.getByRole("button", { name: "Back up now" }).click();
  await expect(dashboard.getByText("Backup taken.", { exact: false })).toBeVisible();
  const manualRows = dashboard.getByRole("table", { name: "Kept copies, newest first" })
    .getByRole("row").filter({ hasText: "Manual" });
  await expect(manualRows).toHaveCount(1);

  // Wait for the held read itself, not any `/api/storage` answer, and fail at once if the page
  // dropped it rather than waiting out the test timeout for a response that cannot come.
  const staleLanded = Promise.race([
    dashboard.waitForEvent("requestfinished", { predicate: (request) => request === staleRead }),
    dashboard.waitForEvent("requestfailed", { predicate: (request) => request === staleRead }).then((request) => {
      throw new Error(`The held first read never reached the page: ${request.failure()?.errorText}`);
    }),
  ]);
  // Every read the page started before the stale answer is let go: the mount read, the re-reads
  // the stream's opening causes, and Back up now's, whose newer copies are on the page above. The
  // opening causes one re-read or two (`storageConfigRevision` on open, then the tracking mode the
  // first message carries), as the browser delivers the two in one render or in two, so this
  // counts them instead of stating how many there are.
  const readsBeforeRelease = reads;
  expect(readsBeforeRelease).toBeGreaterThanOrEqual(3);
  released.resolve();
  await staleLanded;
  await dashboard.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(manualRows).toHaveCount(1);
  await expect(dashboard.getByText("No copies are kept yet.", { exact: false })).toHaveCount(0);
  // No read started after the stale answer landed, so the page above is what it left: a later read
  // could otherwise have put the newer copies back and hidden a stale answer that replaced them.
  expect(reads).toBe(readsBeforeRelease);
});

// ---- disk use, limits and warnings, and the idle-cache budget ----

const MIB = 1024 ** 2;

test("Overview acknowledges Measure now before the daemon answers and keeps the result by the button", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  const diskUse = dashboard.getByRole("region", { name: "Disk use" });
  const measure = diskUse.getByRole("button", { name: "Measure now" });
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await dashboard.route("**/api/storage/usage/measure", async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });

  try {
    await measure.click();
    await requested.promise;
    await expect(diskUse.getByText("Requesting a storage measurement.")).toBeVisible({ timeout: 3000 });
    await expect(diskUse.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await shoot(dashboard, "measure-starting");
  } finally {
    release.resolve();
  }

  await expect(diskUse.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
  const again = diskUse.getByRole("button", { name: "Measure again" });
  await expect(again).toBeEnabled();
  await expect(again).toBeInViewport();
  const categories = diskUse.getByRole("table", { name: "What is in the state directory" });
  const buttonBox = await again.boundingBox();
  const tableBox = await categories.boundingBox();
  expect(buttonBox!.y + buttonBox!.height).toBeLessThan(tableBox!.y);
  await shoot(dashboard, "measure-result");
});

test("Measure now fills Overview by category, and a free-space floor warns on the rail and the fleet until cleared", async ({
  dashboard,
  daemon,
}) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await expect(dashboard.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByText("No storage problems.")).toBeVisible();

  // The first scheduled walk is minutes away; Measure now runs one and the result streams in.
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  const categories = dashboard.getByRole("table", { name: "What is in the state directory" });
  await expect(categories).toBeVisible();
  for (const label of ["Native worktree pools", "Database backups", "Live database", "Everything else"]) {
    await expect(categories.getByRole("rowheader", { name: label })).toBeVisible();
  }
  await expect(dashboard.getByText(/Updated (just now|\d+s ago)/)).toBeVisible();
  await expect(dashboard.getByRole("img", { name: /^Volume: Mission Control/ })).toBeVisible();
  await shoot(dashboard, "04-overview");

  // A floor above any real free space: the warning starts at once, without deleting anything.
  await openTab(dashboard, "Warnings");
  const floor = dashboard.getByLabel("Free-space floor in GiB");
  await floor.fill("60000");
  await dashboard.getByRole("button", { name: "Save limits" }).click();
  await expect(dashboard.getByText("Storage limits saved. Nothing was removed.")).toBeVisible();
  await expect(dashboard.getByRole("article", { name: "Warnings now" })).toContainText("Low free space");
  await expect(dashboard.getByRole("tab", { name: /Warnings/ }).getByRole("img", { name: "A warning is standing" })).toBeVisible();
  await expect(dashboard.getByRole("tab", { name: /^Storage/ }).getByRole("img", { name: /free space is low/ })).toBeVisible();
  await shoot(dashboard, "05-warnings");

  await openTab(dashboard, "Overview");
  const problems = dashboard.getByRole("list", { name: "Storage problems" });
  await expect(problems).toContainText("Low free space");
  await expect(problems).toContainText("below your 59 TiB floor");
  // A window too short for the Cleanup tab's plan: the link still lands on Preview removal.
  const viewport = dashboard.viewportSize()!;
  await dashboard.setViewportSize({ width: viewport.width, height: 360 });
  await problems.getByRole("button", { name: "Open cleanup" }).click();
  await expect(dashboard.getByRole("tab", { name: /Cleanup/ })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByRole("button", { name: "Preview removal" })).toBeInViewport();
  await dashboard.setViewportSize(viewport);

  // The fleet carries the same warning, and Dismiss hides this occurrence.
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  const banner = dashboard.getByRole("status", { name: "Storage warning" });
  await expect(banner).toContainText("Disk space is running low.");
  await expect(banner.getByRole("link", { name: "Open Storage" })).toHaveAttribute("href", "#/settings/storage");
  await shoot(dashboard, "06-fleet-banner");
  await banner.getByRole("button", { name: "Dismiss storage warning" }).click();
  await expect(banner).toHaveCount(0);

  // Clearing the floor ends the warning everywhere.
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Warnings");
  await dashboard.getByLabel("Free-space floor in GiB").fill("");
  await dashboard.getByRole("button", { name: "Save limits" }).click();
  await expect(dashboard.getByRole("article", { name: "Warnings now" })).toContainText("None");
  await openTab(dashboard, "Overview");
  await expect(dashboard.getByText("No storage problems.")).toBeVisible();
  const stored = await (await dashboard.request.get(`${daemon.baseURL}/api/storage`)).json() as {
    health: { limits: { freeFloorBytes: number | null } };
  };
  expect(stored.health.limits.freeFloorBytes).toBeNull();
});

test("Overview names the backup space the saved limits would reclaim, and says within limits only once nothing goes", async ({
  dashboard,
  daemon,
}) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  // Five copies left above today's default count of 3, never pruned since: the saved limits
  // would delete two, so Overview must not call the backups within limits.
  seedScheduledCopies(daemon, 5);
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  const categories = dashboard.getByRole("table", { name: "What is in the state directory" });
  const backups = categories.getByRole("row").filter({ has: dashboard.getByRole("rowheader", { name: "Database backups" }) });
  await expect(backups).toContainText(/ in 2 copies/);
  await expect(backups).not.toContainText("Within limits");

  // Raising the count deletes nothing, and the same copies are now within the saved limits.
  const saved = await dashboard.request.put(`${daemon.baseURL}/api/storage/backups/config`, { data: { scheduledCount: 5 } });
  expect(saved.ok()).toBe(true);
  await expect(backups).toContainText("Within limits");
  expect(copiesOnDisk(daemon, "scheduled")).toHaveLength(5);
});

test("a save whose prune fails says the copies are still there, not that they were removed", async ({ dashboard, daemon }) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  seedScheduledCopies(daemon, 4);
  // A directory where the oldest copy's WAL sidecar would be: unlinking it fails on every
  // platform, so the prune that follows the save stops before deleting anything.
  const [oldest] = copiesOnDisk(daemon, "scheduled").sort();
  mkdirSync(join(backupRoot(daemon), `${oldest}-wal`, "held"), { recursive: true });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Backups");
  await dashboard.getByLabel("Scheduled copies kept").fill("2");
  await expect(dashboard.getByRole("list", { name: "Copies saving deletes" }).getByRole("listitem")).toHaveCount(2);

  await dashboard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dashboard.getByText(
    "Backup settings saved, but the 2 copies the new limits no longer keep could not be removed. The daemon tries again at the next backup or restart.",
  )).toBeVisible();
  await expect(dashboard.getByText("were removed", { exact: false })).toHaveCount(0);
  expect(copiesOnDisk(daemon, "scheduled").filter((name) => name.endsWith(".sqlite3"))).toHaveLength(4);
});

test("a backup size budget previews what saving deletes, then deletes exactly that, oldest first", async ({ dashboard, daemon }) => {
  // Four 200 MiB copies, sparse so the fixture costs no disk.
  mkdirSync(backupRoot(daemon), { recursive: true });
  for (let hour = 1; hour <= 4; hour += 1) {
    const path = join(backupRoot(daemon), `scheduled-20260101T0${hour}0000000Z-${String(hour).padStart(32, "a")}.sqlite3`);
    writeFileSync(path, "");
    truncateSync(path, 200 * MIB);
  }
  await dashboard.request.put(`${daemon.baseURL}/api/storage/backups/config`, { data: { scheduledCount: 4 } });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Backups");
  const alwaysKept = dashboard.getByRole("group", { name: "Always kept" });
  await expect(alwaysKept).toContainText("Newest scheduled copy");
  await expect(alwaysKept).toContainText("2 newest pre-migration copies");
  // A pre-migration count of 1 keeps only the newest, and the promise follows the count.
  const preMigrationCount = dashboard.getByLabel("Pre-migration copies kept");
  await preMigrationCount.fill("1");
  await expect(alwaysKept).toContainText("Newest pre-migration copy");
  await expect(alwaysKept).not.toContainText("2 newest pre-migration copies");
  await preMigrationCount.fill("2");
  await expect(alwaysKept).toContainText("2 newest pre-migration copies");

  // Text that is not a number never reaches Save: it would otherwise be dropped from the patch
  // and Save would report success without saving it.
  const age = dashboard.getByLabel("Scheduled maximum age in days");
  await age.fill("abc");
  await expect(dashboard.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(dashboard.getByText("ages 1 to 365 days", { exact: false })).toBeVisible();
  await age.fill("");

  await dashboard.getByLabel("Backup size budget in GiB").fill("0.5");
  const effect = dashboard.getByRole("status").filter({ hasText: "Saving deletes" });
  // The copies are sparse, so deleting them frees no disk, and the page says so rather than
  // promising their 400 MiB of file size; it names that figure as what the budget counts.
  await expect(effect).toContainText("Saving deletes 2 copies, freeing 0 B on disk.");
  await expect(effect).toContainText("Their file sizes add up to 400 MiB, which is what the size budget counts");
  await expect(effect).toContainText("Fewer copies shorten how far back you can restore.");
  // The exact copies the save deletes, named before the save, oldest first.
  const targets = dashboard.getByRole("list", { name: "Copies saving deletes" });
  await expect(targets.getByRole("listitem")).toHaveCount(2);
  await expect(targets.getByRole("listitem").nth(0)).toContainText(`scheduled-20260101T010000000Z-${"1".padStart(32, "a")}.sqlite3`);
  await expect(targets.getByRole("listitem").nth(1)).toContainText(`scheduled-20260101T020000000Z-${"2".padStart(32, "a")}.sqlite3`);
  await expect(targets).toContainText("over the size budget, oldest first");
  const keptTable = dashboard.getByRole("table", { name: "Kept copies, newest first" });
  await expect(keptTable.getByRole("columnheader", { name: "On save" })).toBeVisible();
  await expect(keptTable.getByRole("row").filter({ hasText: "Deleted" })).toHaveCount(2);
  await shoot(dashboard, "07-backup-budget");

  // A copy lands after the preview: the list shown no longer matches what the save would delete.
  const late = join(backupRoot(daemon), `scheduled-20251231T230000000Z-${"0".padStart(32, "a")}.sqlite3`);
  writeFileSync(late, "");
  truncateSync(late, 200 * MIB);
  const save = dashboard.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(dashboard.getByRole("alert").filter({ hasText: "The kept copies changed after this preview, so nothing was saved or deleted." })).toBeVisible();
  expect(readdirSync(backupRoot(daemon))).toHaveLength(5);
  // The page re-read the copies, so the list beside Save now names the late copy too.
  await expect(targets.getByRole("listitem")).toHaveCount(3);
  await expect(targets).toContainText(`scheduled-20251231T230000000Z-${"0".padStart(32, "a")}.sqlite3`);
  await shoot(dashboard, "07c-backup-stale-preview");

  await save.click();
  await expect(dashboard.getByText("Backup settings saved.", { exact: false })).toBeVisible();
  await expect.poll(() => readdirSync(backupRoot(daemon)).sort()).toEqual([
    `scheduled-20260101T030000000Z-${"3".padStart(32, "a")}.sqlite3`,
    `scheduled-20260101T040000000Z-${"4".padStart(32, "a")}.sqlite3`,
  ]);
  await expect(dashboard.getByRole("table", { name: "Kept copies, newest first" }).getByRole("row").filter({ hasText: "Scheduled" })).toHaveCount(2);
});

test("the idle-cache budget offers the least recently used idle slot, previews it in the Worktrees dialog, and removes it", async ({
  dashboard,
  daemon,
}) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  // Start in walk-only mode to exercise unmeasured idle slots and toggling the ledger on/off after removal.
  await setStorageLedger(dashboard, daemon, false);
  const config = await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, {
    data: { repositories: { [join(daemon.repo, ".git")]: { preservePaths: ["build-cache"] } } },
  });
  expect(config.ok()).toBe(true);
  const acquire = async (label: string) => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(response.status()).toBe(201);
    return await response.json() as { path: string; leaseId: string };
  };
  const idle = await acquire("warm cache to remove");
  const held = await acquire("session still working");
  // A preserved build cache keeps the warm slot large while remaining ignored for Safe prune.
  appendFileSync(join(daemon.repo, ".git", "info", "exclude"), "\nbuild-cache/\n");
  mkdirSync(join(idle.path, "build-cache"));
  writeFileSync(join(idle.path, "build-cache", "blob"), Buffer.alloc(300 * MIB, 1));
  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: idle.leaseId } });
  expect(returned.ok()).toBe(true);

  // The budget is set before anything has been measured: the first walk is minutes away.
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await openTab(dashboard, "Pool caches");
  await dashboard.getByLabel("Idle-cache budget in GiB").fill("0.25");
  await dashboard.getByLabel("Warm idle slots kept per pool").fill("0");
  await dashboard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dashboard.getByText("Storage limits saved. Nothing was removed.")).toBeVisible();

  // Unsized, the idle slot is unknown, never reported as fitting the budget.
  await openTab(dashboard, "Cleanup");
  await expect(dashboard.getByText("1 idle slot has not been measured yet,", { exact: false })).toBeVisible();
  await expect(dashboard.getByText("Nothing is offered until the unmeasured idle slots are sized.")).toBeVisible();
  await expect(dashboard.getByText("The idle caches already fit the budget.")).toHaveCount(0);
  await expect(dashboard.getByRole("button", { name: "Preview removal" })).toBeDisabled();
  await shoot(dashboard, "07b-cleanup-unmeasured");

  // Measure now, from right here; the plan is read again when the walk finishes.
  await dashboard.getByRole("button", { name: "Measure now" }).click();
  const remove = dashboard.getByRole("list", { name: "Idle slots to remove" });
  await expect(remove.getByRole("listitem")).toHaveCount(1);
  await expect(dashboard.getByText("has not been measured yet", { exact: false })).toHaveCount(0);

  const usage = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    expect(response.ok()).toBe(true);
    return ((await response.json()) as StorageView).health.usage;
  };
  const poolBytes = async () => (await usage()).categories.find(category => category.id === "pools")!.bytes;
  const beforeRemoval = await poolBytes();

  await openTab(dashboard, "Pool caches");
  await expect(dashboard.getByRole("img", { name: /Idle caches .* against a 256 MiB budget/ })).toBeVisible();
  await expect(dashboard.getByText("Removing a warm slot makes a later session slower.")).toBeVisible();
  await shoot(dashboard, "08-pool-caches");

  await openTab(dashboard, "Cleanup");
  await expect(remove.getByRole("listitem")).toHaveCount(1);
  await expect(remove).toContainText(idle.path);
  await expect(remove).not.toContainText(held.path);
  await expect(dashboard.getByRole("group", { name: "Cleanup summary" })).toContainText("1 idle slot");
  await dashboard.getByText("Never touched here").click();
  await expect(dashboard.getByText(/1 leased slot/)).toBeVisible();
  await shoot(dashboard, "09-cleanup");

  // Another window changes the budget, and the plan cannot be read again: the old plan is
  // dropped and nothing is offered, rather than slots chosen under the old budget.
  await dashboard.route("**/api/storage/pool-caches", (route) => route.fulfill({ status: 500, body: "{}" }));
  const otherWindow = await dashboard.request.put(`${daemon.baseURL}/api/storage/limits`, { data: { poolIdleBudgetBytes: 1024 ** 3 } });
  expect(otherWindow.ok()).toBe(true);
  await expect(dashboard.getByRole("alert").filter({ hasText: "could not be read from the daemon, so nothing is offered for removal" })).toBeVisible();
  await expect(dashboard.getByRole("button", { name: "Preview removal" })).toBeDisabled();
  await expect(dashboard.getByRole("list", { name: "Idle slots to remove" })).toHaveCount(0);
  // Readable again under the budget it was set back to: offered again.
  await dashboard.unroute("**/api/storage/pool-caches");
  const restored = await dashboard.request.put(`${daemon.baseURL}/api/storage/limits`, { data: { poolIdleBudgetBytes: 1024 ** 3 / 4 } });
  expect(restored.ok()).toBe(true);
  await expect(remove.getByRole("listitem")).toHaveCount(1);
  await expect(dashboard.getByRole("button", { name: "Preview removal" })).toBeEnabled();

  await dashboard.getByRole("button", { name: "Preview removal" }).click();
  const dialog = dashboard.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Remove 1 idle slot" })).toBeVisible();
  await expect(dialog).toContainText(idle.path);
  await expect(dialog).toContainText("Ignored files inside a slot are never cleaned one by one.");
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, "10-remove-dialog");

  // Another window changes the budget while this preview is open: the slots it names were chosen
  // under the old budget, so it can no longer run, and Execute stays disabled until a new preview.
  let executes = 0;
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/worktrees/actions/execute") executes += 1;
  });
  const moved = await dashboard.request.put(`${daemon.baseURL}/api/storage/limits`, { data: { poolIdleBudgetBytes: 280 * MIB } });
  expect(moved.ok()).toBe(true);
  await expect(dialog).toContainText("State changed after this preview.");
  await expect(dialog).toContainText("The cleanup plan changed while this preview was open");
  await expect(dialog.getByRole("button", { name: "Execute" })).toBeDisabled();
  expect(executes).toBe(0);
  expect(existsSync(idle.path)).toBe(true);

  // Previewed again from the current plan, which still chooses the slot under 280 MiB, it runs.
  await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await expect(dashboard.getByRole("dialog")).toHaveCount(0);
  await expect(remove.getByRole("listitem")).toHaveCount(1);
  await dashboard.getByRole("button", { name: "Preview removal" }).click();
  await expect(dialog.getByRole("heading", { name: "Remove 1 idle slot" })).toBeVisible();
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(dashboard.getByText("Removing 1 idle slot in the background.", { exact: false })).toBeVisible();
  await expect.poll(() => existsSync(idle.path), { timeout: 30_000 }).toBe(false);
  expect(existsSync(held.path)).toBe(true);
  await expect(dashboard.getByText("The idle caches already fit the budget.")).toBeVisible({ timeout: 30_000 });

  await expect.poll(poolBytes).toBeLessThan(beforeRemoval - 250 * MIB);
  const corrected = await poolBytes();
  await openTab(dashboard, "Overview");
  const poolRow = dashboard.getByRole("row").filter({hasText: "Native worktree pools"});
  for (const enabled of [true, false, true]) {
    const change = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled},
    });
    expect(change.ok()).toBe(true);
    await expect(dashboard.getByText(enabled ? /^Updated .*Last checked/ : /^Measured .*in /)).toBeVisible();
    await expect(poolRow).toContainText(formatBytes(enabled ? beforeRemoval : corrected));
    expect(await poolBytes()).toBe(enabled ? beforeRemoval : corrected);
  }
  await shoot(dashboard, "ledger-toggle-after-slot-removal");
  const saved = await usage();
  expect(saved.updatedAt).toBe(saved.measuredAt!);
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.clock.setFixedTime(new Date(saved.updatedAt! + 120_000));
  await dashboard.reload();
  const age = dashboard.getByText(/^As of 2m ago, from before the daemon restarted\./);
  await expect(age).toBeVisible();
  expect(await usage()).toMatchObject({totalBytes: saved.totalBytes, updatedAt: saved.updatedAt, measuredAt: saved.measuredAt});
  await expect(poolRow).toContainText(formatBytes(beforeRemoval));
  await age.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ledger-slot-removal-age-restored");
});

test("a desktop notification fires once per new warning occurrence, and never while switched off or denied", async ({
  dashboard,
  daemon,
}) => {
  // The browser's Notification, replaced so the page's own calls can be counted. Each page
  // gets the permission its test step needs.
  const stubNotifications = async (page: Page, permission: "granted" | "denied") => {
    // Plain script text rather than a function: a function is serialized from the test runner's
    // transpiled output, whose naming helpers do not exist in the page.
    await page.addInitScript({
      content: `(() => {
        const shown = [];
        Object.defineProperty(window, "__storageToasts", { configurable: true, value: shown });
        function RecordingNotification(title, options) {
          shown.push({ title, tag: options ? options.tag : undefined });
          this.onclick = null;
        }
        RecordingNotification.prototype.close = function () {};
        RecordingNotification.permission = ${JSON.stringify(permission)};
        RecordingNotification.requestPermission = () => Promise.resolve(${JSON.stringify(permission)});
        Object.defineProperty(window, "Notification", { configurable: true, writable: true, value: RecordingNotification });
      })();`,
    });
  };
  const toasts = (page: Page) => page.evaluate(() =>
    (window as unknown as { __storageToasts: Array<{ title: string; tag: string | undefined }> }).__storageToasts);
  const settled = async (page: Page) => {
    await expect(page.getByRole("status", { name: "Storage warning" })).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const limits = async (data: Record<string, unknown>) => {
    const saved = await dashboard.request.put(`${daemon.baseURL}/api/storage/limits`, { data });
    expect(saved.ok()).toBe(true);
  };
  const HUGE_FLOOR = 60_000 * 1024 ** 3;

  await stubNotifications(dashboard, "granted");
  await limits({ desktopNotification: true, freeFloorBytes: HUGE_FLOOR });

  // A new occurrence: exactly one notification, tagged with that occurrence's id.
  // The fixture already opened the fleet, so a reload is what loads a document with the stub.
  await dashboard.reload();
  await expect.poll(async () => (await toasts(dashboard)).length).toBe(1);
  const [first] = await toasts(dashboard);
  expect(first!.title).toBe("Disk space is running low");
  expect(first!.tag).toMatch(/^low-free-space:volume:\d+$/);

  // The same occurrence still standing: a reload notifies nothing more.
  await dashboard.reload();
  await settled(dashboard);
  expect(await toasts(dashboard)).toEqual([]);

  // Switched off, a new occurrence (the floor cleared and set again) notifies nothing.
  await limits({ desktopNotification: false, freeFloorBytes: null });
  await limits({ freeFloorBytes: HUGE_FLOOR });
  await dashboard.reload();
  await settled(dashboard);
  expect(await toasts(dashboard)).toEqual([]);

  // Switched on again, but in a browser that denied notifications: still nothing. The granted
  // page is parked first, or it would take the live update and notify before this step looks.
  await dashboard.goto("about:blank");
  await limits({ desktopNotification: true });
  const denied = await dashboard.context().newPage();
  await stubNotifications(denied, "denied");
  await denied.goto(`${daemon.baseURL}/#/fleet`);
  await settled(denied);
  expect(await toasts(denied)).toEqual([]);
  await denied.close();

  // Where it is granted, that same unnotified occurrence is now due, once.
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect.poll(async () => (await toasts(dashboard)).length).toBe(1);
  const [second] = await toasts(dashboard);
  expect(second!.tag).toMatch(/^low-free-space:volume:\d+$/);
  expect(second!.tag).not.toBe(first!.tag);

  await limits({ freeFloorBytes: null, limitBytes: 256 * MIB, warnAtPercent: 100 });
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  const history = async () => (await (await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles")).json()).reconciles.length;
  const walks = await history();
  mkdirSync(backupRoot(daemon), {recursive: true});
  const blob = join(backupRoot(daemon), "notification.tmp");
  const capture = async () => {
    await dashboard.getByRole("button", {name: "Back up now", exact: true}).click();
    await expect(dashboard.getByRole("button", {name: "Back up now", exact: true})).toBeEnabled();
  };
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await openTab(dashboard, "Backups");
  writeFileSync(blob, Buffer.alloc(256 * MIB, 1));
  await capture();
  const limitToasts = async () => (await toasts(dashboard)).filter(toast => toast.tag?.startsWith("storage-limit:"));
  await expect.poll(limitToasts).toHaveLength(1);
  const occurrence = await limitToasts();
  truncateSync(blob, 0);
  await capture();
  await expect(dashboard.getByRole("status", {name: "Storage warning"})).toContainText(/below your .* warning threshold/);
  writeFileSync(blob, Buffer.alloc(256 * MIB, 1));
  await capture();
  await settled(dashboard);
  expect(await limitToasts()).toEqual(occurrence);
  expect(await history()).toBe(walks);
});

test("Settings offers a manual check after a ledger restart with no recoverable walk start", async ({dashboard, daemon}) => {
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  expect((await dashboard.request.post(daemon.baseURL + "/api/storage/backups")).ok()).toBe(true);
  await expect(dashboard.getByText(/^Running estimate\. Updated /)).toBeVisible();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  const status = dashboard.getByText(/^Restored running estimate\. Updated /);
  await expect(status).toBeVisible();
  const history = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
  expect((await history.json()).reconciles).toHaveLength(0);
  await status.scrollIntoViewIfNeeded();
  const measure = dashboard.getByRole("button", {name: "Measure now"});
  await measure.hover();
  await expect(dashboard.locator(".tooltip")).toContainText("Checkout and backup sizes update between full checks.");
  await shoot(dashboard, "ledger-running-estimate-restored");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
});

test("a delayed walk-only read cannot undo a live preview activation", async ({dashboard, daemon}) => {
  await setStorageLedger(dashboard, daemon, false);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let activated = false;
  await dashboard.route("**/api/storage", async route => {
    if (activated) return route.continue();
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    return route.fulfill({response, headers: {...response.headers(), "x-storage-fixture": "held"}});
  });
  // Signal after the app's JSON read and its continuation have run. Network
  // headers alone can arrive while the stale body is still in transit.
  await dashboard.addInitScript(() => {
    const read = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await read.call(this);
      if (this.headers.get("x-storage-fixture") === "held") {
        requestAnimationFrame(() => requestAnimationFrame(() => performance.mark("stale-storage-read")));
      }
      return body;
    };
  });
  await dashboard.reload();
  await held.promise;
  activated = true;
  try {
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled: true},
    })).ok()).toBeTruthy();
    await expect(dashboard.getByText(/^Updated/)).toBeVisible();
    release.resolve();
    await dashboard.waitForFunction(() => performance.getEntriesByName("stale-storage-read").length > 0);
    await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  } finally {
    release.resolve();
  }
});

test("a delayed Storage read keeps the limit warning with the newer ledger total", async ({dashboard, daemon}) => {
  const api = dashboard.request;
  const url = daemon.baseURL;
  expect((await api.put(url + "/api/storage/limits", {data: {
    limitBytes: 256 * MIB, warnAtPercent: 50, freeFloorBytes: null,
  }})).ok()).toBe(true);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const before = await api.get(url + "/api/storage");
  expect(((await before.json()) as StorageView).health.problems).toEqual([]);
  await dashboard.route("**/api/storage", async route => {
    held.resolve();
    await release.promise;
    await route.fulfill({response: before});
  });
  await dashboard.goto(url + "/#/settings/storage");
  const warning = dashboard.getByRole("list", {name: "Storage problems"}).getByText("Near the storage limit");
  try {
    await held.promise;
    mkdirSync(backupRoot(daemon), {recursive: true});
    writeFileSync(join(backupRoot(daemon), "growth"), Buffer.alloc(128 * MIB, 1));
    expect((await api.post(url + "/api/storage/backups")).ok()).toBe(true);
    await expect(warning).toBeVisible();
    const health = ((await (await api.get(url + "/api/storage")).json()) as StorageView).health;
    const size = formatBytes(health.usage.totalBytes!);
    const delivered = dashboard.waitForResponse(response => response.url() === url + "/api/storage");
    release.resolve();
    await (await delivered).finished();
    // The route carries the form configuration. Its arrival makes the Backups form usable.
    await openTab(dashboard, "Backups");
    await expect(dashboard.getByLabel("Scheduled copies kept")).toBeEnabled();
    await openTab(dashboard, "Overview");
    await expect(warning).toBeVisible();
    await expect(dashboard.getByText(size, {exact: true}).first()).toBeVisible();
  } finally {
    release.resolve();
  }
});

test("a restored measurement shows its next check when walk history is unavailable", async ({dashboard, daemon}) => {
  await setStorageLedger(dashboard, daemon, false);
  withDaemonDb(daemon, db => db.exec(`
    CREATE TRIGGER reject_first_history BEFORE INSERT ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`));
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  withDaemonDb(daemon, db => db.exec("DROP TRIGGER reject_first_history"));
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/)).toBeVisible();
  const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
  const {health} = await response.json() as StorageView;
  expect(health.usage.reconcile).toBeNull();
  expect(health.usage.nextDueAt).toBe(inheritedWalkDeadline(daemon));
});

test("Storage restores the partial walk's age when a kept unit predates a clock rollback", async ({dashboard, daemon}) => {
  await daemon.shutdown();
  const adoptedAt = Date.now() - 120_000;
  const warning = "Some files could not be read, so sizes may be low.";
  withDaemonDb(daemon, db => {
    // The seeded adoption supersedes earlier bookkeeping, as a real adoption does.
    db.exec("DELETE FROM storage_ledger_update");
    // Archives kept its first measurement. Uploads was measured after the clock stepped back.
    const unit = db.prepare("INSERT INTO storage_units (key, bytes, measured_at, source) VALUES (?, ?, ?, 'reconcile')");
    unit.run("archives", 8192, adoptedAt + 60_000);
    unit.run("uploads", 3072, adoptedAt);
    db.prepare("INSERT INTO storage_ledger_adoption (singleton, started_at, finished_at, duration_ms, partial, resolved_root) VALUES (1, ?, ?, 20, ?, ?)")
      .run(adoptedAt - 20, adoptedAt, warning, daemon.home);
  });
  await daemon.restart();
  await dashboard.clock.setFixedTime(new Date(adoptedAt + 120_000));
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await expect(dashboard.getByText(/^As of 2m ago, from before the daemon restarted/)).toBeVisible();
  const {health} = await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json() as StorageView;
  expect(health.usage.categories.find(category => category.id === "archives")?.bytes).toBe(8192);
  const extra = withDaemonDb(daemon, db => Number(db.prepare("SELECT coalesce(sum(bytes),0) AS n FROM storage_units WHERE key NOT IN ('archives','uploads')").get()?.n));
  await expect(dashboard.getByLabel(`Mission Control uses ${formatBytes(8192 + 3072 + extra)}`, {exact: true})).toBeVisible();
  await expect(dashboard.getByText(warning, {exact: true})).toBeVisible();
});

test("storage ledger restores the measured total and check schedule across restart", async ({dashboard, daemon}) => {
  await setStorageLedger(dashboard, daemon, false);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const result = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  });
  expect(result.ok()).toBeTruthy();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  await dashboard.reload();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await dashboard.getByRole("button", {name: "Measure again"}).click();
    await expect.poll(async () => {
      const history = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
      const {reconciles} = await history.json();
      return reconciles.filter((walk: {finishedAt: number | null}) => walk.finishedAt !== null).length;
    }).toBe(i + 2);
  }
  await expect(dashboard.getByText(/^Updated .*Last checked against a full walk .*matched within/)).toBeVisible();
  await shoot(dashboard, "ledger-checked");
  const usage = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    expect(response.ok()).toBeTruthy();
    return (await response.json()).health.usage;
  };
  const before = await usage();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/)).toBeVisible();
  expect(await usage()).toMatchObject({ totalBytes: before.totalBytes, updatedAt: before.updatedAt, measuring: false });
  await shoot(dashboard, "ledger-restored");
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: false},
  })).ok()).toBeTruthy();
  await expect(dashboard.getByText(/^Not measured yet\. The first measurement/)).toBeVisible();
});

for (const change of ["root-file growth", "growth on a later walk", "shrinkage before du",
  "shrinkage before du while the daemon writes its database", "replacement of a measured file operand"]) {
  const rootFirst = change === "replacement of a measured file operand";
  const shrink = change.startsWith("shrinkage before du");
  // The daemon writes harness.db in place during every walk (a checkpoint after the walk's own
  // commit), which changes its ctime but not its size. Do that write deterministically.
  const databaseWrite = change.endsWith("writes its database");
  const refresh = shrink || change === "growth on a later walk";
  test(`Storage retains its ${refresh ? "newer" : "first"} walked total and age after ${change}`, async ({dashboard, daemon}) => {
    const bin = tempDir("storage-first-walk-growth-");
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", "for root do :; done",
      ...(shrink ? ['if [ -f "${0%/*}/truncate" ]; then : > "$root/growing-file"; fi'] : []),
      '/usr/bin/du "$@"',
      ...(databaseWrite ? ['if [ -f "${0%/*}/truncate" ]; then touch "$root/harness.db"; fi'] : []),
      ...(rootFirst ? [
        'test "$root" != "$STORAGE_WALK_ROOT"',
        'mv "$STORAGE_WALK_ROOT/operand" "${0%/*}/original"',
        'mkdir "$STORAGE_WALK_ROOT/operand"',
        'dd if=/dev/zero of="$STORAGE_WALK_ROOT/operand/payload" bs=1024 count=64 2>/dev/null',
      ] : shrink ? [] : ['dd if=/dev/zero bs=1024 count=256 >> "$root/growing-file" 2>/dev/null']),
    ].join("\n"), {mode: 0o755});
    await daemon.shutdown();
    writeFileSync(join(daemon.home, "growing-file"), Buffer.alloc(shrink ? 16 * MIB : 4096, 1));
    if (rootFirst) {
      mkdirSync(join(daemon.home, "archives"), {recursive: true});
      linkSync(join(daemon.home, "growing-file"), join(daemon.home, "archives", "alias"));
      writeFileSync(join(daemon.home, "operand"), Buffer.alloc(8192, 1));
    }
    await daemon.restart({PATH: [bin, process.env.PATH].join(":"), STORAGE_WALK_ROOT: daemon.home});
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled: true},
    })).ok()).toBe(true);
    const usage = async () => ((await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()) as StorageView).health.usage;
    await dashboard.goto(daemon.baseURL + "/#/settings/storage");
    await dashboard.getByRole("button", {name: "Measure now"}).click();
    if (refresh) {
      await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
      const previous = await usage();
      if (shrink) writeFileSync(join(bin, "truncate"), "");
      else writeFileSync(join(daemon.home, "new-payload"), Buffer.alloc(previous.totalBytes! + 1024 * 1024, 1));
      await dashboard.getByRole("button", {name: "Measure again"}).click();
      const total = expect.poll(async () => (await usage()).totalBytes ?? 0);
      if (shrink) await total.toBeLessThan(previous.totalBytes!);
      else await total.toBeGreaterThan(previous.totalBytes!);
      expect((await usage()).updatedAt).toBeGreaterThan(previous.updatedAt!);
    }
    await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
    const measured = await usage();
    const history = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
    const {reconciles} = await history.json();
    expect(reconciles).toHaveLength(refresh ? 2 : 1);
    expect(measured.totalBytes).toBeGreaterThan(0);
    expect(reconciles[0]).toMatchObject({outcome: "complete", walkedBytes: measured.totalBytes, detail: {adopted: false}});
    await daemon.shutdown();
    await daemon.restart();
    await dashboard.reload();
    const age = dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/);
    await expect(age).toBeVisible();
    await expect(dashboard.getByLabel(`Mission Control uses ${formatBytes(measured.totalBytes!)}`, {exact: true})).toBeVisible();
    expect(await usage()).toMatchObject({totalBytes: measured.totalBytes, measuredAt: measured.measuredAt,
      updatedAt: measured.updatedAt, categories: measured.categories, measuring: false});
    await age.scrollIntoViewIfNeeded();
    await shoot(dashboard, shrink ? "ledger-root-shrink-restored" : refresh ? "ledger-newer-aggregate-restored" : rootFirst ? "ledger-first-root-operand-restored" : "ledger-first-ambiguous-restored");
  });
}

for (const operand of ["file", "directory", "plain directory", "directory during activation", "directory before activation"] as const) {
  test(`Storage keeps an unverified first walk in history after a temporary ${operand} swap without restoring its total`, async ({dashboard, daemon}) => {
    await daemon.shutdown();
    const bin = tempDir("storage-swapped-operand-");
    mkdirSync(join(daemon.home, "links"), {recursive: true});
    const file = join(daemon.home, "swapped-file");
    writeFileSync(file, Buffer.alloc(MIB, 1));
    const activateAfter = operand === "directory before activation";
    const activateDuring = operand === "directory during activation";
    if (operand === "file" || operand === "directory") linkSync(file, join(daemon.home, "links", "alias"));
    const directory = join(daemon.home, "archives");
    if (operand !== "file") {
      mkdirSync(directory, {recursive: true});
      writeFileSync(join(directory, "payload"), Buffer.alloc(16 * MIB, 1));
    }
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", 'file="$STORAGE_WALK_ROOT/swapped-file"', 'original="${0%/*}/original"',
      ...(operand !== "file" ? [
        'dir="$STORAGE_WALK_ROOT/archives"', 'mv "$dir" "$original"', 'mkdir "$dir"',
        '/usr/bin/du "$@"', 'rmdir "$dir"', 'mv "$original" "$dir"',
      ] : [
        'mv "$file" "$original"', 'dd if=/dev/zero of="$file" bs=1024 count=1024 2>/dev/null',
        '/usr/bin/du "$@"', 'mv -f "$original" "$file"',
      ]),
      ...(activateDuring ? ['touch "${0%/*}/walked"', 'while [ -f "${0%/*}/hold" ]; do sleep 0.1; done'] : []),
    ].join("\n"), {mode: 0o755});
    await daemon.restart({PATH: [bin, process.env.PATH].join(":"), STORAGE_WALK_ROOT: daemon.home});
    const enable = async () => setStorageLedger(dashboard, daemon, true);
    if (activateDuring || activateAfter) await setStorageLedger(dashboard, daemon, false);
    if (activateDuring) writeFileSync(join(bin, "hold"), "");
    const usage = async () => ((await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()) as StorageView).health.usage;
    await dashboard.goto(daemon.baseURL + "/#/settings/storage");
    try {
      await dashboard.getByRole("button", {name: "Measure now"}).click();
      if (activateDuring) {
        await expect.poll(() => existsSync(join(bin, "walked"))).toBe(true);
        await enable();
      }
    } finally {
      if (activateDuring) rmSync(join(bin, "hold"), {force: true});
    }
    await expect.poll(async () => (await usage()).reconcile?.finishedAt ?? 0).toBeGreaterThan(0);
    if (activateAfter) {
      expect((await usage()).tracking?.mode).toBe("walk-only");
      expect((await usage()).totalBytes).toBeGreaterThan(0);
      await enable();
      await expect.poll(async () => (await usage()).measuredAt).toBeNull();
    }
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
    const [attempt] = (await response.json()).reconciles;
    expect(attempt.outcome).toBe("complete");
    expect(attempt.walkedBytes).toBeGreaterThanOrEqual(operand === "file" ? 2 * MIB : MIB);
    expect(attempt.detail.adopted).toBe(false);
    await daemon.shutdown();
    await daemon.restart();
    await dashboard.reload();
    const unmeasured = dashboard.getByText(/Measure now (?:for a full check|or wait for the next full check)\./);
    await expect(unmeasured).toBeVisible();
    if (activateDuring || activateAfter) {
      await unmeasured.scrollIntoViewIfNeeded();
      await shoot(dashboard, activateAfter ? "ledger-unverified-completed-walk-restarted" : "ledger-unverified-activation-restarted");
    }
    // A filesystem can charge blocks for empty container directories. The
    // rejected walk contributes none of its bytes or measurement time.
    const independent = withDaemonDb(daemon, db => {
      expect(db.prepare("SELECT key FROM storage_units WHERE source='reconcile'").all()).toEqual([]);
      expect(db.prepare("SELECT singleton FROM storage_retained_walk").all()).toEqual([]);
      return db.prepare("SELECT sum(bytes) AS bytes FROM storage_units").get()?.bytes ?? null;
    });
    expect(await usage()).toMatchObject({totalBytes: independent, measuredAt: null, measuring: false,
      reconcile: {startedAt: attempt.startedAt, finishedAt: attempt.finishedAt}});
  });
}

test("preview activation after root-file growth restores the displayed walk and its age", async ({dashboard, daemon}) => {
  const file = join(daemon.home, "growing-root-file");
  writeFileSync(file, Buffer.alloc(64 * 1024, 1));
  const usage = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    expect(response.ok()).toBe(true);
    return ((await response.json()) as StorageView).health.usage;
  };
  await setStorageLedger(dashboard, daemon, false);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const measured = await usage();
  const displayedTotal = dashboard.getByLabel(`Mission Control uses ${formatBytes(measured.totalBytes!)}`, {exact: true});
  await expect(displayedTotal).toBeVisible();
  appendFileSync(file, Buffer.alloc(4 * 1024 * 1024, 2));
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  await expect(displayedTotal).toBeVisible();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  const age = dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/);
  await expect(age).toBeVisible();
  await expect(displayedTotal).toBeVisible();
  expect(await usage()).toMatchObject({
    totalBytes: measured.totalBytes, categories: measured.categories,
    updatedAt: measured.measuredAt, measuredAt: measured.measuredAt, measuring: false,
  });
  await age.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ledger-root-growth-restored");
});

type SlotFixture = "independent" | "retained" | "adopted" | "linked later";
async function removeMeasuredSlot(dashboard: Page, daemon: DaemonHandle, fixture: SlotFixture) {
  const sharedSlot = fixture !== "independent";
  const linkAfterWalk = fixture === "linked later";
  const adopted = fixture === "adopted" || linkAfterWalk;
  if (!adopted) await setStorageLedger(dashboard, daemon, false);
  const nested = join(daemon.home, adopted ? "archives" : "linked-directory");
  const file = join(adopted ? nested : daemon.home, "linked-allocation");
  mkdirSync(nested, {recursive: true});
  writeFileSync(file, Buffer.alloc(sharedSlot ? 256 * 1024 : 8 * MIB, 1));

  const acquired = await dashboard.request.post(daemon.baseURL + "/api/worktrees/manual/acquire", {
    data: {repositoryPath: daemon.repo, label: "retained slot"},
  });
  expect(acquired.status()).toBe(201);
  const slot = await acquired.json();
  expect((await dashboard.request.post(daemon.baseURL + "/api/worktrees/manual/return", {
    data: {leaseId: slot.leaseId},
  })).ok()).toBe(true);
  if (sharedSlot) {
    appendFileSync(join(daemon.repo, ".git", "info", "exclude"), "\nslot-alias\nslot-cache\n");
    if (linkAfterWalk) renameSync(file, join(slot.path, "slot-alias"));
    else linkSync(file, join(slot.path, "slot-alias"));
    writeFileSync(join(slot.path, "slot-cache"), Buffer.alloc(MIB, 2));
  } else {
    linkSync(file, join(nested, "alias"));
  }
  const usage = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    expect(response.ok()).toBeTruthy();
    return (await response.json()).health.usage;
  };
  const enable = async () => setStorageLedger(dashboard, daemon, true);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(adopted ? /^Updated/ : /^Measured .*in \d+s\./)).toBeVisible();
  const before = await usage();
  if (linkAfterWalk) linkSync(join(slot.path, "slot-alias"), file);
  if (!adopted) await enable();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  if (adopted) {
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS count FROM storage_ledger_adoption").get()?.count)).toBe(1);
  } else if (sharedSlot) {
    const snapshot = withDaemonDb(daemon, db => db.prepare("SELECT measurement_json FROM storage_retained_walk").get());
    const retained = JSON.parse(String(snapshot?.measurement_json));
    const key = relative(daemon.home, dirname(slot.path));
    expect(new Map(retained.slotBytes).has(key)).toBe(true);
  }
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/)).toBeVisible();
  expect(await usage()).toMatchObject({
    totalBytes: before.totalBytes, updatedAt: before.measuredAt, measuring: false,
    reconcile: {startedAt: before.startedAt, nextDueAt: inheritedWalkDeadline(daemon)},
  });
  await dashboard.getByText(/^As of .*from before the daemon restarted/).scrollIntoViewIfNeeded();
  if (!sharedSlot) await shoot(dashboard, "ledger-hard-link-restored");

  const inventory = await (await dashboard.request.get(daemon.baseURL + "/api/worktrees")).json() as WorktreeInventory;
  const idle = inventory.repositories.flatMap(repo => repo.slots).find(entry => entry.path === slot.path)!;
  const preview = await dashboard.request.post(daemon.baseURL + "/api/worktrees/actions/preview", {
    data: {action: "destroy", target: {kind: "slot", slotId: idle.id}},
  });
  expect(preview.ok()).toBe(true);
  const executed = await dashboard.request.post(daemon.baseURL + "/api/worktrees/actions/execute", {
    data: {token: (await preview.json()).token, acknowledgements: []},
  });
  expect(executed.status()).toBe(202);
  return {before, usage, nested, file, slot};
}

for (const [fixture, title, image] of [
  ["linked later", "Storage preserves the measurement after a slot file gains an Archives link", "ledger-slot-linked-after-measurement"],
  ["adopted", "Storage preserves an adopted slot charge shared with Archives after restart", "ledger-adopted-archives-link-restored"],
  ["retained", "Storage preserves the total and age after deleting a slot with shared blocks", "ledger-shared-slot-removal-restored"],
] as const) {
  test(title, async ({dashboard, daemon}) => {
    const {before, usage, file, slot} = await removeMeasuredSlot(dashboard, daemon, fixture);
    await expect.poll(() => existsSync(slot.path)).toBe(false);
    expect(existsSync(file)).toBe(true);
    await daemon.shutdown();
    await daemon.restart();
    await dashboard.reload();
    const age = dashboard.getByText(/^As of .*from before the daemon restarted/);
    await expect(age).toBeVisible();
    expect(await usage()).toMatchObject({totalBytes: before.totalBytes, categories: before.categories,
      updatedAt: before.measuredAt, measuredAt: before.measuredAt});
    await age.scrollIntoViewIfNeeded();
    await shoot(dashboard, image);
  });
}

test("preview activation with a nested hard link restores the walk-only total and age on restart", async ({dashboard, daemon}) => {
  const {before, usage, nested, slot} = await removeMeasuredSlot(dashboard, daemon, "independent");
  await expect.poll(() => existsSync(slot.path)).toBe(false);
  const corrected = await usage();
  expect(corrected.totalBytes).toBe(before.totalBytes);
  expect(corrected.updatedAt).toBe(before.measuredAt);
  expect(corrected.measuredAt).toBe(before.measuredAt);
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.clock.setFixedTime(new Date(corrected.updatedAt + 120_000));
  await dashboard.reload();
  const restoredAge = dashboard.getByText(/^As of 2m ago, from before the daemon restarted\. Next full check/);
  await expect(restoredAge).toBeVisible();
  expect(await usage()).toMatchObject({
    totalBytes: corrected.totalBytes, updatedAt: corrected.updatedAt, measuredAt: before.measuredAt,
    reconcile: {startedAt: before.startedAt, nextDueAt: inheritedWalkDeadline(daemon)},
  });
  await restoredAge.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ledger-retained-slot-removal-restored");

  // The daemon can release WAL space on restart. Make the new file larger
  // than the entire saved fixture so the next walk must see net growth.
  writeFileSync(join(nested, "growth"), Buffer.alloc(before.totalBytes + 1024 * 1024, 1));
  await dashboard.getByRole("button", {name: "Measure again"}).click();
  await expect.poll(async () => (await usage()).measuredAt).toBeGreaterThan(before.measuredAt);
  const after = await usage();
  const history = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
  expect(history.ok()).toBeTruthy();
  const [walk] = (await history.json()).reconciles;
  const delta = walk.walkedBytes - corrected.totalBytes;
  expect(delta).toBeGreaterThan(0);
  expect(walk).toMatchObject({ledgerBytes: corrected.totalBytes, driftBytes: delta, absDriftBytes: delta});
  const percentage = (100 * delta / after.totalBytes).toFixed(2);
  const comparison = dashboard.getByText(`matched within ${percentage}%`, {exact: false});
  await expect(comparison).toBeVisible();
  await comparison.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ledger-retained-total-drift");
});

test("Measure again works with the preview off after SQLite rejects deactivation and history writes", async ({dashboard, daemon}) => {
  const flag = (enabled: boolean) => dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled},
  });
  const usage = async () => (await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()).health.usage;
  expect((await flag(true)).ok()).toBeTruthy();
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated .*Last checked/)).toBeVisible();
  const before = await usage();
  mkdirSync(join(daemon.home, ".storage-walk-start")); // Reject the fallback timestamp rename as well.
  withDaemonDb(daemon, db => db.exec(`
    CREATE TRIGGER reject_schedule_clear BEFORE DELETE ON storage_schedule
      BEGIN SELECT RAISE(ABORT, 'schedule deletion rejected'); END;
    CREATE TRIGGER reject_history BEFORE INSERT ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history insert rejected'); END`));
  try {
    expect((await flag(false)).ok()).toBeTruthy();
    await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
    writeFileSync(join(daemon.home, "walk-only-growth"), Buffer.alloc(2 * MIB, 1));
    await dashboard.getByRole("button", {name: "Measure again"}).click();
    await expect.poll(async () => (await usage()).measuredAt).toBeGreaterThan(before.measuredAt);
    const after = await usage();
    expect(after.tracking.mode).toBe("walk-only");
    expect(after.totalBytes).toBeGreaterThan(before.totalBytes);
    expect(after.error).toBeNull();
    await shoot(dashboard, "ledger-deactivation-write-rejected");
    await daemon.crash();
    const earliestBoot = Date.now();
    await daemon.restart();
    expect((await flag(true)).ok()).toBeTruthy();
    await dashboard.reload();
    const status = dashboard.getByText(/^As of .*from before the daemon restarted\. Next full check/);
    await expect(status).toBeVisible();
    const restored = await usage();
    expect(restored).toMatchObject({totalBytes: before.totalBytes, updatedAt: before.updatedAt,
      measuredAt: before.measuredAt, measuring: false});
    const interval = 6 * 3600_000;
    expect(restored.reconcile.nextDueAt).toBeGreaterThanOrEqual(earliestBoot + interval);
    expect(restored.reconcile.nextDueAt).toBeLessThanOrEqual(Date.now() + interval);
    await status.scrollIntoViewIfNeeded();
    await shoot(dashboard, "ledger-abrupt-deactivation-restored");
  } finally {
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER reject_schedule_clear; DROP TRIGGER reject_history"));
  }
});

for (const traversal of ["plain", "root-files-first", "transient-alias"] as const) {
  test(`Storage keeps its saved figures across restart when a root file gains an alias during a ${traversal} ledger walk`, async ({dashboard, daemon}) => {
    const bin = tempDir("storage-new-alias-");
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -e",
      'if [ -f "${0%/*}/link" ]; then',
      traversal !== "root-files-first" ? '  ln "$STORAGE_TEST_ROOT/shared-file" "$STORAGE_TEST_ROOT/archives/alias"' :
        '  ln "$STORAGE_TEST_ROOT/archives/alias" "$STORAGE_TEST_ROOT/new-root-file"',
      ...(traversal === "transient-alias" ? [
        // Force the legal ordering in which du charges the shared blocks to Archives.
        '  archives="$STORAGE_TEST_ROOT/archives"',
        '  kib=$(/usr/bin/du -sk "$archives" | cut -f1)',
        '  /usr/bin/du "$@" > "${0%/*}/listing"',
        '  unlink "$archives/alias"',
        `  awk -F '\t' -v dir="$archives" -v kib="$kib" '$2 == dir {print kib "\t" dir; next} {print}' "\${0%/*}/listing"`,
        '  exit 0',
      ] : []),
      "fi",
      'exec /usr/bin/du "$@"',
    ].join("\n"), {mode: 0o755});
    await daemon.shutdown();
    await daemon.restart({PATH: [bin, process.env.PATH].join(":"), STORAGE_TEST_ROOT: daemon.home});
    mkdirSync(join(daemon.home, "archives"), {recursive: true});
    writeFileSync(join(daemon.home, "shared-file"), Buffer.alloc(64 * 1024, 1));
    if (traversal === "root-files-first") linkSync(join(daemon.home, "shared-file"), join(daemon.home, "archives", "existing"));
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled: true},
    })).ok()).toBeTruthy();
    const usage = async () => ((await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()) as StorageView).health.usage;
    await dashboard.goto(daemon.baseURL + "/#/settings/storage");
    await dashboard.getByRole("button", {name: "Measure now"}).click();
    await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
    const before = await usage();
    if (traversal === "root-files-first") writeFileSync(join(daemon.home, "archives", "alias"), Buffer.alloc(32 * 1024, 1));
    writeFileSync(join(bin, "link"), "");
    await dashboard.getByRole("button", {name: "Measure again"}).click();
    await expect.poll(async () => (await usage()).reconcile?.finishedAt ?? 0).toBeGreaterThan(before.measuredAt!);
    expect(existsSync(join(daemon.home, traversal === "root-files-first" ? "new-root-file" : "archives/alias")))
      .toBe(traversal !== "transient-alias");
    if (traversal === "transient-alias") expect(existsSync(join(bin, "listing"))).toBe(true);
    await daemon.shutdown();
    await daemon.restart();
    await dashboard.reload();
    const restoredAge = dashboard.getByText(/^As of .*from before the daemon restarted/);
    await expect(restoredAge).toBeVisible();
    expect(await usage()).toMatchObject({totalBytes: before.totalBytes, updatedAt: before.updatedAt, categories: before.categories});
    await restoredAge.scrollIntoViewIfNeeded();
    const screenshot = {"plain": "ledger-new-alias-restored", "root-files-first": "ledger-new-root-operand-restored",
      "transient-alias": "ledger-transient-alias-restored"} as const;
    await shoot(dashboard, screenshot[traversal]);
  });
}

test("disabling the preview preserves a backup that arrived after du measured the folder", async ({dashboard, daemon}) => {
  const bin = tempDir("storage-backup-arrival-");
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh",
    '/usr/bin/du "$@" || exit $?',
    'if [ -f "${0%/*}/arrival" ]; then mv "${0%/*}/arrival" "$BACKUP_DESTINATION"; fi',
  ].join("\n"), {mode: 0o755});
  await daemon.shutdown();
  mkdirSync(backupRoot(daemon), {recursive: true});
  await daemon.restart({PATH: [bin, process.env.PATH].join(":"), BACKUP_DESTINATION: join(backupRoot(daemon), "arrived.tmp")});
  const flag = async (enabled: boolean) => {
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled},
    })).ok()).toBeTruthy();
  };
  await flag(true);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  const arrivalBytes = 2 * 1024 * 1024;
  writeFileSync(join(bin, "arrival"), Buffer.alloc(arrivalBytes, 1));
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
  const backupBytes = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    const {health} = await response.json() as StorageView;
    return health.usage.categories.find(category => category.id === "backups")!.bytes;
  };
  const walked = await backupBytes();
  const row = dashboard.getByRole("row").filter({has: dashboard.getByRole("rowheader", {name: "Database backups"})});
  await expect(row.getByRole("cell", {name: formatBytes(walked), exact: true})).toBeVisible();
  await flag(false);
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const settled = await backupBytes();
  expect(settled - walked).toBeGreaterThanOrEqual(arrivalBytes);
  await expect(row.getByRole("cell", {name: formatBytes(settled), exact: true})).toBeVisible();
});

test("disabling the preview during a hard-linked walk keeps the walk-only figures and age", async ({dashboard, daemon}) => {
  const bin = tempDir("storage-du-gate-");
  const gate = join(bin, "hold");
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh",
    'if [ -f "${0%/*}/hold" ]; then',
    '  touch "${0%/*}/started"',
    '  while [ -f "${0%/*}/hold" ]; do sleep 0.1; done',
    "fi",
    'exec /usr/bin/du "$@"',
  ].join("\n"), {mode: 0o755});
  await daemon.shutdown();
  await daemon.restart({PATH: [bin, process.env.PATH].join(":")});
  const archives = join(daemon.home, "archives");
  mkdirSync(archives, {recursive: true});
  const file = join(daemon.home, "linked-root-file");
  writeFileSync(file, Buffer.alloc(128 * 1024, 1));
  linkSync(file, join(archives, "alias"));
  const flag = async (enabled: boolean) => {
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled},
    })).ok()).toBeTruthy();
  };
  const usage = async () => (await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()).health.usage;
  await flag(false);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const before = await usage();
  await flag(true);
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  await dashboard.clock.setFixedTime(new Date(before.measuredAt + 3600_000));
  writeFileSync(gate, "");
  try {
    await dashboard.getByRole("button", {name: "Measure again"}).click();
    await expect.poll(() => existsSync(join(bin, "started"))).toBe(true);
    await expect(dashboard.getByText(/^Measuring the state directory\./)).toBeVisible();
    await expect(dashboard.getByRole("button", {name: "Measuring…"})).toBeDisabled();
    await flag(false);
  } finally { rmSync(gate, {force: true}); }
  await expect(dashboard.getByText(/^Measured 1h ago, in \d+s\./)).toBeVisible();
  await expect.poll(usage).toMatchObject({measuring: false, tracking: {mode: "walk-only"},
    totalBytes: before.totalBytes, measuredAt: before.measuredAt, categories: before.categories});
  const history = await dashboard.request.get(daemon.baseURL + "/api/storage/reconciles");
  const {reconciles} = await history.json();
  expect(reconciles).toHaveLength(2);
  expect(reconciles[0]).toMatchObject({outcome: "complete", detail: {adopted: false}});
  expect(reconciles[0].finishedAt).toBeGreaterThan(before.measuredAt);
  await shoot(dashboard, "ledger-deactivated-during-hard-link-walk");
});

test("storage ledger shows the last successful check when Measure again fails", async ({dashboard, daemon}) => {
  const bin = join(daemon.home, "walk-fixture");
  mkdirSync(bin);
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh",
    'if [ -f "${0%/*}/fail" ]; then',
    "  sleep 1",
    "  echo 'Fixture storage walk failed.' >&2",
    "  exit 1",
    "fi",
    'exec /usr/bin/du "$@"',
  ].join("\n"), {mode: 0o755});
  await daemon.shutdown();
  await daemon.restart({PATH: [bin, process.env.PATH].join(":")});
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBeTruthy();
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
  const snapshot = await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json();
  await dashboard.clock.setFixedTime(new Date(snapshot.health.usage.measuredAt + 3600_000));
  writeFileSync(join(bin, "fail"), "");
  await dashboard.getByRole("button", {name: "Measure again"}).click();
  await expect(dashboard.getByText("Fixture storage walk failed.")).toBeVisible();
  await expect(dashboard.getByText("Updated 1h ago. Last checked against a full walk 1h ago.")).toBeVisible();
  await shoot(dashboard, "ledger-failed-check");
});

test("Settings keeps the preview active and reports a rejected retained measurement", async ({dashboard, daemon}) => {
  const flag = async (enabled: boolean) => {
    const result = await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
      data: {kind: "flag", id: "storage-ledger", enabled},
    });
    expect(result.ok()).toBeTruthy();
  };
  const usage = async () => (await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()).health.usage;
  await flag(true);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  const saved = await usage();
  await flag(false);
  await expect(dashboard.getByText(/^Measured .*in \d+s\./)).toBeVisible();
  const file = join(daemon.home, "linked-allocation");
  const directory = join(daemon.home, "linked-directory");
  mkdirSync(directory);
  writeFileSync(file, Buffer.alloc(256 * 1024, 1));
  linkSync(file, join(directory, "alias"));
  await dashboard.getByRole("button", {name: "Measure again"}).click();
  await expect.poll(async () => (await usage()).measuredAt).toBeGreaterThan(saved.measuredAt);
  const latest = await usage();
  withDaemonDb(daemon, db => db.exec(`CREATE TRIGGER reject_retained BEFORE INSERT ON storage_retained_walk
    BEGIN SELECT RAISE(ABORT, 'fixture refused retained measurement'); END`));
  try {
    await flag(true);
    const error = dashboard.getByText(/Could not save the retained storage measurement: fixture refused retained measurement/);
    await expect(error).toBeVisible();
    expect(await usage()).toMatchObject({tracking: {mode: "ledger"}, totalBytes: latest.totalBytes, updatedAt: latest.measuredAt});
    await error.scrollIntoViewIfNeeded();
    await shoot(dashboard, "ledger-retained-write-rejected");
  } finally {
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER reject_retained"));
  }
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(dashboard.getByText(/^As of .*from before the daemon restarted/)).toBeVisible();
  await expect(dashboard.getByLabel(`Mission Control uses ${formatBytes(latest.totalBytes)}`, {exact: true})).toBeVisible();
  expect(await usage()).toMatchObject({totalBytes: latest.totalBytes, categories: latest.categories,
    measuredAt: latest.measuredAt, updatedAt: latest.measuredAt});
  await shoot(dashboard, "ledger-retained-retry-restored");
});

async function restartWithPacedSlotWalks(daemon: DaemonHandle, watch?: "off" | "on") {
  const bin = tempDir("ledger-du-");
  const marker = join(bin, "hold");
  writeFileSync(join(bin, "du"), `#!/bin/sh
  case "$*" in *worktree-pools/*)
    if test -f "$STORAGE_TEST_HOLD"; then touch "$STORAGE_TEST_HOLD.entered"; fi
    while test -f "$STORAGE_TEST_HOLD"; do sleep .1; done
    if test -f "$STORAGE_TEST_HOLD.fail"; then
      touch "$STORAGE_TEST_HOLD.failed"
      exit 1
    fi;;
  esac
  exec /usr/bin/du "$@"
  `, {mode: 0o755});
  await daemon.shutdown();
  await daemon.restart({PATH: [bin, process.env.PATH].join(":"), STORAGE_TEST_HOLD: marker, ...(watch ? {MISSION_STORAGE_WATCH: watch} : {}), MISSION_STORAGE_PACE_DIVISOR: "60"});
  return marker;
}

test("Settings measures a new lease and its growth in a retargeted state home without a full check", async ({dashboard, daemon}) => {
  const targets = tempDir("ledger-targets-");
  const initial = join(targets, "initial");
  const current = join(targets, "current");
  await daemon.shutdown();
  // Keep the fixture's open SQLite files and agent binaries together as its home moves.
  renameSync(daemon.home, initial);
  symlinkSync(initial, daemon.home);
  await daemon.restart({MISSION_STORAGE_PACE_DIVISOR: "60"});
  const api = dashboard.request;
  const url = daemon.baseURL;
  expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
  await dashboard.goto(url + "/#/settings/storage");
  const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles;
  const checks = await history();
  const nextLink = join(targets, "next");
  symlinkSync(current, nextLink);
  renameSync(initial, current);
  renameSync(nextLink, daemon.home);
  const poolBytes = async () => ((await (await api.get(url + "/api/storage")).json() as StorageView).health.usage
    .categories.find(category => category.id === "pools")?.bytes ?? 0);
  const before = await poolBytes();
  const response = await api.post(url + "/api/worktrees/manual/acquire", {data: {repositoryPath: daemon.repo, label: "Retargeted lease"}});
  expect(response.status()).toBe(201);
  const {path} = await response.json();
  await expect.poll(poolBytes).toBeGreaterThan(before);
  const leased = await poolBytes();
  writeFileSync(join(path, "build-output"), Buffer.alloc(16 * MIB, 1));
  await expect.poll(poolBytes).toBeGreaterThanOrEqual(leased + 16 * MIB);
  const row = dashboard.getByRole("row").filter({hasText: "Native worktree pools"});
  await expect(row).toContainText(formatBytes(await poolBytes()));
  expect(await history()).toEqual(checks);
  await shoot(dashboard, "retargeted-home-no-full-check");
});

test("Settings rejects a held full check when its state home switches to another target", async ({dashboard, daemon}) => {
  const fixture = tempDir("held-full-check-");
  const home = join(fixture, "state");
  const other = join(fixture, "other");
  const hold = join(fixture, "hold");
  const entered = join(fixture, "entered");
  mkdirSync(other);
  symlinkSync(daemon.home, home);
  writeFileSync(join(fixture, "du"), [
    "#!/bin/sh",
    'case " $* " in *" -d "*) ;; *) exec /usr/bin/du "$@" ;; esac',
    'if [ -f "$FULL_WALK_HOLD" ]; then',
    '  touch "$FULL_WALK_ENTERED"',
    '  while [ -f "$FULL_WALK_HOLD" ]; do sleep .1; done',
    "fi",
    'exec /usr/bin/du "$@"',
  ].join("\n"), {mode: 0o755});
  await daemon.shutdown();
  await daemon.restart({MISSION_HOME: home, PATH: [fixture, process.env.PATH].join(":"), FULL_WALK_HOLD: hold, FULL_WALK_ENTERED: entered});
  const api = dashboard.request;
  const url = daemon.baseURL;
  expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
  await dashboard.goto(url + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now", exact: true}).first().click();
  await expect(dashboard.getByText(/^Updated .*Last checked against a full walk/)).toBeVisible();
  const usage = async () => ((await (await api.get(url + "/api/storage")).json() as StorageView).health.usage);
  const before = await usage();
  mkdirSync(join(daemon.home, "archives"), {recursive: true});
  writeFileSync(join(daemon.home, "archives", "old-target-only"), Buffer.alloc(8 * MIB, 1));
  writeFileSync(hold, "");
  try {
    await dashboard.getByRole("button", {name: "Measure again"}).click();
    await expect.poll(() => existsSync(entered)).toBe(true);
    symlinkSync(other, join(fixture, "next"));
    renameSync(join(fixture, "next"), home);
    rmSync(hold);
    await expect(dashboard.getByText("The state directory target changed during the storage check.")).toBeVisible();
    const after = await usage();
    expect(after.measuredAt).toBe(before.measuredAt);
    expect(after.categories.find(c => c.id === "archives")).toEqual(before.categories.find(c => c.id === "archives"));
    expect(after.reconcile?.outcome).toBe("failed");
    await shoot(dashboard, "obsolete-state-home-check");
  } finally {
    rmSync(hold, {force: true});
    symlinkSync(daemon.home, join(fixture, "restore"));
    renameSync(join(fixture, "restore"), home);
  }
});

test("Settings tracks capture and pruning while a backup has two hard-linked names", async ({dashboard, daemon}) => {
  seedScheduledCopies(daemon, 2);
  const folder = backupRoot(daemon);
  const [oldest, newest] = copiesOnDisk(daemon, "scheduled").sort();
  writeFileSync(join(folder, oldest!), Buffer.alloc(3 * MIB, 1));
  writeFileSync(join(folder, newest!), Buffer.alloc(MIB, 1));
  linkSync(join(folder, newest!), join(folder, "another-name"));
  const api = dashboard.request;
  const url = daemon.baseURL;
  await dashboard.goto(url + "/#/settings/storage");
  await dashboard.getByRole("button", {name: /^Measure/}).click();
  const row = dashboard.getByRole("row").filter({hasText: "Database backups"});
  await expect(row).toContainText("4.0 MiB");
  const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles.length;
  const checks = await history();
  const backups = async () => (await (await api.get(url + "/api/storage")).json() as StorageView).health.usage.categories.find(c => c.id === "backups")!.bytes;
  const original = await backups();
  await openTab(dashboard, "Backups");
  await dashboard.getByRole("button", {name: "Back up now", exact: true}).click();
  await expect.poll(backups).toBeGreaterThan(original);
  const captured = await backups();
  await dashboard.getByLabel("Scheduled copies kept").fill("1");
  await dashboard.getByRole("button", {name: "Save", exact: true}).click();
  await expect.poll(() => existsSync(join(folder, oldest!))).toBe(false);
  await expect.poll(backups).toBeLessThan(captured);
  await openTab(dashboard, "Overview");
  await expect(row).toContainText(formatBytes(await backups()));
  expect(await history()).toBe(checks);
  await shoot(dashboard, "linked-backups-after-prune");
});

test("the daemon reports Git fallback dispatch and cancellation to Storage before the first rotation", async ({ dashboard, daemon }) => {
  // Rotation and the shallow inventory run every minute. Only lifecycle events can
  // account for both transitions in this window.
  test.setTimeout(45_000);
  const api = dashboard.request;
  const url = daemon.baseURL;
  expect((await api.put(url + "/api/worktrees/config", { data: { enabled: false } })).ok()).toBe(true);
  expect((await api.put(url + "/api/feature-flags", { data: { kind: "flag", id: "storage-ledger", enabled: true } })).ok()).toBe(true);
  await dashboard.goto(url + "/#/settings/storage");
  const worktreeBytes = async () => {
    const { health } = await (await api.get(url + "/api/storage")).json() as StorageView;
    return health.usage.categories.find(category => category.id === "worktrees")?.bytes ?? 0;
  };
  const before = await worktreeBytes();
  const title = "Report Git checkout to Storage";
  const dispatch = await api.post(url + "/api/tasks", { data: {
    repoRoot: daemon.repo, title, intent: title, kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  expect(dispatch.ok()).toBe(true);
  const { id } = await dispatch.json() as { id: string };
  await expect.poll(worktreeBytes).toBeGreaterThan(before);
  const row = dashboard.getByRole("row").filter({ hasText: "Disposable and check worktrees" });
  await expect(row).toContainText(formatBytes(await worktreeBytes()));

  expect((await api.post(url + "/api/tasks/" + id + "/cancel")).ok()).toBe(true);
  await expect.poll(worktreeBytes).toBe(before);
});

for (const retained of [false, true]) {
  test(`the ${retained ? "retained walk" : "storage ledger"} measures dispatch, leased growth and backups without a full walk`, async ({dashboard, daemon}) => {
    const marker = await restartWithPacedSlotWalks(daemon, retained ? "off" : undefined);
    const api = dashboard.request;
    const url = daemon.baseURL;
    if (retained) {
      await setStorageLedger(dashboard, daemon, false);
      const sibling = join(daemon.home, "backups", "archives");
      mkdirSync(sibling, {recursive: true});
      writeFileSync(join(sibling, "copy"), Buffer.alloc(2 * MIB, 1));
      writeFileSync(join(daemon.home, "backups", "loose"), Buffer.alloc(MIB, 1));
      const nested = join(daemon.home, "aliased-directory");
      mkdirSync(nested);
      const file = join(daemon.home, "aliased-file");
      writeFileSync(file, Buffer.alloc(MIB, 1));
      linkSync(file, join(nested, "alias"));
      await dashboard.goto(url + "/#/settings/storage");
      await dashboard.getByRole("button", {name: "Measure now"}).click();
      await expect(dashboard.getByText(/^Measured .*in /)).toBeVisible();
    }
    expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
    await dashboard.goto(url + "/#/settings/storage");
    const health = async () => (await (await api.get(url + "/api/storage")).json() as StorageView).health;
    const bytes = async (id: string) => (await health()).usage.categories.find(cat => cat.id === id)?.bytes ?? 0;
    const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles.length;
    // The walk measured with the ledger off is saved once the ledger's store exists, which the flag
    // change sets up after the PUT has already answered: wait for that save instead of reading the
    // table once and racing it.
    if (retained) await expect.poll(() => withDaemonDb(daemon, db => db.prepare("SELECT COUNT(*) AS n FROM storage_retained_walk").get()?.n)).toBe(1);
    const walks = await history();
    const backups = await bytes("backups");
    const other = await bytes("other");
    await openTab(dashboard, "Backups");
    await dashboard.getByRole("button", {name: "Back up now", exact: true}).click();
    await expect.poll(() => bytes("backups")).toBeGreaterThan(backups);
    if (retained) {
      expect(other).toBeGreaterThanOrEqual(3 * MIB);
      expect(await bytes("other")).toBe(other);
    }
    await openTab(dashboard, "Overview");
    if (retained) {
      await expect(dashboard.getByRole("row").filter({hasText: "Everything else"})).toContainText(formatBytes(other));
      await expect(dashboard.getByRole("row").filter({hasText: "Database backups"})).toContainText(formatBytes(await bytes("backups")));
      await shoot(dashboard, "retained-backup-siblings");
    }
    await expect.poll(async () => (await health()).usage.tracking?.pendingUnits).toBe(0);
    const pools = await bytes("pools");
    writeFileSync(marker, "");
    const title = "Measure leased growth";
    try {
      const dispatch = await api.post(url + "/api/tasks", {data: {
        repoRoot: daemon.repo, title, intent: title, kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
      }});
      expect(dispatch.ok()).toBe(true);
      // A live watcher can also have writes to daemon-owned folders queued behind the held slot.
      const pending = (await health()).usage.tracking?.watcher === "live"
        ? /Re-measuring [1-9]\d* checkouts?\./ : /Re-measuring 1 checkout\./;
      await expect(dashboard.getByText(pending)).toBeVisible();
      await shoot(dashboard, retained ? "retained-pending-unit" : "ledger-pending-unit");
    } finally {
      rmSync(marker, {force: true});
    }
    await expect.poll(() => bytes("pools")).toBeGreaterThan(pools);
    await expect(dashboard.getByText(/Re-measuring/)).toHaveCount(0);
    const tasks = await (await api.get(url + "/api/tasks")).json() as Array<{title: string; worktreePath: string}>;
    const slot = tasks.find(task => task.title === title)!.worktreePath;
    const before = (await health()).usage.totalBytes!;
    const limit = Math.max(256 * MIB, before + 64 * MIB);
    expect((await api.put(url + "/api/storage/limits", {data: {limitBytes: limit, warnAtPercent: 100}})).ok()).toBe(true);
    const leasedBytes = await bytes("pools");
    const growth = limit - before + 8 * MIB;
    writeFileSync(join(slot, "growth"), Buffer.alloc(growth, 1));
    await expect.poll(() => bytes("pools")).toBeGreaterThanOrEqual(leasedBytes + growth);
    await expect.poll(async () => (await health()).problems.map(problem => problem.kind)).toContain("storage-limit");
    await expect(dashboard.getByRole("row").filter({hasText: "Native worktree pools"})).toContainText(formatBytes(await bytes("pools")));
    await shoot(dashboard, retained ? "retained-rotation-warning" : "ledger-rotation-warning");
    expect((await api.put(url + "/api/storage/limits", {data: {limitBytes: limit * 2}})).ok()).toBe(true);
    const clearance = dashboard.getByRole("list", {name: "Storage problems"}).getByText(/below your .* warning threshold/);
    await expect(clearance).toBeVisible();
    await shoot(dashboard, retained ? "retained-warning-clearance" : "ledger-warning-clearance");
    await expect(clearance).toBeHidden({timeout: 15_000});
    expect(await history()).toBe(walks);
  });
}

for (const [scenario, title] of [
  ["held", "idle cache cleanup lowers the running pools size without a full walk"],
  ["failed", "an idle slot retries a failed release walk and updates the open cleanup plan"],
  ["restart", "an idle slot resumes its failed release walk after daemon restart and updates Cleanup"],
  ["interrupted", "Cleanup recovers a measured slot whose release walk was interrupted before its first result"],
] as const) {
  test(title, async ({dashboard, daemon}) => {
    const failRelease = scenario !== "held";
    const marker = await restartWithPacedSlotWalks(daemon, "off");
    const gate = failRelease && scenario !== "interrupted" ? marker + ".fail" : marker;
    if (!failRelease) writeFileSync(gate, "");
    const api = dashboard.request;
    const url = daemon.baseURL;
    expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
    const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles.length;
    const walks = await history();
    expect((await api.put(url + "/api/worktrees/config", {
      data: {repositories: {[join(daemon.repo, ".git")]: {preservePaths: ["build-cache"]}}},
    })).ok()).toBe(true);
    const acquired = await api.post(url + "/api/worktrees/manual/acquire", {data: {repositoryPath: daemon.repo, label: "cleanup fixture"}});
    expect(acquired.ok()).toBe(true);
    const {path, leaseId} = await acquired.json();
    const pendingUnits = async () => ((await (await api.get(url + "/api/storage")).json() as StorageView)
      .health.usage.tracking?.pendingUnits);
    if (failRelease) {
      const leasedBytes = async () => ((await (await api.get(url + "/api/storage/pool-caches")).json() as IdleCachePlan).untouched.leasedBytes);
      await expect.poll(leasedBytes).toBeGreaterThan(0);
      writeFileSync(gate, "");
      if (scenario !== "interrupted") await expect.poll(pendingUnits).toBe(0);
    }
    appendFileSync(join(daemon.repo, ".git", "info", "exclude"), "\nbuild-cache/\n");
    mkdirSync(join(path, "build-cache"));
    writeFileSync(join(path, "build-cache", "blob"), Buffer.alloc(270 * MIB, 1));
    if (scenario === "interrupted") rmSync(marker + ".entered", {force: true});
    expect((await api.post(url + "/api/worktrees/manual/return", {data: {leaseId}})).ok()).toBe(true);
    expect((await api.put(url + "/api/storage/limits", {data: {poolIdleBudgetBytes: 256 * MIB, poolKeepWarm: 0}})).ok()).toBe(true);
    await dashboard.goto(url + "/#/settings/storage");
    await openTab(dashboard, "Cleanup");
    const summary = dashboard.getByRole("group", {name: "Cleanup summary"});
    const preview = dashboard.getByRole("button", {name: "Preview removal"});
    try {
      if (failRelease) {
        if (scenario === "interrupted") {
          await expect.poll(() => existsSync(marker + ".entered")).toBe(true);
        } else {
          await expect.poll(() => existsSync(marker + ".failed")).toBe(true);
          await expect.poll(pendingUnits).toBe(0);
        }
        await expect(dashboard.getByText("The idle caches already fit the budget.")).toBeVisible();
        if (scenario === "restart" || scenario === "interrupted") {
          if (scenario === "interrupted") await daemon.crash();
          else await daemon.shutdown();
          await daemon.restart({PATH: [dirname(marker), process.env.PATH].join(":"), STORAGE_TEST_HOLD: marker, MISSION_STORAGE_PACE_DIVISOR: "60"});
          await dashboard.reload();
          await openTab(dashboard, "Cleanup");
          await expect(dashboard.getByText("The idle caches already fit the budget.")).toBeVisible();
        }
      } else {
        await expect(dashboard.getByText("Nothing is offered until the unmeasured idle slots are sized.")).toBeVisible();
      }
      await expect(summary).toContainText("0 idle slots");
      await expect(preview).toBeDisabled();
    } finally {
      rmSync(gate, {force: true});
    }
    await expect(preview).toBeEnabled({timeout: 30_000});
    await expect(summary).toContainText("1 idle slot");
    const poolBytes = async () => ((await (await api.get(url + "/api/storage")).json() as StorageView)
      .health.usage.categories.find(category => category.id === "pools")?.bytes ?? 0);
    const plan = await (await api.get(url + "/api/storage/pool-caches")).json() as IdleCachePlan;
    expect(plan.freesBytes).toBeGreaterThanOrEqual(270 * MIB);
    await expect(dashboard.getByRole("list", {name: "Idle slots to remove"})).toContainText(formatBytes(plan.freesBytes));
    await shoot(dashboard, {held: "running-idle-plan", failed: "idle-plan-after-retry", restart: "idle-retry-after-restart",
      interrupted: "cleanup-after-interrupted-release"}[scenario]);
    if (failRelease) {
      expect(await history()).toBe(walks);
      return;
    }
    await openTab(dashboard, "Pool caches");
    await expect(dashboard.getByText(/Oldest idle checkout measurement/)).toBeVisible();
    await openTab(dashboard, "Cleanup");
    await preview.click();
    const dialog = dashboard.getByRole("dialog");
    await expectContentClearsBorder(dialog);
    await dialog.getByRole("button", {name: "Execute"}).click();
    await expect.poll(() => existsSync(path)).toBe(false);
    await expect(dashboard.getByText("The idle caches already fit the budget.")).toBeVisible();
    await expect.poll(poolBytes).toBeLessThan(256 * MIB);
    expect(await history()).toBe(walks);
    await shoot(dashboard, "running-idle-plan-after-removal");
  });
}

test("a Phase 1 retained backup total crosses the storage warning on the first startup check", async ({dashboard, daemon}) => {
  const url = daemon.baseURL;
  expect((await dashboard.request.put(url + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  expect((await dashboard.request.put(url + "/api/storage/limits", {
    data: {limitBytes: 256 * MIB, warnAtPercent: 100, freeFloorBytes: null},
  })).ok()).toBe(true);
  await daemon.shutdown();
  const other = 254 * MIB;
  const old = {
    totalBytes: other + MIB, categories: [{id: "other", bytes: other}, {id: "backups", bytes: MIB}],
    pools: [], slotBytes: [], partial: null, measuredAt: Date.now() - 60_000, durationMs: 10,
  };
  withDaemonDb(daemon, db => db.prepare(
    "INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)",
  ).run(old.measuredAt, JSON.stringify(old)));
  mkdirSync(backupRoot(daemon), {recursive: true});
  writeFileSync(join(backupRoot(daemon), "additional-backup-data"), Buffer.alloc(4 * MIB, 1));
  await daemon.restart();
  await dashboard.goto(url + "/#/settings/storage");
  const health = async () => (await (await dashboard.request.get(url + "/api/storage")).json() as StorageView).health;
  await expect.poll(async () => (await health()).problems.map(problem => problem.kind)).toContain("storage-limit");
  const {usage} = await health();
  const backups = usage.categories.find(category => category.id === "backups")!.bytes;
  expect(backups).toBeGreaterThanOrEqual(4 * MIB);
  expect(usage.totalBytes).toBe(other + backups);
  expect(usage.measuredAt).toBe(old.measuredAt);
  await expect(dashboard.getByRole("row").filter({hasText: "Database backups"})).toContainText(formatBytes(backups));
  expect((await (await dashboard.request.get(url + "/api/storage/reconciles")).json()).reconciles).toHaveLength(0);
  await shoot(dashboard, "phase-one-retained-backup-warning");
});

test("a Phase 1 retained walk updates existing Git worktrees and the warning without a reconcile", async ({dashboard, daemon}) => {
  const api = dashboard.request;
  const url = daemon.baseURL;
  expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
  expect((await api.put(url + "/api/storage/limits", {
    data: {limitBytes: 256 * MIB, warnAtPercent: 100, freeFloorBytes: null},
  })).ok()).toBe(true);
  const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles.length;
  const checks = await history();
  await daemon.shutdown();
  const other = 253 * MIB;
  const old = {
    totalBytes: other + MIB, categories: [{id: "other", bytes: other}, {id: "worktrees", bytes: MIB}, {id: "backups", bytes: 0}],
    pools: [], slotBytes: [], partial: null, measuredAt: Date.now() - 60_000, durationMs: 10,
  };
  withDaemonDb(daemon, db => db.prepare(
    "INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)",
  ).run(old.measuredAt, JSON.stringify(old)));
  const checkout = join(daemon.home, "worktrees", "existing-task");
  mkdirSync(checkout, {recursive: true});
  writeFileSync(join(checkout, "agent-output"), Buffer.alloc(4 * MIB, 1));
  await daemon.restart({MISSION_STORAGE_PACE_DIVISOR: "60"});
  await dashboard.goto(url + "/#/settings/storage");
  const row = dashboard.getByRole("row").filter({hasText: "Disposable and check worktrees"});
  await expect(row).toContainText("4.0 MiB");
  const {health} = await (await api.get(url + "/api/storage")).json() as StorageView;
  expect(health.problems.map(problem => problem.kind)).toContain("storage-limit");
  expect(health.usage.measuredAt).toBe(old.measuredAt);
  expect(health.usage.totalBytes).toBe(health.usage.categories.reduce((sum, category) => sum + category.bytes, 0));
  expect(await history()).toBe(checks);
  await shoot(dashboard, "phase-one-upgrade-worktree-warning");
});

test("live file tracking sizes downloads, build outputs and renamed trees without a reconcile", async ({daemon, dashboard}) => {
  test.setTimeout(115_000);
  const marker = await restartWithPacedSlotWalks(daemon, "on");
  const updates = join(daemon.home, "update-downloads");
  mkdirSync(updates, {recursive: true});
  const url = daemon.baseURL;
  const api = dashboard.request;
  expect((await api.put(url + "/api/feature-flags", {data: {kind: "flag", id: "storage-ledger", enabled: true}})).ok()).toBe(true);
  await dashboard.goto(url + "/#/settings/storage");
  const health = async () => ((await (await api.get(url + "/api/storage")).json()) as StorageView).health;
  const history = async () => (await (await api.get(url + "/api/storage/reconciles")).json()).reconciles.length;
  await expect.poll(async () => (await health()).usage.tracking?.watcher).toBe("live");
  const walks = await history();
  const acquired = await api.post(url + "/api/worktrees/manual/acquire", {data: {repositoryPath: daemon.repo, label: "watched checkout"}});
  expect(acquired.ok()).toBe(true);
  const {path} = await acquired.json();
  const bytes = async (id: string) => (await health()).usage.categories.find(c => c.id === id)?.bytes ?? 0;
  const pools = await bytes("pools");
  writeFileSync(join(path, "build-output"), Buffer.alloc(18 * MIB, 1));
  await expect.poll(() => bytes("pools"), {timeout: 30_000}).toBeGreaterThanOrEqual(pools + 18 * MIB);
  const before = await bytes("updates");
  writeFileSync(join(updates, "download"), Buffer.alloc(17 * MIB, 2));
  await expect.poll(() => bytes("updates"), {timeout: 30_000}).toBeGreaterThanOrEqual(before + 17 * MIB);
  await expect(dashboard.getByRole("row").filter({hasText: "App updates"})).toContainText(formatBytes(await bytes("updates")));
  await shoot(dashboard, "live-app-download");
  const tree = tempDir("ready-build-");
  // Linux can report the children of the moved tree, while macOS can report
  // only the directory. Even the known allocation crosses the 128 MiB warning.
  const bundleBytes = 100 * MIB;
  writeFileSync(join(tree, "bundle"), Buffer.alloc(bundleBytes, 3));
  const prior = await bytes("pools");
  const limit = async (limitBytes: number) => {
    expect((await api.put(url + "/api/storage/limits", {data: {limitBytes, warnAtPercent: 50}})).ok()).toBe(true);
  };
  await limit(100 * 1024 * MIB);
  const warning = dashboard.getByText(/Mission Control may be over your .* could not be measured yet/).first();
  writeFileSync(marker, "");
  try {
    renameSync(tree, join(path, "build-tree"));
    await expect.poll(() => existsSync(marker + ".entered"), {timeout: 30_000}).toBe(true);
    // Allow a five-second worker post and the scaled three-second deadline.
    await expect(warning.waitFor({state: "visible", timeout: 10_000})).rejects.toMatchObject({name: "TimeoutError"});
    await limit(256 * MIB);
    await expect(warning).toBeVisible({timeout: 30_000});
    await expect(dashboard.getByRole("row").filter({hasText: "Native worktree pools"})).toContainText(formatBytes(prior));
    await shoot(dashboard, "live-unconfirmed-warning");
  } finally {
    rmSync(marker, {force: true});
  }
  await expect.poll(() => bytes("pools"), {timeout: 30_000}).toBeGreaterThanOrEqual(prior + bundleBytes);
  await expect(dashboard.getByText(/could not be measured yet/)).toHaveCount(0);
  expect(await history()).toBe(walks);
});

test("Storage explains timer-based checkout tracking when the platform watcher is unavailable", async ({daemon, dashboard}) => {
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  const health = async () => ((await (await dashboard.request.get(daemon.baseURL + "/api/storage")).json()) as StorageView).health;
  await expect.poll(async () => (await health()).usage.tracking?.watcher).toBe(process.platform === "darwin" ? "live" : "unavailable");
  await expect(dashboard.getByText(/File-change tracking is unavailable/)).toHaveCount(process.platform === "darwin" ? 0 : 1);
});

test("worktree evidence cleanup splits Everything else in every open window, and back, without another walk", async ({ dashboard, daemon }) => {
  await withoutFreeSpaceFloor(dashboard, daemon);
  // Twelve named entries larger than anything the daemon keeps here, plus what the new rows own.
  const write = (path: string, kib: number) => {
    mkdirSync(dirname(join(daemon.home, path)), { recursive: true });
    writeFileSync(join(daemon.home, path), Buffer.alloc(kib * 1024, 1));
  };
  for (let index = 1; index <= 12; index++) write(`seeded-${String(index).padStart(2, "0")}/data.bin`, 20_000 + index * 1_000);
  write("workflow-repositories/repo/pack.bin", 9_000);
  write(`worktree-ignored-evidence/demo-old/${Date.now() - 86_400_000}-00000000-0000-0000-0000-000000000001/output.log`, 6_000);
  const heldAt = Date.now() - 60_000;
  const heldId = `${heldAt}-a0000001`;
  write(`worktree-holding/${heldId}/content/notes.bin`, 3_000);
  writeFileSync(join(daemon.home, "worktree-holding", heldId, "manifest.json"), JSON.stringify({
    version: 1, id: heldId, kind: "folder", class: "leftover", originalPath: join(daemon.home, "worktrees", "held"), source: join(daemon.home, "worktrees", "held"),
    repoRoot: null, heldAt, purgeAt: heldAt + 3 * 86_400_000, bytes: 3_000 * 1024, state: "held",
  }));

  await dashboard.setViewportSize({ width: 1440, height: 1500 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  const table = dashboard.getByRole("table", { name: "What is in the state directory" });
  await expect(table).toBeVisible();
  const row = (name: string) => table.getByRole("row").filter({ has: dashboard.getByRole("rowheader", { name }) });
  await expect(table.getByRole("rowheader")).toHaveCount(9);
  await expect(row("Removed worktrees")).toHaveCount(0);
  await expect(row("Workflow evidence and output")).not.toContainText("workflow-repositories");
  await expect(dashboard.getByRole("button", { name: "Show largest entries" })).toHaveCount(0);
  const view = async () => (await (await dashboard.request.get(`${daemon.baseURL}/api/storage`)).json() as StorageView).health;
  // The table can show a running estimate first: compare from the finished walk.
  await expect.poll(async () => { const { usage } = await view(); return usage.measuredAt !== null && !usage.measuring; }).toBe(true);
  const before = await view();
  expect(before.usage).not.toHaveProperty("otherEntries");
  expect(before).not.toHaveProperty("removedWorktrees");

  // Turned on by hand in a second window, the page already open here changes in place.
  const settings = await dashboard.context().newPage();
  await openFeatureFlagsAdvanced(settings, daemon.baseURL);
  const flag = settings.getByRole("button", { name: /^Worktree evidence cleanup:/ });
  await expect(flag).toHaveAccessibleName("Worktree evidence cleanup: off");
  // The page reads the route as the row appears. The daemon can answer that read before it has
  // read what is held, and the answer can still reach the page after the stream has delivered
  // the reading. Hold such an answer back until then.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const storageRead = /\/api\/storage$/;
  await dashboard.route(storageRead, async (route) => {
    const response = await route.fetch();
    const body = await response.json() as StorageView;
    delete body.health.removedWorktrees;
    await released;
    await route.fulfill({ response, json: body });
  });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Worktree evidence cleanup: on");
  const removed = row("Removed worktrees");
  await expect(removed).toContainText("worktree-ignored-evidence, worktree-holding");
  await expect(removed).toContainText("Keep 3 days");
  const landed = dashboard.waitForResponse(storageRead);
  release();
  await (await landed).finished();
  await dashboard.waitForTimeout(500);
  await dashboard.unroute(storageRead);
  await expect(removed).toContainText("Keep 3 days");
  await expect(removed).toContainText("1 restorable, 1 ignored-file copy");
  await expect(removed).toContainText(/Next purge in (1d|2d|47h|48h)/);
  await expect(removed).toContainText(/(8\.[89]|9\.\d) MiB/);
  await expect(row("Workflow evidence and output")).toContainText("workflow-repositories");
  const after = await view();
  expect(after.usage.measuredAt).toBe(before.usage.measuredAt);
  expect(after.usage.reconcile?.sequence).toBe(before.usage.reconcile?.sequence);
  expect(after.usage.categories.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(after.usage.totalBytes);
  await shoot(dashboard, "evidence-01-expanded");

  // The breakdown opens under its row, largest first and ten at most, and closes again.
  const show = row("Everything else").getByRole("button", { name: "Show largest entries" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await show.click();
  const hide = row("Everything else").getByRole("button", { name: "Hide largest entries" });
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  const entries = dashboard.getByRole("list", { name: "Largest entries in Everything else" }).getByRole("listitem");
  await expect(entries).toHaveCount(10);
  for (let index = 0; index < 10; index++) await expect(entries.nth(index)).toContainText(`seeded-${String(12 - index).padStart(2, "0")}`);
  await expect(entries.first()).toContainText(/3\d MiB\s*\d+%/);
  await shoot(dashboard, "evidence-02-largest-entries");
  expect((await dashboard.request.put(`${daemon.baseURL}/api/ui/config`, { data: { skin: "daylight" } })).ok()).toBe(true);
  await expect(dashboard.locator("html")).toHaveAttribute("data-skin", "daylight");
  await shoot(dashboard, "evidence-03-daylight");
  await hide.click();
  await expect(entries).toHaveCount(0);

  // A changed holding period reaches the row, and cleanup switched off says so.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, { data: { automaticCleanup: { holdDays: 7 } } })).ok()).toBe(true);
  await expect(removed).toContainText("Keep 7 days");
  await setFeatureFlag(daemon.baseURL, "automatic-worktree-cleanup", false);
  await expect(removed).toContainText("Automatic cleanup off");
  await expect(removed).toContainText("None scheduled");
  await setFeatureFlag(daemon.baseURL, "automatic-worktree-cleanup", true);
  await expect(removed).toContainText("Keep 7 days");

  await removed.getByRole("button", { name: "Open Removed worktrees" }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees/);
  await expect(dashboard.getByRole("region", { name: "Ignored files from removed worktrees" })).toContainText("1 copy kept");
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await expect(removed).toBeVisible();

  await flag.click();
  await expect(flag).toHaveAccessibleName("Worktree evidence cleanup: off");
  await expect(removed).toHaveCount(0);
  await expect(row("Workflow evidence and output")).not.toContainText("workflow-repositories");
  await expect(dashboard.getByRole("button", { name: "Show largest entries" })).toHaveCount(0);
  const off = await view();
  expect(off.usage.categories).toEqual(before.usage.categories);
  expect(off).not.toHaveProperty("removedWorktrees");
  await settings.close();
});
