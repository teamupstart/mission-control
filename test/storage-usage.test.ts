import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, realpathSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test, type TestContext } from "node:test";
import { RetainedStorageWalk } from "../src/server/retained-storage-walk.ts";
import type { DiskUsageListing, StorageUsageDeps, WalkListing } from "../src/server/storage-usage.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import { MEASURED_STORAGE_CATEGORY_IDS, StorageUsageSchema, type StorageHealth, type StorageVolume } from "../src/shared/storage-health.ts";
import { databaseBackupStatusFrom } from "../src/shared/database-backups.ts";
import type { StorageAlertState, StorageLimitsConfig } from "../src/shared/storage-limits.ts";
import { DEFAULT_STORAGE_LIMITS_CONFIG, storageAlertStateFrom } from "../src/shared/storage-limits.ts";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";

// What is at stake: the operator ran out of disk without warning. These pin that the
// state directory's categories add up to what was measured, that a low-space or size warning
// keeps one id for as long as it stands (across a restart, and through a moment with no reading),
// and that saving a limit warns and never deletes.

const stateHome = tempDir("mission-storage-usage-");
process.env.MISSION_HOME = stateHome;
after(() => {
  closeDb();
  rmSync(stateHome, { recursive: true, force: true });
});

const { closeDb, getAppConfig, openDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { StorageHealthService } = await import("../src/server/storage-health.ts");
const { getStorageLimitsConfig, setStorageLimitsConfig } = await import("../src/server/storage-limits.ts");
const { accountRoot, totalOnly, measurementFrom, parseDiskUsage, settleListing, StorageUsageMonitor, throttledDuCommand } = await import("../src/server/storage-usage.ts");

const { StorageLedgerStore: SqliteStorageLedgerStore } = await import("../src/server/storage-ledger-store.ts");
class StorageLedgerStore extends SqliteStorageLedgerStore {
  constructor(db: DatabaseSync, generations = {current: "test", previous: "test"}) {
    super(db, generations);
  }
}

// These synthetic directory lines are known by construction. A fixture that
// uses a real inventory with shared inodes can only compare the aggregate.
function fixtureListing(listing: DiskUsageListing): WalkListing {
  return {...listing, kind: "pending", resolve: closing =>
    closing.externalLinks.size ? totalOnly(listing) : accountRoot(listing, closing.files)};
}

const GIB = 1024 ** 3;
const ROOT = "/state";

beforeEach(() => {
  const db = openDb();
  db.exec("DELETE FROM storage_ledger_update; DELETE FROM storage_schedule");
  db.prepare("DELETE FROM app_config WHERE key = ?").run(APP_CONFIG_ENTRIES.storageLimits.key);
  db.prepare("DELETE FROM app_config WHERE key = ?").run(APP_CONFIG_ENTRIES.storageAlerts.key);
});

// ---- measuring ----

test("du output parses into sizes relative to the state directory, skipping what it cannot read", () => {
  const sizes = parseDiskUsage([
    `56937472\t${ROOT}`,
    `32505856\t${ROOT}/worktree-pools`,
    `1048576\t${ROOT}/worktree-pools/mission-control-b5174d00f600a624/7`,
    "du: /state/locked: Permission denied",
    `12\t/elsewhere/outside`,
    `oops\t${ROOT}/garbage`,
    "",
  ].join("\n"), ROOT);
  assert.deepEqual([...sizes.entries()], [
    ["", 56937472 * 1024],
    ["worktree-pools", 32505856 * 1024],
    ["worktree-pools/mission-control-b5174d00f600a624/7", 1048576 * 1024],
  ]);
});

test("categories add up to the measured total, with everything unclaimed under other", () => {
  const directories = new Map<string, number>([
    ["", 100 * GIB],
    ["worktree-pools", 50 * GIB],
    ["worktree-pools/web-0123456789abcdef", 30 * GIB],
    ["worktree-pools/web-0123456789abcdef/1", 20 * GIB],
    ["worktree-pools/api-fedcba9876543210", 20 * GIB],
    ["backups", 21 * GIB],
    ["backups/database", 20 * GIB],
    ["app-src", 4 * GIB],
    ["update-runtimes", 1 * GIB],
    ["workflow-evidence", 2 * GIB],
    ["uploads", 1 * GIB],
  ]);
  const measured = measurementFrom({
    root: ROOT,
    listing: { directories, partial: null },
    fileBytes: (path) => (path.endsWith("harness.db") ? 3 * GIB : null),
    measuredAt: 10,
    durationMs: 5,
  });
  const byId = Object.fromEntries(measured.categories.map((category) => [category.id, category.bytes / GIB]));
  assert.deepEqual(byId, {
    pools: 50,
    backups: 20,
    updates: 5,
    database: 3,
    evidence: 2,
    worktrees: 0,
    archives: 0,
    // Settings snapshots under backups/, uploads/, logs: whatever no category names.
    other: 20,
  });
  assert.equal(measured.categories.reduce((total, category) => total + category.bytes, 0), measured.totalBytes);
  assert.deepEqual(measured.pools.map((pool) => pool.name), ["web-0123456789abcdef", "api-fedcba9876543210"]);
  assert.equal(measured.slotBytes.get("worktree-pools/web-0123456789abcdef/1"), 20 * GIB);
});

function monitor(listing: () => Promise<Map<string, number>>, extra: Partial<ConstructorParameters<typeof StorageUsageMonitor>[0]> = {}) {
  let changes = 0;
  const usage = new StorageUsageMonitor({
    root: ROOT,
    listDirectories: async () => fixtureListing({ directories: await listing(), partial: null }),
    fileBytes: () => null,
    volume: async () => ({ totalBytes: 500 * GIB, freeBytes: 40 * GIB }),
    now: () => 1_000,
    onChange: () => { changes += 1; },
    ...extra,
  });
  return { usage, changes: () => changes };
}

test("a measurement is single-flight, shows while it runs, and a failure keeps the last result", async () => {
  let release!: () => void;
  let calls = 0;
  let fail = false;
  const { usage } = monitor(() => {
    calls += 1;
    if (fail) return Promise.reject(new Error("du exited 1"));
    return new Promise((resolve) => {
      release = () => resolve(new Map([["", 10 * GIB], ["worktree-pools", 6 * GIB]]));
    });
  });
  const first = usage.measure();
  const joined = usage.measure();
  assert.equal(usage.usage().measuring, true);
  release();
  await Promise.all([first, joined]);
  assert.equal(calls, 1, "a second request joins the walk already running");
  assert.equal(usage.usage().totalBytes, 10 * GIB);
  assert.equal(usage.usage().measuring, false);

  fail = true;
  await usage.measure();
  assert.equal(usage.usage().totalBytes, 10 * GIB, "the last good measurement stays shown");
  assert.equal(usage.usage().error, "du exited 1");
});

test("slots removed since the measurement drop out of the totals at once", async () => {
  const gone = new Set([`${ROOT}/worktree-pools/web-0123456789abcdef/2`]);
  const { usage } = monitor(async () => new Map([
    ["", 10 * GIB],
    ["worktree-pools", 6 * GIB],
    ["worktree-pools/web-0123456789abcdef", 6 * GIB],
    ["worktree-pools/web-0123456789abcdef/1", 2 * GIB],
    ["worktree-pools/web-0123456789abcdef/2", 4 * GIB],
  ]), { slotPresent: (path) => !gone.has(path) });
  await usage.measure();
  usage.forgetRemovedSlots();
  const view = usage.usage();
  assert.equal(view.totalBytes, 6 * GIB);
  assert.equal(view.categories.find((category) => category.id === "pools")?.bytes, 2 * GIB);
  assert.equal(view.pools[0]?.bytes, 2 * GIB);
  // A slot is recorded by its checkout, one level inside the measured ordinal directory.
  assert.equal(usage.slotBytes(`${ROOT}/worktree-pools/web-0123456789abcdef/1/web`), 2 * GIB);
  assert.equal(usage.slotBytes(`${ROOT}/worktree-pools/web-0123456789abcdef/2/web`), null);
});

test("a slot recorded through a symlinked home is still matched to its measured size", async () => {
  const real = tempDir("mission-storage-real-");
  const linked = join(tempDir("mission-storage-link-"), "home");
  symlinkSync(real, linked);
  mkdirSync(join(real, "worktree-pools", "web-0123456789abcdef", "1", "web"), { recursive: true });
  const usage = new StorageUsageMonitor({
    root: real,
    listDirectories: async () => fixtureListing({
      directories: new Map([["", GIB], ["worktree-pools/web-0123456789abcdef/1", GIB / 2]]),
      partial: null,
    }),
    fileBytes: () => null,
    onChange: () => {},
  });
  await usage.measure();
  assert.equal(usage.slotBytes(join(linked, "worktree-pools", "web-0123456789abcdef", "1", "web")), GIB / 2);
});

test("the volume reading moves only once free space has moved by 64 MiB", async () => {
  let free = 40 * GIB;
  let changes = 0;
  const usage = new StorageUsageMonitor({
    root: ROOT,
    listDirectories: async () => fixtureListing({ directories: new Map([["", GIB]]), partial: null }),
    volume: async () => ({ totalBytes: 500 * GIB, freeBytes: free }),
    onChange: () => { changes += 1; },
  });
  await usage.checkVolume();
  assert.equal(changes, 1);
  free -= 10 * 1024 * 1024;
  await usage.checkVolume();
  assert.equal(changes, 1, "a 10 MiB wobble publishes nothing");
  assert.equal(usage.volume()?.freeBytes, 40 * GIB);
  free -= 100 * 1024 * 1024;
  await usage.checkVolume();
  assert.equal(changes, 2);
  assert.equal(usage.volume()?.freeBytes, 40 * GIB - 110 * 1024 * 1024);
});

test("lost free space and age never start a walk between the scheduled ones", async () => {
  // A walk saturates the disk for minutes. Free space is volume-wide, so swap growth or any other
  // program's writes would start one; and a walk on age alone is the schedule's job.
  let free = 40 * GIB;
  let clock = 0;
  let walks = 0;
  const usage = new StorageUsageMonitor({
    root: ROOT,
    listDirectories: async () => {
      walks += 1;
      return fixtureListing({ directories: new Map([["", GIB]]), partial: null });
    },
    volume: async () => ({ totalBytes: 500 * GIB, freeBytes: free }),
    volumeThresholds: () => [10 * GIB],
    now: () => clock,
    onChange: () => {},
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await usage.checkVolume();
  await usage.measure();
  assert.equal(walks, 1);

  for (let minute = 1; minute <= 3 * 60; minute += 1) {
    clock = minute * 60 * 1_000;
    free -= GIB / 4;
    await usage.checkVolume();
    await settle();
  }
  assert.equal(walks, 1, "45 GiB lost over three hours, across the free-space floor, starts no walk");
  assert.ok((usage.volume()?.freeBytes ?? Infinity) < 10 * GIB, "the free-space reading itself still moves");

  await usage.measure();
  assert.equal(walks, 2, "Measure now still walks on request");
});

test("the walk runs du at background priority where the platform offers a launcher", () => {
  const du = ["du", "-k", "-x", "-d", "3", ROOT];
  const present = () => true;
  const absent = () => false;
  assert.deepEqual(throttledDuCommand("darwin", ROOT, present), {
    bin: "/usr/sbin/taskpolicy",
    args: ["-c", "background", ...du],
  });
  assert.deepEqual(throttledDuCommand("linux", ROOT, present), {
    bin: "/usr/bin/ionice",
    args: ["-c", "3", ...du],
  });
  // No launcher: plain du rather than no measurement at all.
  assert.deepEqual(throttledDuCommand("darwin", ROOT, absent), { bin: "du", args: du.slice(1) });
  assert.deepEqual(throttledDuCommand("linux", ROOT, absent), { bin: "du", args: du.slice(1) });
  assert.deepEqual(throttledDuCommand("win32", ROOT, present), { bin: "du", args: du.slice(1) });
});

test("a reading that crosses the free-space floor is taken at once, however small the move", async () => {
  const MIB = 1024 ** 2;
  let free = 10 * GIB + 10 * MIB;
  let changes = 0;
  const usage = new StorageUsageMonitor({
    root: ROOT,
    listDirectories: async () => fixtureListing({ directories: new Map([["", GIB]]), partial: null }),
    volume: async () => ({ totalBytes: 500 * GIB, freeBytes: free }),
    volumeThresholds: () => [10 * GIB],
    onChange: () => { changes += 1; },
  });
  await usage.checkVolume();
  assert.equal(changes, 1);
  // 20 MiB down, from just above the 10 GiB floor to just below it: taken despite the 64 MiB step.
  free -= 20 * MIB;
  await usage.checkVolume();
  assert.equal(changes, 2);
  assert.equal(usage.volume()?.freeBytes, 10 * GIB - 10 * MIB);
  // A further small move on the same side of the floor is still held.
  free -= 5 * MIB;
  await usage.checkVolume();
  assert.equal(changes, 2);
  // And the floor is judged from that reading: the warning starts.
  const { service } = healthWith({ totalBytes: 50 * GIB, volume: usage.volume() });
  assert.deepEqual(service.recompute().problems.map((problem) => problem.kind), ["low-free-space"]);
});

test("a change in kept backup copies moves the totals by that change, keeping the measured temporary files", () => {
  // The walk measured 10 GiB in backups/database: 9 GiB of kept copies and a 1 GiB temporary.
  let copies = [GIB * 3, GIB * 3, GIB * 3].map((bytes, index) => ({
    kind: "scheduled" as const,
    filename: `scheduled-${index}`,
    at: index,
    bytes,
    diskBytes: bytes,
  }));
  const published: StorageHealth[] = [];
  const service = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => copies },
    usage: {
      usage: () => ({
        root: ROOT,
        measuredAt: 1,
        durationMs: 1,
        measuring: false,
        error: null,
        totalBytes: 50 * GIB,
        categories: [{ id: "backups", bytes: 10 * GIB }, { id: "other", bytes: 40 * GIB }],
        pools: [],
      }),
      volume: () => volume(80),
    },
    publish: (health) => published.push(health),
  });
  const backups = (health: StorageHealth) => health.usage.categories.find((category) => category.id === "backups")?.bytes;
  const first = service.recompute();
  assert.equal(backups(first), 10 * GIB, "right after the walk, its own figure stands");
  assert.equal(first.usage.totalBytes, 50 * GIB);
  // A save prunes one 3 GiB copy: the category and total drop by 3 GiB, and the temporary stays counted.
  copies = copies.slice(1);
  const after = service.recompute();
  assert.equal(backups(after), 7 * GIB);
  assert.equal(after.usage.totalBytes, 47 * GIB);
});

test("a pruned sparse copy moves the totals by the disk space it held, not by its file size", () => {
  const MIB = 1024 ** 2;
  // Three 3 GiB copies that are sparse: each occupies 1 MiB on disk, which is all the walk saw.
  let copies = [0, 1, 2].map((index) => ({ kind: "scheduled" as const, filename: `scheduled-${index}`, at: index, bytes: 3 * GIB, diskBytes: MIB }));
  const service = new StorageHealthService({
    backups: {
      status: () => databaseBackupStatusFrom(undefined),
      keptCopies: () => copies,
      keptDiskBytes: () => copies.length * MIB,
    },
    usage: {
      usage: () => ({
        root: ROOT,
        measuredAt: 1,
        durationMs: 1,
        measuring: false,
        error: null,
        totalBytes: 50 * GIB,
        categories: [{ id: "backups", bytes: 3 * MIB }, { id: "other", bytes: 50 * GIB - 3 * MIB }],
        pools: [],
      }),
      volume: () => volume(80),
    },
    publish: () => {},
  });
  service.recompute();
  copies = copies.slice(1);
  const after = service.recompute();
  assert.equal(after.usage.categories.find((category) => category.id === "backups")?.bytes, 2 * MIB);
  assert.equal(after.usage.totalBytes, 50 * GIB - MIB, "1 MiB came off the total, not the copy's 3 GiB file size");
  assert.equal(after.usage.categories.find((category) => category.id === "other")?.bytes, 50 * GIB - 3 * MIB, "no other category is hidden");
});

test("a backup captured while the walk runs is in the measurement it publishes, and in no later delta", async () => {
  // du passed backups/database before the capture landed: it listed 1 GiB, the folder now holds 2.
  let kept = GIB;
  const usage = new StorageUsageMonitor({
    root: ROOT,
    listDirectories: async () => {
      const listing = {
        directories: new Map([["", 10 * GIB], ["backups", GIB], ["backups/database", GIB]]),
        partial: null,
      };
      kept = 2 * GIB; // the capture lands after du's visit, before the walk ends
      return fixtureListing(listing);
    },
    directoryBytes: (path) => (path === `${ROOT}/backups/database` ? kept : null),
    fileBytes: () => null,
    onChange: () => {},
  });
  await usage.measure();
  const view = usage.usage();
  assert.equal(view.totalBytes, 11 * GIB, "the root moved by the same difference");
  assert.equal(view.categories.find((category) => category.id === "backups")?.bytes, 2 * GIB);

  // Storage takes its kept-copies baseline in that same step, so the new copy is not lost.
  const health = new StorageHealthService({
    backups: {
      status: () => databaseBackupStatusFrom(undefined),
      keptCopies: () => [],
      keptDiskBytes: () => kept,
    },
    usage,
    publish: () => {},
  });
  assert.equal(health.recompute().usage.categories.find((category) => category.id === "backups")?.bytes, 2 * GIB);
});

test("ledger keeps the walked backup charge when its Archives link disappears before settlement", async () => {
  const root = tempDir("backup-shared-allocation-");
  const archives = join(root, "archives");
  const backups = join(root, "backups");
  const copies = join(backups, "database");
  mkdirSync(archives);
  mkdirSync(copies, {recursive: true});
  const copy = join(copies, "copy");
  const alias = join(archives, "alias");
  writeFileSync(copy, Buffer.alloc(64 * 1024, 1));
  linkSync(copy, alias);
  const blocks = lstatSync(copy).blocks * 512;
  assert.ok(blocks > 0);
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let walkedBackup = 0;
  const monitor = new StorageUsageMonitor({
    root, store, ledgerEnabled: true, onChange() {},
    listDirectories: async () => {
      // Explicit order makes du charge the shared allocation to Archives on either platform.
      const du = spawnSync("/usr/bin/du", ["-k", "-x", "-d", "3", archives, backups], {encoding: "utf8"});
      assert.equal(du.status, 0, du.stderr);
      const directories = parseDiskUsage(du.stdout, root);
      walkedBackup = directories.get("backups/database")!;
      assert.ok(directories.get("archives")! >= blocks);
      assert.ok(walkedBackup < blocks);
      directories.set("", directories.get("archives")! + directories.get("backups")! + lstatSync(root).blocks * 512);
      rmSync(alias);
      assert.equal(lstatSync(copy).nlink, 1);
      return fixtureListing({directories, partial: null});
    },
  });
  await monitor.measure();
  const view = monitor.usage();
  const history = store.latestReconcile()!;
  assert.equal(view.error, null);
  assert.equal(history.detail.adopted, true);
  assert.equal(history.detail.keptDeltaBytes, 0);
  assert.equal(view.totalBytes, history.walkedBytes);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.equal(saved.readUnits().find(unit => unit.key === "backups/database")?.bytes, walkedBackup);
    const restored = new StorageUsageMonitor({root, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, history.walkedBytes);
    assert.deepEqual(restored.categories, view.categories);
    assert.equal(restored.measuredAt, view.measuredAt);
  } finally {
    reopened.close();
  }
});

test("a backup folder first created during the walk is settled from zero", () => {
  // du passed backups/ before the first capture created backups/database: no entry for it.
  const listing = { directories: new Map([["", 5 * GIB], ["backups", 0]]), partial: null };
  const settled = settleListing(listing, ROOT, (path) => (path === `${ROOT}/backups/database` ? GIB : null));
  assert.equal(settled.directories.get("backups/database"), GIB);
  assert.equal(settled.directories.get("backups"), GIB);
  assert.equal(settled.directories.get(""), 6 * GIB);
  const measured = measurementFrom({ root: ROOT, listing: settled, fileBytes: () => null, measuredAt: 1, durationMs: 1 });
  assert.equal(measured.categories.find((category) => category.id === "backups")?.bytes, GIB);
});

test("a live backup change never takes more off the total than the backups category held", () => {
  // A baseline that ran ahead of the measurement: 30 GiB of kept copies against 10 GiB measured.
  let keptDisk = 30 * GIB;
  const service = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [], keptDiskBytes: () => keptDisk },
    usage: {
      usage: () => ({
        root: ROOT,
        measuredAt: 1,
        durationMs: 1,
        measuring: false,
        error: null,
        totalBytes: 50 * GIB,
        categories: [{ id: "backups", bytes: 10 * GIB }, { id: "other", bytes: 40 * GIB }],
        pools: [],
      }),
      volume: () => volume(80),
    },
    publish: () => {},
  });
  service.recompute();
  keptDisk = 10 * GIB; // a 20 GiB copy is deleted
  const after = service.recompute();
  assert.equal(after.usage.categories.find((category) => category.id === "backups")?.bytes, 0);
  assert.equal(after.usage.totalBytes, 40 * GIB, "only the 10 GiB the category held came off; other categories keep theirs");
});

test("settling leaves a listing alone when the folder is unchanged or unreadable", () => {
  const listing = { directories: new Map([["", 5 * GIB], ["backups", GIB], ["backups/database", GIB]]), partial: null };
  assert.deepEqual([...settleListing(listing, ROOT, () => GIB).directories], [...listing.directories]);
  assert.deepEqual([...settleListing(listing, ROOT, () => null).directories], [...listing.directories]);
  // A folder that shrank moves its ancestors down, never below zero.
  const shrunk = settleListing(listing, ROOT, () => 0);
  assert.equal(shrunk.directories.get(""), 4 * GIB);
  assert.equal(shrunk.directories.get("backups"), 0);
});

test("a state directory reached through a symlink is measured through it, contents and slots included", async () => {
  const MIB = 1024 ** 2;
  const real = tempDir("mission-storage-real-home-");
  const linkParent = tempDir("mission-storage-link-home-");
  const linked = join(linkParent, "home");
  symlinkSync(real, linked);
  const slot = join(real, "worktree-pools", "web-0123456789abcdef", "1", "web");
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, "blob"), Buffer.alloc(2 * MIB, 1));
  try {
    // The real `du`, given the link as the root.
    const usage = new StorageUsageMonitor({ root: linked, onChange: () => {} });
    await usage.measure();
    const view = usage.usage();
    assert.equal(view.error, null);
    assert.ok((view.totalBytes ?? 0) >= 2 * MIB, `measured ${view.totalBytes} through the link`);
    assert.ok((view.categories.find((category) => category.id === "pools")?.bytes ?? 0) >= 2 * MIB);
    assert.ok((usage.slotBytes(join(linked, "worktree-pools", "web-0123456789abcdef", "1", "web")) ?? 0) >= 2 * MIB);
  } finally {
    rmSync(linkParent, { recursive: true, force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test("walk-only and ledger measurements follow a retargeted state directory symlink", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const parent = tempDir("retargeted-storage-home-");
  const home = join(parent, "home");
  const oldTarget = join(parent, "old");
  const newTarget = join(parent, "new");
  mkdirSync(oldTarget);
  writeFileSync(join(oldTarget, "old-file"), Buffer.alloc(4096, 1));
  const slot = join("worktree-pools", "p", "1");
  mkdirSync(join(oldTarget, slot), {recursive: true});
  writeFileSync(join(oldTarget, slot, "cache"), Buffer.alloc(4096, 1));
  mkdirSync(join(newTarget, slot), {recursive: true});
  writeFileSync(join(newTarget, slot, "cache"), Buffer.alloc(1024 * 1024, 1));
  writeFileSync(join(newTarget, "root-file"), Buffer.alloc(64 * 1024, 2));
  symlinkSync(oldTarget, home);
  let now = 1000;
  const deps: StorageUsageDeps = {root: home, store, now: () => now, onChange() {},
    measureUnit: async (root, key) => ({kind: "ok", bytes: lstatSync(join(root, key, "cache")).blocks * 512, durationMs: 0}),
  };
  let monitor = new StorageUsageMonitor(deps);
  await monitor.measure();
  await monitor.setLedgerEnabled(true);
  monitor.setLedgerEnabled(false);
  const oldTotal = monitor.usage().totalBytes!;
  const oldCharge = monitor.slotBytes(join(home, slot));
  assert.ok(oldCharge && oldCharge > 0);
  rmSync(home);
  symlinkSync(newTarget, home);
  assert.equal(monitor.slotBytes(join(oldTarget, slot)), oldCharge);
  assert.equal(monitor.slotBytes(join(home, slot)), null);
  await monitor.measure();
  const usage = monitor.usage();
  assert.equal(usage.error, null);
  assert.equal(usage.tracking?.mode, "walk-only");
  assert.ok(usage.totalBytes! > oldTotal);
  const slotBytes = monitor.slotBytes(join(home, slot));
  assert.ok(slotBytes && slotBytes >= 1024 * 1024);
  assert.equal(monitor.slotBytes(join(newTarget, slot)), slotBytes);
  assert.notEqual(slotBytes, oldCharge);
  assert.equal(monitor.slotBytes(join(oldTarget, slot)), null);
  const row = store.latestReconcile()!;
  assert.equal(row.walkedBytes, usage.totalBytes);
  assert.equal(row.detail.keptDeltaBytes, 0);
  assert.equal(row.detail.adopted, false);
  // The retained listing still describes newTarget when activation inventories its files.
  rmSync(home);
  symlinkSync(oldTarget, home);
  await monitor.setLedgerEnabled(true);
  assert.equal(monitor.usage().totalBytes, usage.totalBytes);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const persisted = new StorageLedgerStore(reopened);
    const units = new Map(persisted.readUnits().map(unit => [unit.key, unit.bytes]));
    assert.equal(units.get("root-file"), lstatSync(join(newTarget, "root-file")).blocks * 512);
    assert.equal(units.has("old-file"), false);
    assert.equal(persisted.readRetainedWalk(), null);
    const restored = new StorageUsageMonitor({root: home, store: persisted, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, usage.totalBytes);
    assert.equal(restored.measuredAt, usage.measuredAt);
  } finally {
    reopened.close();
  }

  // The enabled monitor must resolve the link again for its next full walk.
  rmSync(home);
  symlinkSync(newTarget, home);
  writeFileSync(join(newTarget, "new-ledger-file"), Buffer.alloc(256 * 1024, 3));
  await monitor.measure("scheduled");
  const checked = monitor.usage();
  assert.equal(checked.error, null);
  assert.equal(monitor.slotBytes(join(newTarget, slot)), slotBytes);
  assert.ok(checked.totalBytes! >= usage.totalBytes! + 256 * 1024);
  const attempt = store.latestReconcile()!;
  assert.equal(attempt.walkedBytes, checked.totalBytes);
  assert.equal(attempt.detail.adopted, true);
  // A worktree event can arrive after retargeting but before the next walk.
  const stop = monitor.start({firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000});
  rmSync(home);
  symlinkSync(oldTarget, home);
  now += 500;
  monitor.forgetRemovedSlots();
  stop();
  assert.equal(monitor.usage().totalBytes, checked.totalBytes);
  assert.equal(monitor.usage().updatedAt, checked.updatedAt);
  const afterWalk = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(afterWalk);
    const units = new Map(saved.readUnits().map(unit => [unit.key, unit.bytes]));
    assert.equal(units.get("new-ledger-file"), lstatSync(join(newTarget, "new-ledger-file")).blocks * 512);
    assert.equal(units.has("old-file"), false);
    const successor = new StorageUsageMonitor({root: home, store: saved, ledgerEnabled: true, onChange() {}});
    successor.forgetRemovedSlots();
    const restored = successor.usage();
    assert.equal(restored.totalBytes, checked.totalBytes);
    assert.equal(restored.measuredAt, checked.measuredAt);
    assert.equal(restored.updatedAt, checked.updatedAt);
    assert.equal(units.get(slot), slotBytes);
  } finally {
    afterWalk.close();
  }

  rmSync(home);
  symlinkSync(newTarget, home);
  monitor = new StorageUsageMonitor({...deps, ledgerEnabled: true});
  // The same ordinal still exists in the old home. A release must size the new one.
  mkdirSync(join(oldTarget, slot), {recursive: true});
  writeFileSync(join(oldTarget, slot, "cache"), Buffer.alloc(4096, 1));
  const newCache = join(newTarget, slot, "cache");
  writeFileSync(newCache, Buffer.alloc(3 * 1024 * 1024, 2));
  t.mock.timers.enable({apis: ["setTimeout"]});
  monitor.touched(join(home, slot), "released");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const releasedBytes = lstatSync(newCache).blocks * 512;
  assert.equal(monitor.slotBytes(join(newTarget, slot)), releasedBytes);
  assert.equal(monitor.usage().totalBytes, checked.totalBytes! - slotBytes + releasedBytes);

  // Retarget once more. The manager reports a physical slot path at release,
  // before either the rotation or another full walk has seen that target.
  symlinkSync(oldTarget, join(parent, "next"));
  renameSync(join(parent, "next"), home);
  monitor.touched(realpathSync(join(oldTarget, slot)), "released");
  t.mock.timers.tick(10_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  const smaller = lstatSync(join(oldTarget, slot, "cache")).blocks * 512;
  assert.equal(monitor.slotBytes(join(home, slot)), smaller);
  assert.equal(monitor.usage().totalBytes, checked.totalBytes! - slotBytes + smaller);
  assert.equal(store.latestReconcile()!.startedAt, attempt.startedAt);
});

test("a partial walk after retargeting adopts only the new directory's units and slot", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption; DELETE FROM storage_reconciles");
  const parent = tempDir("partial-retarget-");
  const home = join(parent, "home");
  const a = join(parent, "a");
  const b = join(parent, "b");
  const slot = "worktree-pools/p/1";
  for (const target of [a, b]) {
    mkdirSync(join(target, slot), {recursive: true});
    writeFileSync(join(target, slot, "present"), "yes");
  }
  symlinkSync(a, home);
  const held = deferred();
  let now = 1000;
  const store = new StorageLedgerStore(db);
  const monitor = new StorageUsageMonitor({root: home, store, ledgerEnabled: true, now: () => now, onChange() {},
    rootFiles: async () => new Map([["", 0]]), listDirectories: async () => {
      const root = realpathSync(home);
      const seed = root === realpathSync(a);
      const bytes = seed ? 4 : 12;
      const directories = new Map([["", seed ? 84 : bytes], ["worktree-pools", bytes], ["worktree-pools/p", bytes], [slot, bytes]]);
      if (seed) directories.set("archives", 80);
      else await held.promise;
      return fixtureListing({resolvedRoot: root, directories, partial: seed ? null : "permission denied"});
    }});
  await monitor.measure();
  assert.equal(monitor.usage().totalBytes, 84);
  rmSync(home);
  symlinkSync(b, home);
  now = 2000;
  const walking = monitor.measure();
  rmSync(join(a, slot), {recursive: true});
  monitor.forgetRemovedSlots();
  held.resolve();
  await walking;
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.equal(saved.latestReconcile()?.outcome, "partial");
    assert.equal(saved.lastAdoption()?.resolvedRoot, realpathSync(b));
    assert.equal(saved.readUnits().some(unit => unit.key === "archives"), false);
    const restored = new StorageUsageMonitor({root: home, store: saved, ledgerEnabled: true, onChange() {}});
    assert.equal(restored.slotBytes(join(b, slot)), 12);
    assert.equal(restored.usage().totalBytes, 12);
    assert.equal(restored.usage().updatedAt, now);
  } finally { reopened.close(); }
});

test("switching back to a plain walk checks its slots under its own directory", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption; DELETE FROM storage_reconciles");
  const parent = tempDir("storage-toggle-target-");
  const home = join(parent, "home");
  const first = join(parent, "first");
  const second = join(parent, "second");
  const slot = "worktree-pools/p/1";
  mkdirSync(join(first, slot), {recursive: true});
  writeFileSync(join(first, slot, "payload"), Buffer.alloc(64 * 1024, 1));
  mkdirSync(join(second, "archives"), {recursive: true});
  writeFileSync(join(second, "shared"), Buffer.alloc(8192, 2));
  linkSync(join(second, "shared"), join(second, "archives", "alias"));
  symlinkSync(first, home);
  const monitor = new StorageUsageMonitor({root: home, store: new StorageLedgerStore(db), onChange() {}});
  await monitor.measure();
  const plain = monitor.usage();
  const size = monitor.slotBytes(join(first, slot));
  assert.ok(size && size > 0);
  await monitor.setLedgerEnabled(true);
  rmSync(home);
  symlinkSync(second, home);
  await monitor.measure();
  assert.equal(monitor.measurement()?.resolvedRoot, realpathSync(second));
  monitor.setLedgerEnabled(false);
  monitor.forgetRemovedSlots();
  assert.equal(monitor.measurement()?.resolvedRoot, realpathSync(first));
  assert.equal(monitor.slotBytes(join(first, slot)), size);
  assert.equal(monitor.usage().totalBytes, plain.totalBytes);
  assert.equal(monitor.usage().measuredAt, plain.measuredAt);
});

for (const retained of [false, true]) {
  test(`reopened ${retained ? "retained" : "adopted"} measurements preserve charged slots after a symlink retarget and defer legacy checks`, async () => {
    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption; DELETE FROM storage_reconciles");
    const parent = tempDir("storage-saved-target-");
    const home = join(parent, "home");
    const first = join(parent, "first");
    const other = join(parent, "other");
    const slot = "worktree-pools/p/1";
    mkdirSync(join(first, slot), {recursive: true});
    mkdirSync(other);
    symlinkSync(first, home);
    writeFileSync(join(first, slot, "payload"), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(first, "shared"), Buffer.alloc(8192, 2));
    if (retained) {
      mkdirSync(join(first, "links"));
      writeFileSync(join(first, "shared"), Buffer.alloc(256 * 1024, 2));
      linkSync(join(first, "shared"), join(first, "links", "alias"));
    }
    let now = 1000;
    const deps = {root: home, now: () => now, onChange() {}};
    const original = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(db), ledgerEnabled: !retained});
    await original.measure();
    if (retained) await original.setLedgerEnabled(true);
    const before = original.usage();
    const slotSize = original.slotBytes(join(first, slot))!;
    assert.ok(slotSize > 0);
    rmSync(home);
    symlinkSync(other, home);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const store = new StorageLedgerStore(reopened);
      assert.equal(Boolean(store.readRetainedWalk()), retained);
      const restore = () => new StorageUsageMonitor({...deps, ledgerEnabled: true, store});
      const successor = restore();
      now += 500;
      successor.forgetRemovedSlots();
      assert.equal(successor.usage().totalBytes, before.totalBytes);
      assert.equal(successor.usage().updatedAt, before.updatedAt);
      if (retained) reopened.exec("UPDATE storage_retained_walk SET measurement_json=json_remove(measurement_json, '$.resolvedRoot')");
      else reopened.exec("UPDATE storage_ledger_adoption SET resolved_root=NULL");
      const legacy = restore();
      rmSync(join(first, slot), {recursive: true});
      legacy.forgetRemovedSlots();
      assert.equal(legacy.usage().totalBytes, before.totalBytes);
      assert.equal(legacy.usage().updatedAt, before.updatedAt);
      successor.forgetRemovedSlots();
      assert.equal(successor.measurement()?.resolvedRoot, realpathSync(first));
      assert.equal(successor.usage().totalBytes, before.totalBytes);
      assert.equal(successor.usage().updatedAt, before.updatedAt);
    } finally { reopened.close(); }
  });
}

test("reopened SQLite keeps vanished directory loss separate from root growth in both walk modes", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const deps = {root: ROOT, now: () => 20, onChange() {},
    listDirectories: async () => fixtureListing({directories: new Map([["", 30]]), measuredRootFiles: new Map([["harness.db", 30]]), partial: null}),
    rootFiles: async () => new Map([["", 0], ["harness.db", 35]]),
  };
  const seed = new StorageUsageMonitor({...deps, store, ledgerEnabled: true, now: () => 10,
    listDirectories: async () => fixtureListing({directories: new Map([["", 30], ["exports", 10]]), partial: null}),
    rootFiles: async () => new Map([["", 0], ["harness.db", 20]]),
  });
  await seed.measure();
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const persisted = new StorageLedgerStore(reopened);
    for (const enabled of [false, true]) {
      const monitor = new StorageUsageMonitor({...deps, store: persisted, ledgerEnabled: enabled});
      await monitor.measure();
      const row = persisted.latestReconcile()!;
      assert.equal(row.outcome, "complete");
      assert.equal(row.ledgerBytes, 30);
      assert.equal(row.walkedBytes, 30);
      assert.equal(row.driftBytes, 0);
      assert.equal(row.absDriftBytes, 20);
      assert.equal(row.detail.keptDeltaBytes, 5);
      assert.equal(row.detail.adopted, enabled);
    }
  } finally {
    reopened.close();
  }
});

test("activation after root-file growth restores the original walk total and age", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const root = tempDir("activation-root-growth-");
  const file = join(root, "harness.db");
  writeFileSync(file, Buffer.alloc(64 * 1024, 1));
  let now = 1000;
  const monitor = new StorageUsageMonitor({root, now: () => now, store, onChange() {}});
  const walk = monitor.measure();
  now += 25;
  await walk;
  const before = monitor.usage();
  assert.equal(before.measuredAt, 1025);
  assert.ok(before.totalBytes! >= lstatSync(file).blocks * 512);
  writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
  assert.ok(lstatSync(file).blocks * 512 > before.totalBytes!);
  now += 60_000;
  await monitor.setLedgerEnabled(true);
  assert.equal(monitor.usage().totalBytes, before.totalBytes);
  assert.equal(monitor.usage().updatedAt, before.measuredAt);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const persisted = new StorageLedgerStore(reopened);
    const restored = new StorageUsageMonitor({root, store: persisted, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, before.totalBytes);
    assert.deepEqual(restored.categories, before.categories);
    assert.equal(restored.updatedAt, before.measuredAt);
    assert.equal(restored.measuredAt, before.measuredAt);
    assert.equal(restored.tracking?.restored, true);
    assert.equal(persisted.readRetainedWalk()?.measurement.totalBytes, before.totalBytes);
    assert.equal(persisted.lastAdoption(), null);
    assert.equal(persisted.listReconciles(2).length, 1);
  } finally {
    reopened.close();
  }
});

test("activation preserves measured categories when root files trade allocations at the same total", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const root = tempDir("activation-root-categories-");
  const database = join(root, "harness.db");
  const other = join(root, "output.log");
  writeFileSync(database, Buffer.alloc(64 * 1024, 1));
  writeFileSync(other, Buffer.alloc(256 * 1024, 2));
  const databaseBytes = lstatSync(database).blocks * 512;
  const otherBytes = lstatSync(other).blocks * 512;
  assert.ok(otherBytes > databaseBytes);
  let now = 1000;
  const monitor = new StorageUsageMonitor({root, store, now: () => now, onChange() {}});
  await monitor.measure();
  const measured = monitor.usage();
  assert.equal(measured.measuredAt, now);
  assert.equal(measured.categories.find(c => c.id === "database")?.bytes, databaseBytes);
  assert.equal(measured.categories.find(c => c.id === "other")?.bytes, measured.totalBytes! - databaseBytes);
  // Swap the two names while keeping both allocated inodes and the root total.
  const temporary = join(root, "swap");
  renameSync(database, temporary);
  renameSync(other, database);
  renameSync(temporary, other);
  assert.equal(lstatSync(database).blocks * 512, otherBytes);
  assert.equal(lstatSync(other).blocks * 512, databaseBytes);
  assert.equal(lstatSync(root).blocks * 512 + otherBytes + databaseBytes, measured.totalBytes);
  now += 60_000;
  await monitor.setLedgerEnabled(true);
  assert.deepEqual(monitor.usage().categories, measured.categories);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const persisted = new StorageLedgerStore(reopened);
    const restored = new StorageUsageMonitor({root, store: persisted, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, measured.totalBytes);
    assert.deepEqual(restored.categories, measured.categories);
    assert.equal(restored.measuredAt, measured.measuredAt);
    assert.equal(restored.updatedAt, measured.measuredAt);
    assert.equal(persisted.lastAdoption(), null);
  } finally {
    reopened.close();
  }
});

// ---- warnings ----

function healthWith(input: {
  totalBytes: number | null;
  volume: StorageVolume | null;
  limits?: Partial<StorageLimitsConfig>;
  alerts?: { state: StorageAlertState };
  now?: () => number;
}) {
  const published: StorageHealth[] = [];
  const store = input.alerts ?? { state: storageAlertStateFrom(undefined) };
  const service = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [] },
    usage: {
      usage: () => ({
        root: ROOT,
        measuredAt: input.totalBytes === null ? null : 1,
        durationMs: null,
        measuring: false,
        error: null,
        totalBytes: input.totalBytes,
        categories: input.totalBytes === null ? [] : [{ id: "other", bytes: input.totalBytes }],
        pools: [],
      }),
      volume: () => input.volume,
    },
    limits: () => ({ ...DEFAULT_STORAGE_LIMITS_CONFIG, ...input.limits }),
    alerts: { read: () => store.state, write: (state) => { store.state = state; } },
    now: input.now ?? (() => 5_000),
    publish: (health) => published.push(health),
  });
  return { service, published, store };
}

const volume = (freeGib: number): StorageVolume => ({ checkedAt: 1, totalBytes: 500 * GIB, freeBytes: freeGib * GIB });

test("free space under the floor is a low-free-space problem, and the default floor is 10 GiB", () => {
  const { service } = healthWith({ totalBytes: 50 * GIB, volume: volume(8) });
  const health = service.recompute();
  assert.deepEqual(health.problems.map((problem) => problem.id), ["low-free-space:volume:5000"]);
  assert.match(health.problems[0]!.message, /8\.0 GiB free, below your 10 GiB floor/);
  assert.deepEqual(health.problems[0]!.link, { target: "cleanup" });

  const { service: roomy } = healthWith({ totalBytes: 50 * GIB, volume: volume(80) });
  assert.deepEqual(roomy.recompute().problems, []);
});

test("the size warning starts at the warn-at share and says when the limit itself is passed", () => {
  const near = healthWith({ totalBytes: 55 * GIB, volume: volume(80), limits: { limitBytes: 60 * GIB, warnAtPercent: 90 } });
  assert.match(near.service.recompute().problems[0]!.message, /55 GiB, 92% of your 60 GiB limit/);
  const over = healthWith({ totalBytes: 61 * GIB, volume: volume(80), limits: { limitBytes: 60 * GIB } });
  assert.match(over.service.recompute().problems[0]!.message, /over your 60 GiB limit/);
  const under = healthWith({ totalBytes: 50 * GIB, volume: volume(80), limits: { limitBytes: 60 * GIB } });
  assert.deepEqual(under.service.recompute().problems, []);
});

test("a standing warning keeps its id across a restart and through a moment with no reading", () => {
  const store = { state: storageAlertStateFrom(undefined) };
  let clock = 5_000;
  const first = healthWith({ totalBytes: 50 * GIB, volume: volume(8), alerts: store, now: () => clock });
  assert.equal(first.service.recompute().problems[0]?.id, "low-free-space:volume:5000");

  // A restarted daemon has not checked the volume yet: no problem shown, but the occurrence stands.
  clock = 9_000;
  const restarted = healthWith({ totalBytes: null, volume: null, alerts: store, now: () => clock });
  assert.deepEqual(restarted.service.recompute().problems, []);
  assert.equal(store.state.lowFreeSpaceSince, 5_000);

  const checked = healthWith({ totalBytes: 50 * GIB, volume: volume(7), alerts: store, now: () => clock });
  assert.equal(checked.service.recompute().problems[0]?.id, "low-free-space:volume:5000", "the same occurrence, not a new one");

  // Cleared, then back: a new occurrence with a new id.
  healthWith({ totalBytes: 50 * GIB, volume: volume(30), alerts: store, now: () => clock }).service.recompute();
  assert.equal(store.state.lowFreeSpaceSince, null);
  clock = 12_000;
  const again = healthWith({ totalBytes: 50 * GIB, volume: volume(6), alerts: store, now: () => clock });
  assert.equal(again.service.recompute().problems[0]?.id, "low-free-space:volume:12000");

  // Switching the floor off ends the occurrence outright.
  healthWith({ totalBytes: 50 * GIB, volume: volume(6), alerts: store, limits: { freeFloorBytes: null } }).service.recompute();
  assert.equal(store.state.lowFreeSpaceSince, null);
});

test("a warning whose occurrence could not be saved keeps its id, and the same occurrence is saved once writes work", () => {
  // A full disk: the occurrence starts, but writing it fails, and the row on disk stays clear.
  const persisted = { state: storageAlertStateFrom(undefined) };
  let failing = true;
  let free = 8;
  let clock = 5_000;
  const service = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [] },
    usage: {
      usage: () => ({ root: ROOT, measuredAt: 1, durationMs: null, measuring: false, error: null, totalBytes: 50 * GIB, categories: [{ id: "other", bytes: 50 * GIB }], pools: [] }),
      volume: () => volume(free),
    },
    limits: () => ({ ...DEFAULT_STORAGE_LIMITS_CONFIG }),
    alerts: {
      read: () => persisted.state,
      write: (state) => {
        if (failing) throw new Error("database or disk is full");
        persisted.state = state;
      },
    },
    now: () => clock,
    publish: () => {},
  });
  assert.equal(service.recompute().problems[0]?.id, "low-free-space:volume:5000");
  assert.equal(persisted.state.lowFreeSpaceSince, null, "the write failed");

  // Later recomputes, still unable to write, show the same occurrence rather than a new one.
  clock = 9_000;
  free = 7;
  assert.equal(service.recompute().problems[0]?.id, "low-free-space:volume:5000");

  // Once a write succeeds, the occurrence on disk is that same one, for the next restart.
  failing = false;
  clock = 12_000;
  assert.equal(service.recompute().problems[0]?.id, "low-free-space:volume:5000");
  assert.equal(persisted.state.lowFreeSpaceSince, 5_000);
});

// ---- routes ----

function app(deps: Partial<Parameters<typeof buildApp>[0]> = {}) {
  return buildApp({
    registry: new Registry(),
    reviews: {} as ReviewManager,
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
    ...deps,
  });
}
const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

test("an edit repairs malformed stored limits and preserves an unknown setting", () => {
  const entry = APP_CONFIG_ENTRIES.storageLimits;
  setAppConfig(entry, { warnAtPercent: "bad", futureSetting: true } as never);
  const saved = setStorageLimitsConfig({ fleetBanner: false });
  assert.equal(saved.fleetBanner, false);
  assert.deepEqual(getStorageLimitsConfig(), saved);
  assert.deepEqual(getAppConfig(entry), { ...saved, futureSetting: true });
});

test("PUT /api/storage/limits saves only what was sent, publishes the new thresholds, and refuses nonsense", async () => {
  const { service, published } = healthWith({ totalBytes: 55 * GIB, volume: volume(80) });
  // Read the saved limits rather than the fixture's, as the daemon does.
  const live = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [] },
    usage: { usage: () => service.current().usage, volume: () => volume(80) },
    limits: getStorageLimitsConfig,
    publish: (health) => published.push(health),
  });
  const routes = app({ storageHealth: live });

  const saved = await routes.request("/api/storage/limits", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ limitBytes: 60 * GIB }),
  });
  assert.equal(saved.status, 200);
  const body = await saved.json() as { limits: StorageLimitsConfig };
  assert.equal(body.limits.limitBytes, 60 * GIB);
  assert.equal(body.limits.freeFloorBytes, 10 * GIB, "a field not sent keeps its value");
  const last = published.at(-1)!;
  assert.equal(last.limits.limitBytes, 60 * GIB);
  assert.deepEqual(last.problems.map((problem) => problem.kind), ["storage-limit"]);

  for (const bad of [{ limitBytes: 1 }, { warnAtPercent: 20 }, { poolKeepWarm: -1 }, { unknown: true }]) {
    const refused = await routes.request("/api/storage/limits", {
      method: "PUT",
      headers: HEADERS,
      body: JSON.stringify(bad),
    });
    assert.equal(refused.status, 400, JSON.stringify(bad));
  }
  assert.equal(getStorageLimitsConfig().limitBytes, 60 * GIB);

  const cleared = await routes.request("/api/storage/limits", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ limitBytes: null }),
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(published.at(-1)!.problems, [], "clearing the limit clears its warning");
});

test("Measure now starts a background walk and answers at once; the pool plan needs worktrees", async () => {
  let walks = 0;
  const { usage } = monitor(async () => {
    walks += 1;
    return new Map([["", GIB]]);
  });
  const health = new StorageHealthService({
    backups: { status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [] },
    usage,
    publish: () => {},
  });
  const routes = app({ storageHealth: health, storageUsage: usage });
  const started = await routes.request("/api/storage/usage/measure", { method: "POST", headers: HEADERS });
  assert.equal(started.status, 202);
  // The answer does not wait for the walk; the walk finishes on its own.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(walks, 1);
  assert.equal(usage.usage().totalBytes, GIB);

  const plan = await routes.request("/api/storage/pool-caches", { headers: HEADERS });
  assert.equal(plan.status, 503);
  assert.equal((await plan.json() as { error: string }).error, "worktrees_unavailable");
});

test("walk history is bounded, newest first and available with tracking off", async () => {
  const store = new StorageLedgerStore(openDb());
  const usage = new StorageUsageMonitor({ root: ROOT, store, onChange() {},
    listDirectories: async () => { throw new Error("timeout"); } });
  await usage.measure();
  const failed = store.latestReconcile()!;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.driftBytes, null);
  for (let i = 1; i <= 201; i++) {
    const id = store.appendReconcile({startedAt: i, trigger: failed.trigger, nextIntervalMs: failed.detail.nextIntervalMs, nextIntervalHours: 6});
    store.finishReconcile(id, {...failed, finishedAt: i});
  }
  const response = await app({storageUsage: usage}).request("/api/storage/reconciles", {headers: HEADERS});
  assert.equal(response.status, 200);
  const { StorageReconcilesSchema } = await import("../src/shared/storage-health.ts");
  const { reconciles } = StorageReconcilesSchema.parse(await response.json());
  assert.equal(reconciles.length, 200);
  assert.equal(reconciles[0]?.startedAt, 201);
  assert.equal(reconciles.at(-1)?.startedAt, 2);
  assert.equal((await app().request("/api/storage/reconciles", {headers: HEADERS})).status, 503);
});

test("a forward wall-clock step during a ledger walk leaves six elapsed hours between automatic starts", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
  const hour = 3600_000;
  const interval = 6 * hour;
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const release = deferred();
  const starts: number[] = [];
  let offset = 0;
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, ledgerEnabled: true, newStateDatabase: true, onChange() {},
    now: () => Date.now() + offset,
    // performance.now() can start at a fractional millisecond.
    monotonicNow: () => 11072.000002 + (Date.now() - 100_000),
    volume: async () => ({totalBytes: 100, freeBytes: 50}),
    rootFiles: async () => new Map([["", 10]]),
    listDirectories: async () => {
      starts.push(Date.now());
      if (starts.length === 1) await release.promise;
      return fixtureListing({directories: new Map([["", 10]]), partial: null});
    },
  });
  const stop = monitor.start({firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: hour});
  t.after(stop);
  t.mock.timers.tick(120_000);
  const firstStart = Date.now();
  assert.deepEqual(starts, [firstStart]);
  const firstWalk = monitor.measure(); // Join the automatically started walk.
  t.mock.timers.tick(125);
  offset = 7 * hour;
  release.resolve();
  await firstWalk;
  const first = store.latestReconcile()!;
  assert.equal(first.startedAt, firstStart);
  assert.equal(first.finishedAt, firstStart + offset + 125);
  assert.equal(first.durationMs, 125);
  assert.equal(monitor.usage().nextDueAt, firstStart + interval + offset);

  t.mock.timers.tick(interval - 125 - 1);
  assert.deepEqual(starts, [firstStart]);
  t.mock.timers.tick(1);
  assert.deepEqual(starts, [firstStart, firstStart + interval]);
  await monitor.measure();
  assert.equal(store.latestReconcile()?.trigger, "scheduled");
  assert.equal(store.latestReconcile()?.startedAt, firstStart + interval + offset);
});

test("an orderly restart preserves the remaining five hours after a forward wall-clock step", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
  const hour = 3600_000;
  const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * hour, volumeEveryMs: hour};
  const db = openDb();
  const store = new StorageLedgerStore(db, {previous: "earlier", current: "first"});
  const starts: number[] = [];
  const firstStart = Date.now();
  let offset = 0;
  const deps = {
    root: ROOT, ledgerEnabled: true, onChange() {},
    now: () => Date.now() + offset, monotonicNow: Date.now,
    volume: async () => ({totalBytes: 100, freeBytes: 50}),
    rootFiles: async () => new Map([["", 10]]),
    listDirectories: async () => {
      starts.push(Date.now() + offset);
      if (starts.length === 1) {
        t.mock.timers.tick(hour);
        offset = 6 * hour;
      }
      return fixtureListing({directories: new Map([["", 10]]), partial: null});
    },
  };
  const first = new StorageUsageMonitor({...deps, store});
  const stopFirst = first.start(schedule);
  await first.measure();
  stopFirst();

  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  const successor = new StorageLedgerStore(reopened, {previous: "first", current: "second"});
  const restarted = new StorageUsageMonitor({...deps, store: successor});
  const stop = restarted.start(schedule);
  try {
    const history = successor.latestReconcile()!;
    assert.equal(history.startedAt, firstStart);
    assert.equal(history.finishedAt, firstStart + 7 * hour);
    assert.equal(history.durationMs, hour);
    const due = history.finishedAt + 5 * hour;
    assert.equal(restarted.usage().totalBytes, 10);
    t.mock.timers.tick(5 * hour - 1);
    assert.deepEqual(starts, [firstStart]);
    t.mock.timers.tick(1);
    assert.deepEqual(starts, [firstStart, due]);
    await restarted.measure();
    assert.equal(successor.latestReconcile()?.startedAt, due);
    assert.equal(successor.latestReconcile()?.trigger, "scheduled");
  } finally {
    stop();
    reopened.close();
  }
});

test("importing a walk seeds the six-hour schedule across activation and restart", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const store = new StorageLedgerStore(openDb());
  openDb().exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  let walks = 0;
  const boot = (enabled: boolean) => {
    const usage = new StorageUsageMonitor({ root: ROOT, ledgerEnabled: enabled, store, monotonicNow: Date.now,
      rootFiles: async () => new Map([["", 10]]), volume: async () => ({totalBytes: 100, freeBytes: 50}),
      listDirectories: async () => { walks++; if (walks === 1) t.mock.timers.tick(37); return fixtureListing({directories: new Map([["",10]]), partial: null}); },
      onChange() {} });
    const stop = usage.start({ firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000 });
    return {usage, stop};
  };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  let daemon = boot(false);
  await daemon.usage.measure();
  daemon.usage.setLedgerEnabled(true);
  await tick(60_000);
  assert.equal(walks, 1);
  assert.ok(store.readUnits().length);
  const interval = 6 * 3600_000;
  assert.deepEqual(store.lastAdoption(), { startedAt: 100_000, finishedAt: 100_037, durationMs: 37, resolvedRoot: ROOT });
  assert.equal(daemon.usage.usage().reconcile?.nextDueAt, 100_000 + interval);
  daemon.stop();
  daemon = boot(true);
  await tick(119_999);
  assert.equal(walks, 1);
  assert.equal(daemon.usage.usage().durationMs, 37);
  await tick(100_000 + interval - Date.now() - 1);
  assert.equal(walks, 1);
  await tick(1);
  assert.equal(walks, 2);
  assert.equal(store.latestReconcile()?.detail.adopted, true);
  for (let dayWalk = 0; dayWalk < 4; dayWalk++) {
    const start = store.latestReconcile()!.startedAt;
    await tick(3600_000);
    daemon.stop();
    daemon = boot(true);
    const saved = daemon.usage.usage();
    assert.equal(saved.totalBytes, 10);
    assert.equal(saved.tracking?.restored, true);
    assert.equal(saved.reconcile?.nextDueAt, start + 6 * 3600_000);
    await tick(start + interval - Date.now() - 1);
    assert.equal(walks, 2 + dayWalk);
    await tick(1);
    assert.equal(walks, 3 + dayWalk);
  }
  daemon.stop();
});

test("removing an uncharged slot during the walk keeps it removed across flag toggles", async () => {
  const store = new StorageLedgerStore(openDb());
  openDb().exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  let present = true;
  const slot = "worktree-pools/p/1";
  const directories = new Map([["", 10], ["worktree-pools", 10], ["worktree-pools/p", 10], [slot, 0]]);
  const usage = new StorageUsageMonitor({ root: ROOT, ledgerEnabled: true, store,
    rootFiles: async () => new Map([["", 0]]), listDirectories: async () => fixtureListing({directories, partial: null}),
    onChange() {}, slotPresent: () => present });
  await usage.measure();
  assert.equal(usage.usage().totalBytes, 10);
  assert.equal(store.latestReconcile()?.absDriftBytes, null);
  const next = usage.measure();
  present = false;
  usage.forgetRemovedSlots();
  for (const enabled of [false, true, false, true]) {
    usage.setLedgerEnabled(enabled);
    assert.equal(usage.usage().totalBytes, 10);
  }
  await next;
  assert.equal(usage.usage().totalBytes, 10);
  assert.equal(usage.slotBytes(ROOT + "/" + slot), null);
  const row = store.latestReconcile()!;
  assert.equal(row.detail.keptUnits, 1);
  assert.equal(row.detail.keptDeltaBytes, 0);
  assert.equal(row.absDriftBytes, 0);
});

for (const seeded of [false, true]) {
  test(`restart during the ${seeded ? "scheduled" : "first unseeded"} walk waits six hours from its unfinished start`, async t => {
    t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
    const store = new StorageLedgerStore(db);
    const interval = 6 * 3600_000;
    const schedule = {firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: 60_000};
    let calls = 0;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const boot = (connection = db) => new StorageUsageMonitor({
      root: ROOT, store: new StorageLedgerStore(connection), newStateDatabase: connection === db, ledgerEnabled: true, monotonicNow: Date.now, onChange() {},
      volume: async () => ({totalBytes: 100, freeBytes: 50}),
      rootFiles: async () => new Map([["", 24]]),
      listDirectories: async () => {
        if (++calls === (seeded ? 2 : 1)) await pending;
        return fixtureListing({directories: new Map([["", 24]]), partial: null});
      },
    });
    const first = boot();
    if (seeded) await first.measure();
    const stopFirst = first.start(schedule);
    t.mock.timers.tick(seeded ? interval : schedule.firstMeasureMs);
    const startedAt = Date.now();
    const attempts = seeded ? 2 : 1;
    assert.equal(calls, attempts);
    const inFlight = first.measure();
    stopFirst();
    const restartDb = new DatabaseSync(join(stateHome, "harness.db"));
    const restored = boot(restartDb);
    const stop = restored.start(schedule);
    try {
      const res = await app({storageUsage: restored}).request("/api/storage/reconciles", {headers: HEADERS});
      const { reconciles } = await res.json();
      assert.equal(reconciles.length, attempts);
      assert.equal(store.lastAdoption() !== null, seeded);
      assert.equal(reconciles[0].startedAt, startedAt);
      assert.equal(reconciles[0].trigger, seeded ? "scheduled" : "first");
      assert.equal(reconciles[0].finishedAt, null);
      assert.equal(restored.usage().reconcile?.nextDueAt, startedAt + interval);
      assert.equal(restored.usage().updatedAt, seeded ? startedAt - interval : null);
      t.mock.timers.tick(interval - 1);
      assert.equal(calls, attempts);
      t.mock.timers.tick(1);
      assert.equal(calls, attempts + 1);
      await restored.measure();
    } finally {
      stop();
      finish();
      await inFlight;
      restartDb.close();
    }
    assert.equal(store.listReconciles(200).length, attempts + 1, "completion finalizes the original attempt");
  });
}

test("failed and walk-only attempts leave the saved total and its age at the adopted measurement", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  let fail = false;
  const boot = (enabled: boolean) => new StorageUsageMonitor({
    root: ROOT, store, ledgerEnabled: enabled, now: () => now, onChange() {},
    rootFiles: async () => new Map([["", 24]]),
    listDirectories: async () => {
      now += 10;
      if (fail) throw new Error("fixture walk failed");
      return fixtureListing({directories: new Map([["", enabled ? 24 : 80]]), partial: null});
    },
  });
  const first = boot(true);
  await first.measure();
  const saved = first.usage();
  for (const mode of ["failed", "walk-only"]) {
    now += 10_000;
    fail = mode === "failed";
    await boot(fail).measure();
    const restored = boot(true).usage();
    assert.equal(restored.reconcile?.finishedAt, now);
    assert.equal(restored.totalBytes, saved.totalBytes);
    assert.equal(restored.updatedAt, saved.updatedAt);
    assert.equal(restored.measuredAt, saved.measuredAt);
    assert.equal(restored.tracking?.restored, true);
  }
});

test("history pruning preserves the seeded six-hour schedule and adopted measurement age on restart", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  let walks = 0;
  const deps = {
    root: ROOT, ledgerEnabled: true, store, monotonicNow: Date.now, onChange() {},
    volume: async () => ({totalBytes: 100, freeBytes: 50}),
    rootFiles: async () => new Map([["", 24]]),
    listDirectories: async () => {
      walks++;
      if (walks === 1) t.mock.timers.tick(10);
      return fixtureListing({directories: new Map([["", 24]]), partial: null});
    },
  };
  await new StorageUsageMonitor(deps).measure();
  const adopted = store.latestReconcile()!;
  assert.equal(adopted.detail.adopted, true);
  const later = {...adopted, driftBytes: null, absDriftBytes: null,
    detail: {...adopted.detail, adopted: false}};
  for (let i = 0; i < 200; i++) {
    t.mock.timers.tick(1000);
    const id = store.appendReconcile({startedAt: Date.now(), trigger: later.trigger, nextIntervalMs: later.detail.nextIntervalMs, nextIntervalHours: 6});
    store.finishReconcile(id, {...later, finishedAt: Date.now()});
  }
  assert.equal(store.listReconciles(201).length, 200);
  assert.ok(store.listReconciles(200).every(row => !row.detail.adopted));
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  const restarted = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(reopened)});
  const interval = 6 * 3600_000;
  const stop = restarted.start({firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: 60_000});
  try {
    const saved = restarted.usage();
    assert.equal(saved.reconcile?.nextDueAt, Date.now() + interval);
    assert.equal(saved.totalBytes, 24);
    assert.equal(saved.updatedAt, adopted.finishedAt);
    assert.equal(saved.durationMs, 10);
    t.mock.timers.tick(interval - 1);
    assert.equal(walks, 1);
    t.mock.timers.tick(1);
    await restarted.measure();
    assert.equal(walks, 2);
  } finally {
    stop();
    reopened.close();
  }
});

test("a full walk charges root hard links once, including a link shared with a nested unit", async () => {
  const root = tempDir("ledger-hard-links-");
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  try {
    const nested = join(root, "archives");
    mkdirSync(nested);
    const file = join(root, "harness.db");
    writeFileSync(file, Buffer.alloc(256 * 1024, 1));
    linkSync(file, join(root, "alias"));
    const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, store, onChange() {}});
    const allocated = lstatSync(file).blocks * 512;
    assert.ok(allocated > 0);
    for (const sharedWithDirectory of [false, true]) {
      if (sharedWithDirectory) linkSync(file, join(nested, "another-name"));
      await monitor.measure();
      const expected = allocated + (lstatSync(root).blocks + lstatSync(nested).blocks) * 512;
      const row = store.latestReconcile()!;
      assert.equal(row.walkedBytes, expected);
      assert.equal(monitor.usage().totalBytes, expected);
      assert.equal(monitor.usage().categories.find(category => category.id === "database")?.bytes, allocated);
      assert.equal(row.detail.keptDeltaBytes, 0);
      assert.equal(store.readUnits().find(entry => entry.key === "alias")?.bytes, 0);
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("a retarget during a full walk rejects the obsolete listing and preserves live and durable figures", async () => {
  const parent = realpathSync(tempDir("obsolete-walk-"));
  const home = join(parent, "home");
  const old = join(parent, "old");
  const current = join(parent, "current");
  mkdirSync(join(old, "archives"), {recursive: true});
  writeFileSync(join(old, "archives", "obsolete"), Buffer.alloc(1024 * 1024, 1));
  mkdirSync(join(current, "backups/database"), {recursive: true});
  writeFileSync(join(current, "backups/database", "new-copy"), Buffer.alloc(64 * 1024, 1));
  symlinkSync(old, home);
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const closing = deferred();
  const resume = deferred();
  store.writeUnits([{key: "backups/database", bytes: 128, source: "bookkeeping", measuredAt: 1, intervalMs: null, walkMs: null}], []);
  const durable = store.readUnits();
  const monitor = new StorageUsageMonitor({root: home, ledgerEnabled: true, store, onChange() {},
    rootFiles: async root => {
      closing.resolve();
      await resume.promise;
      return new Map([["", lstatSync(root).blocks * 512]]);
    },
  });
  const walk = monitor.measure();
  await closing.promise;
  symlinkSync(current, join(parent, "next"));
  renameSync(join(parent, "next"), home);
  monitor.backupsChanged();
  const live = monitor.usage();
  assert.ok(live.totalBytes! >= 64 * 1024);
  resume.resolve();
  await walk;
  assert.match(monitor.usage().error!, /state directory target changed/);
  assert.equal(monitor.usage().totalBytes, live.totalBytes);
  assert.deepEqual(monitor.usage().categories, live.categories);
  assert.deepEqual(store.readUnits(), durable);
  assert.equal(store.lastAdoption(), null);
  assert.equal(store.latestReconcile()?.outcome, "failed");
  assert.equal(store.latestReconcile()?.detail.adopted, false);
  assert.equal(store.latestReconcile()?.driftBytes, null);
  const stop = monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000});
  stop();
  const restarted = new StorageUsageMonitor({root: home, ledgerEnabled: true, store, onChange() {}});
  assert.equal(restarted.usage().totalBytes, live.totalBytes);
});

test("backup capture and prune count internal hard links once and keep a root-file alias charged to the root", async () => {
  const root = tempDir("linked-backups-");
  const folder = join(root, "backups/database");
  const nested = join(folder, "older");
  mkdirSync(nested, {recursive: true});
  const original = join(folder, "first");
  const alias = join(nested, "second-name");
  writeFileSync(original, Buffer.alloc(64 * 1024, 1));
  linkSync(original, alias);
  const rootFile = join(root, "harness.db");
  writeFileSync(rootFile, Buffer.alloc(256 * 1024, 1));
  const usage = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {}});
  const allocated = (path: string) => lstatSync(path).blocks * 512;
  const assertBackup = (paths: string[]) => {
    const backups = [folder, nested, ...paths].reduce((sum, path) => sum + allocated(path), 0);
    assert.equal(usage.usage().categories.find(c => c.id === "backups")?.bytes, backups);
    assert.equal(usage.usage().totalBytes, backups + allocated(join(root, "backups")) + allocated(root) + allocated(rootFile));
  };
  await usage.measure();
  assertBackup([original]);
  linkSync(rootFile, join(folder, "database-alias"));
  const capture = join(folder, "capture");
  writeFileSync(capture, Buffer.alloc(128 * 1024, 1));
  usage.backupsChanged();
  assertBackup([original, capture]);
  rmSync(original);
  usage.backupsChanged();
  assertBackup([alias, capture]);
  rmSync(alias);
  rmSync(capture);
  usage.backupsChanged();
  assertBackup([]);
});

for (const traversal of ["plain du", "plain du with a transient alias", "plain du with an offsetting shrink", "root-files-first du", "root-files-first du with a swapped operand", "first root-files-first du with a swapped operand"]) {
  const shrink = traversal === "plain du with an offsetting shrink";
  const transient = shrink || traversal === "plain du with a transient alias";
  const swap = traversal.endsWith("swapped operand");
  const first = traversal.startsWith("first ");
  const rootFirst = traversal.includes("root-files-first");
  test(`a root hard link appearing during ${traversal} preserves the saved ledger on reopen`, async t => {
    const root = tempDir("ledger-new-alias-");
    const file = join(root, "root-file");
    mkdirSync(join(root, "archives"));
    writeFileSync(file, Buffer.alloc(64 * 1024, 1));
    if (rootFirst) linkSync(file, join(root, "archives", "existing"));
    if (shrink) writeFileSync(join(root, "shrinking"), Buffer.alloc(64 * 1024, 1));
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const deps = {root, ledgerEnabled: true, now: () => now, onChange() {}};
    const monitor = new StorageUsageMonitor({...deps, store});
    if (!first) await monitor.measure();
    const before = monitor.usage();
    const units = store.readUnits();
    assert.equal(store.latestReconcile()?.detail.adopted, first ? undefined : true);
    assert.ok(lstatSync(file).blocks > 0);
    const bin = tempDir("ledger-new-alias-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    // Opening inventory has completed when the walker launches this command.
    // Measure Archives separately to force the legal alias-first attribution.
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -e", "for root do :; done",
      ...(!rootFirst ? [
        'ln "$root/root-file" "$root/archives/alias"',
        'dd if=/dev/zero of="$root/archives/growth" bs=1024 count=8 2>/dev/null',
        '/usr/bin/du -sk "$root/archives"', '/usr/bin/du -sk "$root"',
        ...(transient ? ['unlink "$root/archives/alias"'] : []),
        ...(shrink ? [': > "$root/shrinking"'] : []),
      ] : swap ? [
        'test "${root##*/}" = archives', 'file="${root%/*}/root-file"', 'original="${0%/*}/original"',
        'mv "$file" "$original"', 'dd if=/dev/zero of="$file" bs=1024 count=64 2>/dev/null',
        '/usr/bin/du "$@"', 'mv -f "$original" "$file"',
      ] : [
        // The last operand is Archives. Its new inode has no root operand in "$@".
        'test "${root##*/}" = archives',
        'dd if=/dev/zero of="$root/growth" bs=1024 count=8 2>/dev/null',
        'ln "$root/growth" "${root%/*}/new-root-file"',
        'exec /usr/bin/du "$@"',
      ]),
    ].join("\n"), {mode: 0o755});
    now = 2000;
    await monitor.measure();
    assert.equal(lstatSync(rootFirst && !swap ? join(root, "new-root-file") : file).nlink, transient ? 1 : 2);
    assert.equal(monitor.usage().error, null);
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(row.finishedAt, now);
    assert.equal(row.ledgerBytes, before.totalBytes);
    assert.ok(row.walkedBytes! > (before.totalBytes ?? 0));
    if (swap) assert.ok(row.walkedBytes! >= 2 * lstatSync(file).blocks * 512);
    assert.equal(row.driftBytes, before.totalBytes === null ? null : row.walkedBytes! - before.totalBytes);
    assert.equal(row.absDriftBytes, row.driftBytes);
    assert.deepEqual(row.detail.topUnits, []);
    assert.deepEqual(row.detail.byCategory, {});
    assert.equal(row.detail.adopted, false);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new StorageLedgerStore(reopened);
      assert.deepEqual(saved.readUnits(), units);
      assert.equal(saved.lastAdoption()?.finishedAt, first ? undefined : 1000);
      assert.equal(saved.readRetainedWalk(), null);
      for (const usage of [monitor.usage(), new StorageUsageMonitor({...deps, store: saved}).usage()]) {
        assert.equal(usage.totalBytes, before.totalBytes);
        assert.equal(usage.updatedAt, before.updatedAt);
        assert.deepEqual(usage.categories, before.categories);
      }
    } finally { reopened.close(); }
  });
}

for (const written of ["harness.db", "root-file"]) {
  const database = written === "harness.db";
  test(`a root-files-first walk ${database ? "keeps" : "rejects"} its total when ${written} is written in place while the root changes`, async t => {
    const root = tempDir("ledger-in-place-write-");
    mkdirSync(join(root, "archives"));
    // A root file with a second name inside a directory selects the root-files-first traversal.
    writeFileSync(join(root, "root-file"), Buffer.alloc(64 * 1024, 1));
    linkSync(join(root, "root-file"), join(root, "archives", "alias"));
    writeFileSync(join(root, "harness.db"), Buffer.alloc(64 * 1024, 1));
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, now: () => 1000, onChange() {}, store});
    const bin = tempDir("ledger-in-place-write-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    // The opening inventory is taken before du starts. Changing a root entry moves the root's
    // ctime, and appending to the file moves its ctime without changing its inode.
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -e", "for root do :; done",
      'test "${root##*/}" = archives', 'home="${root%/*}"',
      '/usr/bin/du "$@"',
      'mkdir "$home/transient"', 'rmdir "$home/transient"',
      `dd if=/dev/zero bs=1024 count=64 >> "$home/${written}" 2>/dev/null`,
    ].join("\n"), {mode: 0o755});
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(monitor.usage().error, null);
    if (database) {
      assert.equal(monitor.usage().measuredAt, 1000);
      assert.equal(row.detail.adopted, true);
      // The growth after du is charged from the closing inventory.
      assert.equal(store.readUnits().find(entry => entry.key === "harness.db")?.bytes, lstatSync(join(root, "harness.db")).blocks * 512);
    } else {
      // Any other root file may have been renamed away and back during du.
      assert.equal(monitor.usage().measuredAt, null);
      assert.equal(row.detail.adopted, false);
      assert.equal(store.readRetainedWalk(), null);
    }
  });
}

const touch = (name: string) => `touch "$root/${name}"`;
const grow = (name: string) => `dd if=/dev/zero bs=1024 count=64 >> "$root/${name}" 2>/dev/null`;
const empty = (name: string) => `: > "$root/${name}"`;
for (const {written, keeps, after} of [
  {written: "harness.db is written in place (touch)", keeps: true, after: [touch("harness.db")]},
  // du read the database at its opening size: the walked remainder sits at the low end of the range.
  {written: "harness.db is written in place (append)", keeps: true, after: [grow("harness.db")]},
  // ...or at the high end, when the database shrinks after du read it.
  {written: "harness.db is truncated after du", keeps: true, after: [empty("harness.db")]},
  {written: "root-file is written in place (touch)", keeps: false, after: [touch("root-file")]},
  // The database's allowance does not absorb another file's change: below the low end...
  {written: "harness.db and root-file both grow after du", keeps: false, after: [grow("harness.db"), grow("root-file")]},
  // ...or above the high end.
  {written: "harness.db and root-file are both truncated after du", keeps: false, after: [empty("harness.db"), empty("root-file")]},
]) {
  test(`a plain walk after a shrink ${keeps ? "keeps" : "rejects"} its newer total when ${written}`, async t => {
    const root = tempDir("ledger-shrink-in-place-write-");
    writeFileSync(join(root, "shrinking"), Buffer.alloc(1024 * 1024, 1));
    writeFileSync(join(root, "root-file"), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(root, "harness.db"), Buffer.alloc(64 * 1024, 1));
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, now: () => now, onChange() {}, store});
    await monitor.measure();
    const before = monitor.usage();
    const bin = tempDir("ledger-shrink-in-place-write-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    // The shrink lands after the opening inventory and before du; the write lands after du,
    // before the closing inventory, as a checkpoint after the walk's own commit can.
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -e", "for root do :; done",
      ': > "$root/shrinking"', '/usr/bin/du "$@"',
      ...after,
    ].join("\n"), {mode: 0o755});
    now = 2000;
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(monitor.usage().error, null);
    if (keeps) {
      assert.ok(row.walkedBytes! < before.totalBytes!);
      assert.equal(monitor.usage().totalBytes, row.walkedBytes);
      assert.equal(monitor.usage().updatedAt, 2000);
    } else {
      // Any other root file may have been linked or renamed away and back during du, and its
      // size change is not one du's remainder can be checked against.
      assert.equal(monitor.usage().totalBytes, before.totalBytes);
      assert.equal(monitor.usage().updatedAt, before.updatedAt);
    }
  });
}

for (const {seeded, traversal} of [
  {seeded: true, traversal: "root-files-first"}, {seeded: false, traversal: "root-files-first"},
  {seeded: true, traversal: "plain"}, {seeded: false, traversal: "plain"}, {seeded: true, traversal: "mid-walk activation"},
  {seeded: true, traversal: "missing opening inventory before activation"}, {seeded: true, traversal: "post-walk activation"}, {seeded: false, traversal: "post-walk activation"},
]) {
  const plain = traversal !== "root-files-first";
  test(`a temporary directory operand swap during ${traversal} cannot persist an undercount with ${seeded ? "a saved" : "an empty"} ledger`, async t => {
    const root = tempDir("ledger-directory-swap-");
    const archives = join(root, "archives");
    mkdirSync(archives);
    writeFileSync(join(root, "shared"), Buffer.alloc(64 * 1024, 1));
    if (!plain) linkSync(join(root, "shared"), join(archives, "alias"));
    writeFileSync(join(archives, "payload"), Buffer.alloc(256 * 1024, 1));
    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const deps = {root, ledgerEnabled: true, now: () => now, onChange() {}};
    const monitor = new StorageUsageMonitor({...deps, store});
    if (seeded) await monitor.measure();
    const before = monitor.usage();
    const units = store.readUnits();
    const adoption = store.lastAdoption();

    const bin = tempDir("ledger-directory-swap-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", "for dir do :; done", plain ? 'dir="$dir/archives"' : 'test "${dir##*/}" = archives',
      ...(traversal.startsWith("missing opening") ? ['mv "${0%/*}/hidden-root" "${dir%/archives}"'] : []),
      'original="${0%/*}/original"', 'mv "$dir" "$original"', 'mkdir "$dir"',
      '/usr/bin/du "$@"', 'rmdir "$dir"', 'mv "$original" "$dir"',
    ].join("\n"), {mode: 0o755});
    now = 2000;
    if (traversal.endsWith("activation")) monitor.setLedgerEnabled(false);
    if (traversal.startsWith("missing opening")) renameSync(root, join(bin, "hidden-root"));
    const walking = monitor.measure();
    if (traversal === "mid-walk activation") {
      assert.equal(monitor.usage().tracking?.mode, "walk-only");
      assert.equal(monitor.usage().measuring, true);
      await monitor.setLedgerEnabled(true);
    }
    await walking;
    if (traversal === "post-walk activation" || traversal.startsWith("missing opening")) {
      assert.equal(monitor.usage().tracking?.mode, "walk-only");
      assert.equal(monitor.usage().totalBytes, store.latestReconcile()?.walkedBytes);
      await monitor.setLedgerEnabled(true);
    }
    assert.equal(monitor.usage().tracking?.mode, "ledger");
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.ok(row.walkedBytes! > 0 && row.walkedBytes! < lstatSync(join(archives, "payload")).blocks * 512);
    assert.equal(row.ledgerBytes, before.totalBytes);
    assert.equal(row.driftBytes, seeded ? row.walkedBytes! - before.totalBytes! : null);
    assert.equal(row.absDriftBytes, seeded ? Math.abs(row.driftBytes!) : null);
    assert.equal(row.detail.adopted, false);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new StorageLedgerStore(reopened);
      assert.deepEqual(saved.readUnits(), units);
      assert.deepEqual(saved.lastAdoption(), adoption);
      assert.equal(saved.readRetainedWalk(), null);
      for (const usage of [monitor.usage(), new StorageUsageMonitor({...deps, store: saved}).usage()]) {
        assert.equal(usage.totalBytes, before.totalBytes);
        assert.deepEqual(usage.categories, before.categories);
        assert.equal(usage.updatedAt, before.updatedAt);
      }
    } finally { reopened.close(); }
  });
}

test("only a walk with verified attribution can replace units, even when the root totals match", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  const monitor = new StorageUsageMonitor({root: ROOT, ledgerEnabled: true, store, now: () => now, onChange() {},
    rootFiles: async () => { throw new Error("this walker already decided attribution"); },
    listDirectories: async () => {
      const listing = {directories: new Map([["", now], ["archives", now - 10]]), partial: null};
      const attribution = now === 1000 ? accountRoot(listing, new Map([["", 10]])) : totalOnly(listing);
      return {...listing, ...attribution};
    },
  });
  await monitor.measure();
  assert.equal(store.latestReconcile()?.detail.adopted, true);
  const saved = store.readUnits();
  now = 2000;
  await monitor.measure();
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "complete");
  assert.equal(row.detail.adopted, false);
  assert.equal(row.driftBytes, 1000);
  assert.deepEqual(store.readUnits(), saved);
  assert.equal(monitor.usage().updatedAt, 1000);
});

test("root-files-first du rejects a newly visible directory outside its operands", async t => {
  const root = tempDir("ledger-missing-operand-");
  mkdirSync(join(root, "links"));
  writeFileSync(join(root, "file"), Buffer.alloc(8192, 1));
  linkSync(join(root, "file"), join(root, "links", "alias"));
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  const deps = {root, ledgerEnabled: true, now: () => now, onChange() {}};
  const monitor = new StorageUsageMonitor({...deps, store});
  await monitor.measure();
  const before = monitor.usage();
  const units = store.readUnits();
  const bin = tempDir("ledger-missing-operand-bin-");
  const {executableLocator} = await import("../src/server/executables/locator.ts");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
    resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh", "set -eu", "for last do :; done", 'test "${last##*/}" = links',
    'mkdir "${last%/*}/archives"', 'dd if=/dev/zero of="${last%/*}/archives/data" bs=1024 count=64 2>/dev/null',
    'exec /usr/bin/du "$@"',
  ].join("\n"), {mode: 0o755});
  now = 2000;
  await monitor.measure();
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "failed");
  assert.equal(row.detail.adopted, false);
  assert.equal(row.finishedAt, now);
  assert.match(monitor.usage().error ?? "", /archives/);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.deepEqual(saved.readUnits(), units);
    assert.equal(saved.readRetainedWalk(), null);
    const restored = new StorageUsageMonitor({...deps, store: saved}).usage();
    assert.equal(restored.totalBytes, before.totalBytes);
    assert.equal(restored.updatedAt, before.updatedAt);
  } finally { reopened.close(); }
});

test("explicit root operands distinguish post-walk shrinkage from walked drift", async t => {
  const root = tempDir("ledger-explicit-drift-");
  const archives = join(root, "archives");
  mkdirSync(archives);
  const file = join(root, "shared");
  writeFileSync(file, Buffer.alloc(64 * 1024, 1));
  linkSync(file, join(archives, "alias"));
  const bytes = lstatSync(file).blocks * 512;
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, store, onChange() {}});
  await monitor.measure();
  const original = monitor.usage();
  assert.ok(original.totalBytes && bytes > 0);
  const bin = tempDir("ledger-explicit-drift-bin-");
  const {executableLocator} = await import("../src/server/executables/locator.ts");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
    resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh", "set -eu", "for last do :; done", 'test "${last##*/}" = archives',
    '/usr/bin/du "$@"', ': > "${last%/*}/shared"',
  ].join("\n"), {mode: 0o755});
  await monitor.measure();
  const row = store.latestReconcile()!;
  assert.equal(row.detail.adopted, true);
  assert.equal(row.walkedBytes, original.totalBytes);
  assert.equal(row.absDriftBytes, 0);
  assert.equal(row.detail.keptDeltaBytes, -bytes);
  assert.equal(monitor.usage().totalBytes, original.totalBytes - bytes);
});

for (const timing of ["before", "after", "after the first"]) {
  const first = timing === "after the first";
  test(`a root file operand replaced ${timing} du is restored with the last proven measurement`, async t => {
    const root = tempDir("ledger-replaced-operand-");
    const archives = join(root, "archives");
    const links = join(root, "links");
    mkdirSync(links);
    writeFileSync(archives, Buffer.alloc(4096, 1));
    writeFileSync(join(root, "shared"), Buffer.alloc(8192, 1));
    linkSync(join(root, "shared"), join(links, "alias"));

    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_update");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const deps = {root, ledgerEnabled: true, now: () => now, onChange() {}};
    const monitor = new StorageUsageMonitor({...deps, store});
    const initialBytes = [root, links, archives, join(root, "shared")].reduce((sum, path) => sum + lstatSync(path).blocks * 512, 0);
    if (!first) await monitor.measure();
    const before = monitor.usage();
    const units = store.readUnits();
    assert.equal(before.totalBytes, first ? null : initialBytes);

    const bin = tempDir("ledger-replaced-operand-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", "for last do :; done",
      'test "${last##*/}" = links', 'root="${last%/*}"',
      ...(timing !== "before" ? ['/usr/bin/du "$@"'] : []),
      'mv "$root/archives" "${0%/*}/original"',
      'mkdir -p "$root/archives/child"',
      'dd if=/dev/zero of="$root/archives/child/payload" bs=1024 count=64 2>/dev/null',
      ...(timing === "before" ? ['exec /usr/bin/du "$@"'] : []),
    ].join("\n"), {mode: 0o755});
    now = 2000;
    await monitor.measure();
    const archivedBytes = (lstatSync(archives).blocks + lstatSync(join(archives, "child")).blocks + lstatSync(join(archives, "child/payload")).blocks) * 512;
    const total = (lstatSync(root).blocks + lstatSync(links).blocks + lstatSync(join(root, "shared")).blocks) * 512 + archivedBytes;
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(row.detail.adopted, timing === "before");
    assert.equal(row.walkedBytes, timing === "before" ? total : initialBytes);
    assert.equal(row.driftBytes, first ? null : row.walkedBytes! - initialBytes);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new StorageLedgerStore(reopened);
      const restored = new StorageUsageMonitor({...deps, store: saved}).usage();
      if (first) {
        assert.equal(saved.lastAdoption(), null);
        assert.deepEqual(saved.readUnits(), []);
        assert.equal(saved.readRetainedWalk()?.measurement.totalBytes, initialBytes);
        for (const usage of [monitor.usage(), restored]) {
          assert.equal(usage.totalBytes, initialBytes);
          assert.equal(usage.measuredAt, now);
          assert.equal(usage.updatedAt, now);
          assert.equal(usage.categories.find(category => category.id === "other")?.bytes, initialBytes);
        }
        await monitor.setLedgerEnabled(false);
        assert.equal(monitor.usage().totalBytes, null);
        return;
      }
      if (timing === "after") {
        assert.equal(row.absDriftBytes, 0);
        assert.deepEqual(row.detail.topUnits, []);
        assert.deepEqual(saved.readUnits(), units);
        assert.equal(saved.lastAdoption()?.finishedAt, before.measuredAt);
        assert.equal(restored.totalBytes, before.totalBytes);
        assert.equal(restored.updatedAt, before.updatedAt);
        assert.deepEqual(restored.categories, before.categories);
        return;
      }
      const replacement = saved.readUnits().find(unit => unit.key === "archives");
      assert.equal(replacement?.topLevelDirectory, true);
      assert.equal(replacement.bytes, archivedBytes);
      assert.equal(restored.totalBytes, total);
      assert.equal(restored.categories.find(category => category.id === "archives")?.bytes, archivedBytes);
      assert.equal(restored.updatedAt, now);
    } finally { reopened.close(); }
  });
}

for (const scenario of ["first", "rejection", "refresh", "shrink"]) {
  const reject = scenario === "rejection";
  const shrink = scenario === "shrink";
  const refresh = shrink || scenario === "refresh";
  test(`ambiguous ${refresh ? "newer" : "first"} plain walk ${reject ? "rolls back a rejected retained write" : "retains its walked total and age"} after root-file ${shrink ? "shrinkage" : "growth"}`, async t => {
    const root = tempDir("ledger-first-growth-");
    const file = join(root, "harness.db");
    writeFileSync(file, Buffer.alloc(8192, 1));
    const initial = (lstatSync(root).blocks + lstatSync(file).blocks) * 512;
    const bin = tempDir("ledger-first-growth-bin-");
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);

    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", "for root do :; done",
      ...(shrink ? [': > "$root/harness.db"'] : []), '/usr/bin/du "$@"',
      ...(shrink ? [] : ['dd if=/dev/zero bs=1024 count=64 >> "$root/harness.db" 2>/dev/null']),
    ].join("\n"), {mode: 0o755});
    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_update");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const deps = {root, ledgerEnabled: true, now: () => now, onChange() {}};
    const monitor = new StorageUsageMonitor({...deps, store});
    if (refresh) {
      await monitor.measure();
      assert.equal(monitor.usage().totalBytes, initial);
      if (!shrink) writeFileSync(join(root, "new-data"), Buffer.alloc(16 * 1024, 1));
      now = 2000;
    }
    const units = store.readUnits();
    const adoption = store.lastAdoption();
    const expected = (lstatSync(root).blocks + (shrink ? 0 : lstatSync(file).blocks) + (refresh && !shrink ? lstatSync(join(root, "new-data")).blocks : 0)) * 512;
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) =>
      resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    const reader = new DatabaseSync(join(stateHome, "harness.db"), {readOnly: true});
    const readerStore = new StorageLedgerStore(reader);
    const visibleFinishes: Array<number | null | undefined> = [];
    const save = store.saveRetainedWalk.bind(store);
    t.mock.method(store, "saveRetainedWalk", (...args: Parameters<typeof save>) => {
      visibleFinishes.push(readerStore.latestReconcile()?.finishedAt);
      return save(...args);
    });
    if (reject) db.exec(`CREATE TEMP TRIGGER reject_retained BEFORE INSERT ON storage_retained_walk
      BEGIN SELECT RAISE(ABORT, 'retained completion rejected'); END`);
    try { await monitor.measure(); }
    finally {
      reader.close();
      if (reject) db.exec("DROP TRIGGER reject_retained");
    }
    assert.deepEqual(visibleFinishes, [null]);
    if (shrink) assert.ok(expected < initial);
    else assert.ok(lstatSync(file).blocks * 512 > expected);
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, reject ? "failed" : "complete");
    assert.equal(row.walkedBytes, expected);
    assert.equal(row.detail.adopted, false);
    assert.equal(row.driftBytes, refresh ? expected - initial : null);
    now = 5000;
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new StorageLedgerStore(reopened);
      assert.deepEqual(saved.readUnits(), units);
      assert.deepEqual(saved.lastAdoption(), adoption);
      if (reject) {
        assert.match(monitor.usage().error ?? "", /retained completion rejected/);
        assert.equal(saved.readRetainedWalk(), null);
        assert.equal(saved.latestReconcile()?.outcome, "failed");
        assert.equal(saved.latestReconcile()?.walkedBytes, expected);
        assert.equal(new StorageUsageMonitor({...deps, store: saved}).usage().totalBytes, null);
        return;
      }
      for (const usage of [monitor.usage(), new StorageUsageMonitor({...deps, store: saved}).usage()]) {
        assert.equal(usage.totalBytes, expected);
        assert.equal(usage.measuredAt, refresh ? 2000 : 1000);
        assert.equal(usage.updatedAt, refresh ? 2000 : 1000);
        assert.equal(usage.categories.reduce((sum, c) => sum + c.bytes, 0), expected);
      }
      assert.equal(saved.readRetainedWalk()?.measurement.totalBytes, expected);
    } finally { reopened.close(); }
  });
}

test("walk-only history excludes drift from moving a shared inode's charge to its nested alias", async () => {
  const root = tempDir("ledger-alias-drift-");
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const nested = join(root, "archives");
  mkdirSync(nested);
  const file = join(root, "harness.db");
  writeFileSync(file, Buffer.alloc(256 * 1024, 1));
  linkSync(file, join(nested, "alias"));
  const seed = new StorageUsageMonitor({root, ledgerEnabled: true, store, onChange() {}});
  await seed.measure();
  const saved = store.readUnits();
  const shared = lstatSync(file).blocks * 512;
  assert.ok(shared > 0);
  assert.equal(saved.find(u => u.key === "harness.db")?.bytes, shared);
  const total = seed.usage().totalBytes!;
  const directory = saved.find(u => u.key === "archives")!.bytes;

  // Supply the legal du traversal that visits archives/alias first, independent
  // of platform readdir order. Use the real closing hard-link inventory.
  let growth = 0;
  const off = new StorageUsageMonitor({root, store, onChange() {}, listDirectories: async () => fixtureListing({
    directories: new Map([["", total + growth], ["archives", directory + shared + growth]]),
    partial: null,
  })});
  for (const added of [false, true]) {
    if (added) {
      const extra = join(nested, "new-file");
      writeFileSync(extra, Buffer.alloc(32 * 1024, 1));
      growth = lstatSync(extra).blocks * 512;
      assert.ok(growth > 0);
    }
    await off.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(row.ledgerBytes, total);
    assert.equal(row.walkedBytes, total + growth);
    assert.equal(off.usage().totalBytes, total + growth);
    assert.equal(row.driftBytes, growth);
    assert.equal(row.absDriftBytes, growth);
    assert.deepEqual(row.detail.byCategory, {});
    assert.deepEqual(row.detail.topUnits, []);
    assert.deepEqual(store.readUnits(), saved);
  }
});

test("walk-only history excludes a nested alias removed between du and closing inventory", async t => {
  const root = tempDir("storage-unlinked-alias-");
  const nested = join(root, "archives");
  const file = join(root, "harness.db");
  mkdirSync(nested);
  writeFileSync(file, Buffer.alloc(64 * 1024, 1));
  linkSync(file, join(nested, "alias"));
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {}});
  await monitor.measure();
  const units = store.readUnits();
  const shared = lstatSync(file).blocks * 512;
  assert.ok(shared > 0);
  assert.equal(units.find(unit => unit.key === "harness.db")?.bytes, shared);
  const total = monitor.usage().totalBytes!;
  const archives = units.find(unit => unit.key === "archives")!.bytes + shared;
  await monitor.setLedgerEnabled(false);

  // Emit a plain-du listing that counted the alias under Archives, then unlink
  // that name before the monitor can inspect the root file's link count again.
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const bin = tempDir("storage-unlinked-alias-bin-");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (command: string) =>
    resolve(command, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh",
    "for root do :; done",
    `printf '%s\\t%s\\n' ${archives / 1024} "$root/archives" ${total / 1024} "$root"`,
    'unlink "$root/archives/alias"',
  ].join("\n"), {mode: 0o755});
  await monitor.measure();
  assert.equal(lstatSync(file).nlink, 1);
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "complete");
  assert.equal(row.walkedBytes, total);
  assert.equal(row.ledgerBytes, total);
  assert.equal(row.driftBytes, 0);
  assert.equal(row.absDriftBytes, 0);
  assert.deepEqual(row.detail.byCategory, {});
  assert.deepEqual(row.detail.topUnits, []);
  assert.deepEqual(store.readUnits(), units);
});

test("live storage flag toggles preserve slot removal in the display and SQLite without another walk", async () => {
  const db = openDb();
  const store = new StorageLedgerStore(db);
  const slot = "worktree-pools/p/1";
  for (const [startEnabled, removeEnabled] of [[true, true], [true, false], [false, false]] as const) {
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_update; DELETE FROM storage_ledger_adoption");
    let present = true;
    let walks = 0;
    let slotSize = 0;
    const deps = {root: ROOT, store, onChange() {}, ledgerEnabled: startEnabled,
      rootFiles: async () => new Map([["", 0]]), slotPresent: () => present,
      listDirectories: async () => {
        walks++;
        return fixtureListing({directories: new Map([["", 10 + slotSize], ["worktree-pools", 10 + slotSize], ["worktree-pools/p", 10 + slotSize], [slot, slotSize]]), partial: null});
      }};
    const monitor = new StorageUsageMonitor(deps);
    await monitor.measure();
    monitor.setLedgerEnabled(removeEnabled);
    present = false;
    monitor.forgetRemovedSlots();
    const check = (m: typeof monitor) => {
      assert.equal(m.usage().totalBytes, 10);
      assert.equal(m.usage().categories.find(c => c.id === "pools")?.bytes, 10);
      assert.deepEqual(m.usage().pools, [{name: "p", bytes: 10}]);
      assert.equal(m.slotBytes(ROOT + "/" + slot), null);
    };
    check(monitor);
    for (const enabled of [false, true, false, true]) {
      await monitor.setLedgerEnabled(enabled);
      check(monitor);
      await new Promise(resolve => setImmediate(resolve));
      check(monitor);
    }
    assert.equal(walks, 1);
    assert.equal(store.readUnits().some(unit => unit.key === slot), false);
    check(new StorageUsageMonitor({...deps, ledgerEnabled: true}));

    // A genuinely newer walk-only measurement can reuse the same slot path.
    monitor.setLedgerEnabled(false);
    present = true;
    slotSize = 70;
    await monitor.measure();
    monitor.setLedgerEnabled(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(monitor.slotBytes(ROOT + "/" + slot), 70);
    assert.equal(store.readUnits().find(unit => unit.key === slot)?.bytes, 70);
    assert.equal(walks, 2);
  }
});

test("toggling the preview keeps the origin of the saved measurement until another daemon restores it", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const deps = {root: ROOT, ledgerEnabled: true, store, onChange() {},
    listDirectories: async () => fixtureListing({directories: new Map([["", 24], ["archives", 24]]), partial: null}),
    rootFiles: async () => new Map([["", 0]])};
  const live = new StorageUsageMonitor(deps);
  await live.measure();
  const savedAt = live.usage().measuredAt;
  for (const monitor of [live, new StorageUsageMonitor(deps)]) {
    await monitor.setLedgerEnabled(false);
    await monitor.setLedgerEnabled(true);
    assert.equal(monitor.usage().totalBytes, 24);
    assert.equal(monitor.usage().updatedAt, savedAt);
    assert.equal(monitor.usage().tracking?.restored, monitor !== live);
  }
});

test("reactivation applies a removal observed before the first walk of a restarted daemon", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const slot = "worktree-pools/p/1";
  let now = 1000;
  const deps = {root: ROOT, ledgerEnabled: true, store, onChange() {}, now: () => now, slotPresent: () => false,
    rootFiles: async () => new Map([["", 0]]), listDirectories: async () => fixtureListing({
      directories: new Map([["", 10], ["worktree-pools", 10], ["worktree-pools/p", 10], [slot, 0]]), partial: null,
    })};
  await new StorageUsageMonitor(deps).measure();
  const restarted = new StorageUsageMonitor(deps);
  await restarted.setLedgerEnabled(false);
  assert.equal(restarted.usage().totalBytes, null);
  now = 2000;
  restarted.forgetRemovedSlots();
  assert.equal(restarted.usage().totalBytes, null);
  await restarted.setLedgerEnabled(true);
  assert.equal(store.readUnits().some(unit => unit.key === slot), false);
  assert.equal(restarted.usage().totalBytes, 10);
  assert.equal(restarted.usage().updatedAt, now);
});

async function removeMeasuredSlotBeforeFlush(t: TestContext) {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const slot = "worktree-pools/p/1";
  let present = true;
  const deps = {root: ROOT, ledgerEnabled: true, store, monotonicNow: Date.now, onChange() {}, slotPresent: () => present,
    volume: async () => ({totalBytes: 100, freeBytes: 50}),
    rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => fixtureListing({
      directories: new Map([["", 10], ["worktree-pools", 10], ["worktree-pools/p", 10], [slot, 0]]), partial: null,
    })};
  const monitor = new StorageUsageMonitor(deps);
  await monitor.measure();
  assert.equal(monitor.usage().totalBytes, 10);
  const stop = monitor.start({firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000});
  const measuredAt = Date.now();
  t.mock.timers.tick(1234);
  const removedAt = Date.now();
  present = false;
  monitor.forgetRemovedSlots();
  assert.equal(monitor.usage().updatedAt, removedAt);
  assert.equal(monitor.usage().totalBytes, 10);
  assert.equal(store.readUnits().find(unit => unit.key === slot)?.bytes, 0);
  const checkReopened = (removed = true, lastStart = measuredAt) => {
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new StorageLedgerStore(reopened);
      assert.equal(saved.readUnits().some(unit => unit.key === slot), !removed);
      const restored = new StorageUsageMonitor({...deps, store: saved});
      assert.equal(restored.usage().totalBytes, 10);
      assert.equal(restored.usage().updatedAt, removed ? removedAt : measuredAt);
      assert.equal(restored.usage().measuredAt, measuredAt);
      assert.equal(restored.usage().startedAt, lastStart);
      assert.equal(restored.usage().tracking?.restored, true);
      assert.equal(restored.slotBytes(join(ROOT, slot)), removed ? null : 0);
    } finally {
      reopened.close();
    }
  };
  return {db, store, monitor, slot, stop, checkReopened};
}

test("shutdown persists a slot removal before the first periodic flush", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const {stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
  stop();
  checkReopened();
});

test("shutdown logs a rejected ledger flush and hands off the schedule with the last committed total", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const {db, store, monitor, stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
  db.exec(`CREATE TEMP TRIGGER reject_shutdown_flush BEFORE INSERT ON storage_ledger_update
    BEGIN SELECT RAISE(ABORT, 'shutdown timestamp rejected'); END`);
  try {
    const warning = t.mock.method(console, "warn");
    assert.equal(store.scheduleBaseline("previous"), null);
    assert.doesNotThrow(stop);
    assert.ok(warning.mock.calls.some(call => call.arguments.join(" ").includes("shutdown timestamp rejected")));
    assert.equal(store.scheduleBaseline("previous"), 100_000);
    assert.equal(monitor.usage().totalBytes, 10);
    checkReopened(false);
  } finally { db.exec("DROP TRIGGER reject_shutdown_flush"); }
});

test("walk-only shutdown completes its handoff when the pending deactivation flush fails again", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const {db, store, monitor, stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
  db.exec(`CREATE TEMP TRIGGER reject_pending_flush BEFORE DELETE ON storage_units
    BEGIN SELECT RAISE(ABORT, 'slot removal rejected'); END`);
  try {
    assert.throws(() => monitor.setLedgerEnabled(false), /slot removal rejected/);
    assert.equal(monitor.usage().tracking?.mode, "walk-only");
    assert.equal(store.scheduleBaseline("previous"), null);
    const lastStart = Date.now();
    await monitor.measure();
    const successor = new SqliteStorageLedgerStore(db, {current: "successor", previous: "test"});
    const writes = t.mock.method(store, "writeUnits");
    const warnings = t.mock.method(console, "warn");
    assert.doesNotThrow(stop);
    assert.equal(writes.mock.callCount(), 1);
    assert.match(String(writes.mock.calls[0]?.error), /slot removal rejected/);
    assert.ok(warnings.mock.calls.some(call => call.arguments.join(" ").includes("slot removal rejected")));
    assert.equal(successor.scheduleBaseline("previous"), lastStart);
    checkReopened(false, lastStart);
  } finally {
    db.exec("DROP TRIGGER reject_pending_flush");
    stop();
  }
});

test("a failed periodic flush retries the slot removal on the next interval", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const {db, store, monitor, slot, stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
  try {
    db.exec(`CREATE TEMP TRIGGER reject_removal BEFORE DELETE ON storage_units
      BEGIN SELECT RAISE(ABORT, 'periodic removal rejected'); END`);
    const write = t.mock.method(store, "writeUnits");
    t.mock.timers.tick(30_000);
    assert.match(String(write.mock.calls[0]?.error), /periodic removal rejected/);
    assert.equal(monitor.usage().totalBytes, 10);
    assert.equal(monitor.slotBytes(join(ROOT, slot)), null);
    assert.equal(store.readUnits().find(unit => unit.key === slot)?.bytes, 0);

    checkReopened(false);
    db.exec("DROP TRIGGER reject_removal");
    t.mock.timers.tick(30_000);
    assert.equal(write.mock.callCount(), 2);
    checkReopened();
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_removal");
    stop();
  }
});

for (const [rejected, operation] of [["deletion", "DELETE ON storage_units"], ["timestamp", "INSERT ON storage_ledger_update"]]) {
  test(`a rejected deactivation flush (${rejected}) switches to walk-only and can retry the removal`, async t => {
    t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
    const {db, monitor, stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
    try {
      db.exec(`CREATE TEMP TRIGGER reject_deactivation BEFORE ${operation}
        BEGIN SELECT RAISE(ABORT, 'deactivation removal rejected'); END`);
      assert.throws(() => monitor.setLedgerEnabled(false), /deactivation removal rejected/);
      assert.equal(monitor.usage().tracking?.mode, "walk-only");
      assert.equal(monitor.usage().totalBytes, 10);
      assert.equal(monitor.usage().updatedAt, undefined);
      checkReopened(false);

      db.exec("DROP TRIGGER reject_deactivation");
      t.mock.timers.tick(1000);
      monitor.setLedgerEnabled(false);
      assert.equal(monitor.usage().tracking?.mode, "walk-only");
      assert.equal(monitor.usage().totalBytes, 10);
      checkReopened();
    } finally {
      db.exec("DROP TRIGGER IF EXISTS reject_deactivation");
      stop();
    }
  });
}

test("deactivation retries a rejected scheduling baseline deletion after the slot flush commits", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const {db, store, monitor, stop, checkReopened} = await removeMeasuredSlotBeforeFlush(t);
  try {
    const unitWrites = t.mock.method(store, "writeUnits");
    const baseline = store.scheduleBaseline();
    assert.equal(baseline, 100_000);
    db.exec(`CREATE TEMP TRIGGER reject_schedule_clear BEFORE DELETE ON storage_schedule
      BEGIN SELECT RAISE(ABORT, 'schedule deletion rejected'); END`);
    assert.throws(() => monitor.setLedgerEnabled(false), /schedule deletion rejected/);
    assert.equal(monitor.usage().tracking?.mode, "walk-only");
    assert.equal(store.scheduleBaseline(), baseline);
    checkReopened();
    assert.equal(unitWrites.mock.callCount(), 1);

    db.exec("DROP TRIGGER reject_schedule_clear");
    monitor.setLedgerEnabled(false);
    assert.equal(monitor.usage().tracking?.mode, "walk-only");
    assert.equal(store.scheduleBaseline(), null);
    assert.equal(unitWrites.mock.callCount(), 1, "retry only the schedule deletion");
    assert.equal(monitor.usage().totalBytes, 10);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_schedule_clear");
    stop();
  }
});

test("the history adoption marker follows the unit write committed with the attempt", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, now: () => 1000,
    onChange() {}, rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => fixtureListing({directories: new Map([["", 10], ["archives", 10]]), partial: null})});
  await monitor.measure();
  const seed = store.latestReconcile()!;
  const archives = store.readUnits().find(unit => unit.key === "archives")!;
  const row = {...seed, startedAt: 2000, finishedAt: 2010, durationMs: 10, walkedBytes: 20};
  // Even a caller holding a completed record can only insert an unfinished start.
  const start = {...row, nextIntervalMs: row.detail.nextIntervalMs, nextIntervalHours: row.detail.nextIntervalHours!};
  const id = store.appendReconcile(start, true);
  const unfinished = store.latestReconcile()!;
  assert.equal(unfinished.finishedAt, null);
  assert.equal(unfinished.walkedBytes, null);
  assert.equal(unfinished.detail.adopted, false);
  assert.equal(store.scheduleBaseline(), 2000);
  const completion = {...row, startedAt: 1990, detail: {...row.detail, adopted: false}};
  const committed = store.finishReconcile(id, completion, {
    kind: "adopt", changed: [{...archives, bytes: 20, measuredAt: 2010}], removedKeys: [],
    partial: null,
  });
  assert.deepEqual(committed, store.latestReconcile());
  assert.equal(committed.detail.adopted, true);
  assert.equal(store.readUnits().find(unit => unit.key === "archives")?.bytes, 20);
  const adopted = store.lastAdoption();
  assert.deepEqual(adopted, {startedAt: 2000, finishedAt: 2010, durationMs: 10});

  const next = store.appendReconcile({...start, startedAt: 3000});
  const historyOnly = store.finishReconcile(next, {...row, finishedAt: 3010, detail: {...row.detail, adopted: true}});
  assert.deepEqual(historyOnly, store.latestReconcile());
  assert.equal(store.latestReconcile()?.detail.adopted, false);
  assert.equal(store.latestReconcile()?.detail.adoptedUnits, 0);
  assert.deepEqual(store.lastAdoption(), adopted);
});

test("an error publishing adopted units does not retry the committed walk completion", async t => {
  const db = openDb();
  const store = new StorageLedgerStore(db);
  const finish = t.mock.method(store, "finishReconcile");
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, now: () => 4000,
    onChange() {}, rootFiles: async () => new Map([["", 4]]),
    listDirectories: async () => fixtureListing({directories: new Map([["", 24], ["archives", 20]]), partial: null})});
  const {StorageLedger} = await import("../src/server/storage-ledger.ts");
  t.mock.method(StorageLedger.prototype, "markSaved", () => { throw new Error("fixture publication failure"); });
  await monitor.measure();
  assert.equal(monitor.usage().error, "fixture publication failure");
  assert.equal(finish.mock.callCount(), 1);
  const committed = store.latestReconcile()!;
  assert.equal(committed.detail.adopted, true);
  assert.equal(committed.walkedBytes, 24);
  assert.equal(committed.outcome, "complete");
  assert.equal(monitor.usage().reconcile?.finishedAt, committed.finishedAt);
});

test("Storage records monotonic walk duration after a backward clock correction, including after SQLite reopen", async t => {
  const {StorageViewSchema} = await import("../src/shared/storage-health.ts");
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  let now = 2000;
  let ticks = 50;
  const log = t.mock.method(console, "info");
  const deps = {root: ROOT, ledgerEnabled: true, now: () => now, monotonicNow: () => ticks, onChange() {},
    rootFiles: async () => new Map([["", 24]]),
    listDirectories: async () => {
      now = 1000;
      ticks += 125;
      return fixtureListing({directories: new Map([["", 24]]), partial: null});
    }};
  const monitor = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(db)});
  await monitor.measure();
  assert.ok(log.mock.calls.some(call => String(call.arguments[0]).includes("outcome=complete duration_ms=125 ")));
  const checkResponse = async (usage: InstanceType<typeof StorageUsageMonitor>, restored: boolean) => {
    const storageHealth = new StorageHealthService({
      backups: {status: () => databaseBackupStatusFrom(undefined), keptCopies: () => []}, usage, publish() {},
    });
    const response = await app({storageHealth}).request("/api/storage", {headers: HEADERS});
    assert.equal(response.status, 200);
    const view = StorageViewSchema.parse(await response.json()).health.usage;
    assert.equal(view.tracking?.restored, restored);
    assert.equal(view.totalBytes, 24);
    assert.equal(view.measuredAt, 1000);
    assert.equal(view.durationMs, 125);
    assert.equal(view.reconcile?.startedAt, 2000);
    assert.equal(view.reconcile?.finishedAt, 1000);
    assert.equal(view.reconcile?.durationMs, 125);
  };
  await checkResponse(monitor, false);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.equal(saved.latestReconcile()?.durationMs, 125);
    await checkResponse(new StorageUsageMonitor({...deps, store: saved}), true);
  } finally {
    reopened.close();
  }
});

test("a full walk after clock rollback replaces the saved unit size and measurement time on SQLite reopen", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 5000;
  let bytes = 80;
  const deps = {root: ROOT, ledgerEnabled: true, now: () => now, onChange() {},
    rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => {
      now += 20;
      return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
    }};
  const monitor = new StorageUsageMonitor({...deps, store});
  await monitor.measure();
  assert.equal(monitor.usage().totalBytes, 80);
  assert.equal(monitor.usage().measuredAt, 5020);
  const firstSequence = monitor.usage().reconcile?.sequence;
  assert.ok(firstSequence !== undefined);

  bytes = 36;
  now = 4000;
  await monitor.measure();
  assert.equal(monitor.usage().totalBytes, 36);
  const secondSequence = monitor.usage().reconcile?.sequence;
  assert.ok(secondSequence !== undefined && secondSequence > firstSequence);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    const archives = saved.readUnits().find(unit => unit.key === "archives");
    assert.equal(archives?.bytes, 36);
    assert.equal(archives?.measuredAt, 4020);
    const restored = new StorageUsageMonitor({...deps, store: saved}).usage();
    assert.equal(restored.tracking?.restored, true);
    assert.equal(restored.totalBytes, 36);
    assert.equal(restored.measuredAt, 4020);
    assert.equal(restored.updatedAt, 4020);
    assert.equal(restored.reconcile?.sequence, secondSequence);
    assert.equal(restored.reconcile?.driftBytes, -44);
    assert.equal(restored.reconcile?.absDriftBytes, 44);
  } finally {
    reopened.close();
  }
});

test("successful walk history reports elapsed time and signed and absolute drift in both flag modes", async () => {
  const { StorageReconcilesSchema } = await import("../src/shared/storage-health.ts");
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  let archives = 40;
  let uploads = 20;
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, ledgerEnabled: true, now: () => now, monotonicNow: () => now, onChange() {},
    rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => {
      now += 37;
      return fixtureListing({directories: new Map([["", archives + uploads], ["archives", archives], ["uploads", uploads]]), partial: null});
    },
  });
  await monitor.measure();
  const routes = app({storageUsage: monitor});
  for (const enabled of [true, false]) {
    monitor.setLedgerEnabled(enabled);
    const before = store.readUnits();
    const adoption = store.lastAdoption();
    archives += enabled ? 15 : -10;
    uploads += enabled ? -5 : 6;
    now = enabled ? 2000 : 3000;
    const start = now;
    await monitor.measure("scheduled");
    const response = await routes.request("/api/storage/reconciles", {headers: HEADERS});
    assert.equal(response.status, 200);
    const [walk] = StorageReconcilesSchema.parse(await response.json()).reconciles;
    assert.ok(walk);
    assert.equal(walk.startedAt, start);
    assert.equal(walk.finishedAt, start + 37);
    assert.equal(walk.durationMs, 37);
    assert.equal(monitor.usage().reconcile?.durationMs, 37);
    assert.equal(walk.trigger, "scheduled");
    assert.equal(walk.outcome, "complete");
    assert.equal(walk.ledgerBytes, enabled ? 60 : 70);
    assert.equal(walk.walkedBytes, enabled ? 70 : 66);
    assert.equal(walk.driftBytes, enabled ? 10 : -4);
    assert.equal(walk.absDriftBytes, enabled ? 20 : 16);
    assert.equal(walk.detail.adopted, enabled);
    assert.equal(monitor.usage().totalBytes, walk.walkedBytes);
    if (!enabled) {
      assert.equal(monitor.usage().reconcile?.driftBytes, null);
      assert.deepEqual(store.readUnits(), before);
      assert.deepEqual(store.lastAdoption(), adoption);
    }
  }
});

test("full walk history records root-file growth and shrinkage in both flag modes", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const root = tempDir("storage-root-file-drift-");
  const file = join(root, "harness.db");
  const resize = (kib: number) => {
    writeFileSync(file, Buffer.alloc(kib * 1024, 1));
    return lstatSync(file).blocks * 512;
  };
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {}});
  let baseline = resize(64);
  await monitor.measure();
  for (const [enabled, kib] of [[true, 256], [false, 32]] as const) {
    monitor.setLedgerEnabled(enabled);
    const measured = resize(kib);
    const delta = measured - baseline;
    assert.ok(enabled ? delta > 0 : delta < 0);
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(row.walkedBytes! - row.ledgerBytes!, delta);
    assert.equal(row.driftBytes, delta);
    assert.equal(row.absDriftBytes, Math.abs(delta));
    assert.deepEqual(row.detail.byCategory, {database: delta});
    assert.deepEqual(row.detail.topUnits, [{key: "harness.db", bytes: delta}]);
    assert.equal(row.detail.keptDeltaBytes, 0);
    if (enabled) baseline = measured;
    assert.equal(store.readUnits().find(unit => unit.key === "harness.db")?.bytes, baseline);
  }
});

test("walk-only du publishes the measurement and aggregate drift when the opening root inventory fails", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const kib = 1024;
  store.writeUnits(["archives", "uploads"].map(key => ({
    key, bytes: 8 * kib, measuredAt: 1000, source: "reconcile", walkMs: null, intervalMs: null,
    topLevelDirectory: true,
  })), []);
  const units = store.readUnits();
  const root = join(tempDir("opening-inventory-"), "state");
  const bin = tempDir("opening-inventory-bin-");
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (command: string) =>
    resolve(command, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  // The root is absent for the opening lstat. Make it readable for the closing
  // inventory, so only the opening failure can require an aggregate comparison.
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh", "set -eu", "for root do :; done",
    '[ ! -e "$root" ]',
    'mkdir -p "$root/archives" "$root/uploads"',
    'printf "2\\t%s/archives\\n10\\t%s/uploads\\n12\\t%s\\n" "$root" "$root" "$root"',
  ].join("\n"), {mode: 0o755});
  const monitor = new StorageUsageMonitor({root, store, onChange() {}});
  await monitor.measure();
  const usage = monitor.usage();
  assert.equal(usage.tracking?.mode, "walk-only");
  assert.equal(usage.totalBytes, 12 * kib);
  assert.equal(usage.error, null);
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "complete");
  assert.equal(row.finishedAt, usage.measuredAt);
  assert.equal(row.ledgerBytes, 16 * kib);
  assert.equal(row.walkedBytes, 12 * kib);
  assert.equal(row.driftBytes, -4 * kib);
  assert.equal(row.absDriftBytes, 4 * kib);
  assert.deepEqual(row.detail.byCategory, {});
  assert.deepEqual(row.detail.topUnits, []);
  assert.deepEqual(store.readUnits(), units);
});

test("ledger opening inventory failure finishes history without launching du or refreshing the saved measurement", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const fixture = tempDir("ledger-opening-inventory-");
  const root = join(fixture, "state");
  mkdirSync(root);
  writeFileSync(join(root, "payload"), Buffer.alloc(64 * 1024, 1));

  // Record actual launches outside the measured directory, including the seed walk.
  writeFileSync(join(fixture, "du"), [
    "#!/bin/sh", 'echo walk >> "${0%/*}/launches"', 'exec /usr/bin/du "$@"',
  ].join("\n"), {mode: 0o755});
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (command: string) =>
    resolve(command, {env: {...process.env, PATH: fixture + ":" + process.env.PATH}}));
  const launches = () => readFileSync(join(fixture, "launches"), "utf8");
  let now = 1000;
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, now: () => now, monotonicNow: () => now, onChange() {}});
  await monitor.measure();
  const saved = monitor.usage();
  assert.ok(saved.totalBytes && saved.totalBytes > 0);
  assert.equal(saved.updatedAt, 1000);
  assert.equal(store.latestReconcile()?.detail.adopted, true);
  assert.equal(launches(), "walk\n");

  renameSync(root, join(fixture, "moved-state"));
  now = 2000;
  const checking = monitor.measure();
  now += 37;
  await checking;
  assert.equal(launches(), "walk\n");
  const usage = monitor.usage();
  assert.equal(usage.measuring, false);
  assert.match(usage.error ?? "", /ENOENT.*lstat/);
  assert.equal(usage.totalBytes, saved.totalBytes);
  assert.equal(usage.measuredAt, 1000);
  assert.equal(usage.updatedAt, 1000);
  assert.deepEqual(store.lastAdoption(), {startedAt: 1000, finishedAt: 1000, durationMs: 0, resolvedRoot: join(realpathSync(fixture), "state")});
  const [failed, seed] = store.listReconciles(2);
  assert.equal(seed?.outcome, "complete");
  assert.equal(failed?.outcome, "failed");
  assert.equal(failed.startedAt, 2000);
  assert.equal(failed.finishedAt, 2037);
  assert.equal(failed.walkedBytes, null);
  assert.equal(failed.driftBytes, null);
  assert.equal(failed.detail.adopted, false);
});

test("a partial walk after clock rollback keeps the unreadable unit and restores the live total and update time", async t => {
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const root = tempDir("ledger-partial-root-");
  const bin = tempDir("ledger-partial-bin-");
  const du = join(bin, "du");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (command: string) =>
    resolve(command, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  const rootKiB = lstatSync(root).blocks / 2;
  const fixture = (partial: boolean) => {
    writeFileSync(du, [
      "#!/bin/sh",
      'for root do :; done',
      `printf '%s\\t%s\\n' ${partial ? 2 : 8} "$root/archives" ${partial ? 3 : 7} "$root/uploads" ${(partial ? 5 : 15) + rootKiB} "$root"`,
      ...(partial ? ['echo "du: $root/archives/locked: Permission denied" >&2', "exit 1"] : []),
    ].join("\n"), {mode: 0o755});
  };
  let now = 5020;
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, now: () => now, onChange() {}});
  fixture(false);
  await monitor.measure();
  assert.equal(store.latestReconcile()?.outcome, "complete");
  now = 4020;
  fixture(true);
  await monitor.measure();
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "partial");
  assert.equal(row.detail.keptUnits, 1);
  const units = new Map(store.readUnits().map(unit => [unit.key, unit.bytes]));
  assert.equal(units.get("archives"), 8 * 1024);
  assert.equal(units.get("uploads"), 3 * 1024);
  assert.equal(row.driftBytes, -4 * 1024);
  const warning = monitor.usage().error;
  assert.match(warning ?? "", /could not be read/);
  const live = monitor.usage();
  assert.equal(live.updatedAt, 4020);
  assert.equal(live.totalBytes, (rootKiB + 8 + 3) * 1024);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.equal(saved.readUnits().find(unit => unit.key === "archives")?.measuredAt, 5020);
    const restored = new StorageUsageMonitor({root, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, live.totalBytes);
    assert.equal(restored.updatedAt, live.updatedAt);
  } finally {
    reopened.close();
  }
  fixture(false);
  await monitor.setLedgerEnabled(false);
  await monitor.measure();
  const restarted = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {}});
  assert.equal(restarted.usage().error, warning);
});

for (const outcome of ["complete", "partial"]) {
  test(`SQLite rejection preserves the ledger and records the ${outcome} walk with timing and drift`, async () => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, now: () => now, monotonicNow: () => now, onChange() {},
      rootFiles: async () => new Map([["", 0]]),
      listDirectories: async () => {
        const bytes = now;
        now += 35;
        return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]),
          partial: bytes === 2000 && outcome === "partial" ? "unreadable entry" : null});
      },
    });
    await monitor.measure();
    const before = store.readUnits();
    const adoption = store.lastAdoption();
    db.exec(`CREATE TEMP TRIGGER reject_adoption BEFORE INSERT ON storage_ledger_adoption
      BEGIN SELECT RAISE(ABORT, 'injected adoption write failure'); END`);
    try {
      now = 2000;
      await monitor.measure();
      assert.match(monitor.usage().error ?? "", /injected adoption write failure/);
      assert.equal(monitor.usage().totalBytes, 1000);
      assert.equal(monitor.usage().updatedAt, 1035);
    } finally {
      db.exec("DROP TRIGGER reject_adoption");
    }
    monitor.setLedgerEnabled(false); // Flush any pending changes before checking durable state.
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const persisted = new StorageLedgerStore(reopened);
      assert.deepEqual(persisted.readUnits(), before);
      assert.deepEqual(persisted.lastAdoption(), adoption);
      const restarted = new StorageUsageMonitor({root: ROOT, store: persisted, ledgerEnabled: true, onChange() {}});
      const response = await app({storageUsage: restarted}).request("/api/storage/reconciles", {headers: HEADERS});
      assert.equal(response.status, 200);
      const {StorageReconcilesSchema} = await import("../src/shared/storage-health.ts");
      const rows = StorageReconcilesSchema.parse(await response.json()).reconciles;
      assert.equal(rows.length, 2);
      const [attempt, seed] = rows;
      assert.equal(seed?.detail.adopted, true);
      assert.equal(attempt?.startedAt, 2000);
      assert.equal(attempt?.finishedAt, 2035);
      assert.equal(restarted.usage().reconcile?.durationMs, 35);
      assert.equal(attempt?.outcome, outcome);
      assert.equal(attempt?.walkedBytes, 2000);
      assert.equal(attempt?.ledgerBytes, 1000);
      assert.equal(attempt?.driftBytes, 1000);
      assert.equal(attempt?.absDriftBytes, 1000);
      assert.match(attempt?.detail.adoptionError ?? "", /injected adoption write failure/);
      assert.equal(attempt?.detail.adoptedUnits, 0);
      assert.equal(attempt?.detail.adopted, false);
    } finally {
      reopened.close();
    }
  });
}

test("walk-only baseline read failure publishes the new total and completes history with null drift", async t => {
  const store = new StorageLedgerStore(openDb());
  const read = t.mock.method(store, "readUnits", () => { throw new Error("baseline unavailable"); });
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, onChange() {},
    listDirectories: async () => fixtureListing({directories: new Map([["", 345]]), partial: null}),
  });
  await monitor.measure();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(monitor.usage().totalBytes, 345);
  assert.equal(monitor.usage().error, null);
  const row = store.latestReconcile()!;
  assert.equal(row.outcome, "complete");
  assert.ok(row.finishedAt !== null);
  assert.equal(row.walkedBytes, 345);
  assert.equal(row.driftBytes, null);
  assert.equal(row.absDriftBytes, null);
});

for (const prior of [false, true]) {
  test(`live activation paces an unrecorded failed walk with ${prior ? "older" : "empty"} SQLite history`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const listing = {directories: new Map([["", 24]]), partial: null};
    // Also prevent a fallback file so this case isolates the live scheduling clock.
    const root = join(tempDir("live-unrecorded-walk-"), "missing");
    const deps = {root, store, monotonicNow: Date.now, onChange() {}, rootFiles: async () => new Map([["", 24]]),
      volume: async () => ({totalBytes: 100, freeBytes: 50})};
    if (prior) {
      const earlier = new StorageUsageMonitor({...deps, ledgerEnabled: true, listDirectories: async () => fixtureListing(listing)});
      await earlier.measure();
      t.mock.timers.tick(3600_000);
    }
    let walks = 0;
    const monitor = new StorageUsageMonitor({...deps, listDirectories: async () => {
      if (++walks === 1) throw new Error("walk failed after history insert");
      return fixtureListing(listing);
    }});
    const interval = 6 * 3600_000;
    const stop = monitor.start({firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: 60_000});
    t.after(stop);
    const started = Date.now();
    db.exec(`CREATE TEMP TRIGGER reject_live_start BEFORE INSERT ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
    try {
      await monitor.measure();
    } finally {
      db.exec("DROP TRIGGER reject_live_start");
    }
    assert.equal(walks, 1);
    assert.equal(monitor.usage().error, "walk failed after history insert");
    assert.equal(monitor.usage().reconcile?.outcome, "failed");
    assert.equal(monitor.usage().reconcile?.finishedAt, Date.now());
    assert.equal(store.listReconciles(2).length, prior ? 1 : 0);
    assert.equal(store.readRetainedWalk(), null);
    t.mock.timers.tick(5000);
    await monitor.setLedgerEnabled(true);
    const due = started + interval;
    t.mock.timers.tick(due - Date.now() - 1);
    assert.equal(walks, 1);
    assert.equal(monitor.usage().startedAt, started);
    t.mock.timers.tick(1);
    assert.equal(walks, 2);
    await monitor.measure();
    assert.equal(store.latestReconcile()?.startedAt, due);
  });
}

for (const scenario of ["failed", "failed with older history", "in-flight activation"]) {
  const activateDuringWalk = scenario === "in-flight activation";
  const priorHistory = scenario === "failed with older history";
  const name = activateDuringWalk ? "in-flight activation retains the unrecorded walk across restart"
    : `orderly restart paces a failed walk from its fallback timestamp with ${priorHistory ? "older" : "empty"} SQLite history`;
  test(name, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const release = deferred();
    let walks = 0;
    const deps = {root: tempDir("unrecorded-storage-walk-"), monotonicNow: Date.now, onChange() {},
      rootFiles: async () => new Map([["", 4]]),
      volume: async () => ({totalBytes: 100, freeBytes: 50}),
      listDirectories: async () => {
        if (++walks === 1) {
          await release.promise;
          if (!activateDuringWalk) throw new Error("directory listing failed");
        }
        return fixtureListing({directories: new Map([["", 24], ["archives", 20]]), partial: null});
      },
    };
    const earlierStart = Date.now();
    if (priorHistory) {
      const earlier = new StorageUsageMonitor({...deps, store, listDirectories: async () => fixtureListing({
        directories: new Map([["", 4]]), partial: null,
      })});
      await earlier.measure();
      t.mock.timers.tick(3600_000);
    }
    const monitor = new StorageUsageMonitor({...deps, store});
    const stopOriginal = monitor.start({firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000});
    const started = Date.now();
    // The daemon must also be able to recover when the whole database refused the write.
    db.exec("PRAGMA query_only = ON");
    try {
      const walking = monitor.measure();
      assert.equal(walks, 1);
      const recovered = new StorageUsageMonitor({...deps, store, ledgerEnabled: true}).usage();
      assert.equal(recovered.startedAt, started);
      assert.equal(recovered.totalBytes, null);
      t.mock.timers.tick(125);
      if (activateDuringWalk) {
        db.exec("PRAGMA query_only = OFF");
        await monitor.setLedgerEnabled(true);
      }
      release.resolve();
      await walking;
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
    stopOriginal();
    const finished = Date.now();
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    const saved = new StorageLedgerStore(reopened);
    const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000};
    try {
      assert.equal(saved.latestReconcile()?.startedAt ?? null, priorHistory ? earlierStart : null);
      assert.equal(saved.lastAdoption(), null);
      assert.deepEqual(saved.readUnits(), []);
      if (activateDuringWalk) {
        assert.equal(monitor.usage().tracking?.mode, "ledger");
        const retained = saved.readRetainedWalk()!;
        assert.equal(retained.measurement.totalBytes, 24);
        assert.equal(retained.measurement.measuredAt, finished);
        assert.equal(retained.updatedAt, finished);
      } else {
        assert.equal(monitor.usage().error, "directory listing failed");
        assert.equal(saved.readRetainedWalk(), null);
      }
      t.mock.timers.tick(5000);
      const restarted = new StorageUsageMonitor({...deps, store: saved, ledgerEnabled: true});
      const stop = restarted.start(schedule);
      try {
        const usage = restarted.usage();
        assert.equal(usage.startedAt, started);
        assert.equal(usage.totalBytes, activateDuringWalk ? 24 : null);
        assert.equal(usage.measuredAt, activateDuringWalk ? finished : null);
        assert.equal(usage.updatedAt, activateDuringWalk ? finished : null);
        const due = started + schedule.measureEveryMs;
        if (activateDuringWalk) assert.equal(usage.nextDueAt, due);
        t.mock.timers.tick(due - Date.now() - 1);
        assert.equal(walks, 1);
        t.mock.timers.tick(1);
        assert.equal(walks, 2);
        await restarted.measure();
        assert.equal(saved.latestReconcile()?.startedAt, due);
        assert.equal(saved.latestReconcile()?.detail.adopted, true);
        const afterCheck = new StorageUsageMonitor({...deps, store: saved, ledgerEnabled: true});
        assert.equal(afterCheck.usage().startedAt, due);
      } finally {
        stop();
      }
    } finally {
      reopened.close();
    }
  });
}

for (const history of ["empty SQLite history", "older SQLite history", "older SQLite history and an immutable witness"]) {
  const prior = history !== "empty SQLite history";
  test(`restart waits a full interval when neither start write survived a failed walk with ${history}`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const root = tempDir("lost-storage-walk-start-");
    const checkpoint = join(root, ".storage-walk-start");
    const olderStart = Date.now();
    let walks = 0;
    const deps = {root, onChange() {}, rootFiles: async () => new Map([["", 24]]),
      volume: async () => ({totalBytes: 100, freeBytes: 50}),
      listDirectories: async () => {
        if (++walks === 1) throw new Error("listing failed");
        return fixtureListing({directories: new Map([["", 24]]), partial: null});
      }};
    if (prior) {
      const earlier = new StorageUsageMonitor({...deps, ledgerEnabled: true, store: new StorageLedgerStore(db),
        listDirectories: async () => fixtureListing({directories: new Map([["", 24]]), partial: null})});
      await earlier.measure();
      assert.equal(new StorageLedgerStore(db).scheduleBaseline(), olderStart);
      t.mock.timers.tick(5 * 3600_000);
    }
    let witness: string | undefined;
    if (history === "older SQLite history and an immutable witness") {
      // Reproduce the matching confirmation left by the previous implementation.
      const dir = join(process.env.TMPDIR!, `mission-control-storage-${process.getuid!()}`);
      mkdirSync(dir, {recursive: true, mode: 0o700});
      witness = join(dir, createHash("sha256").update(realpathSync(root)).digest("hex"));
      writeFileSync(witness, String(olderStart), {mode: 0o400});
      chmodSync(dir, 0o500);
      t.after(() => chmodSync(dir, 0o700));
    }
    const offStore = new StorageLedgerStore(db, {previous: "test", current: "walk-only"});
    const original = new StorageUsageMonitor({...deps, store: offStore,
      ledgerEnabled: history === "older SQLite history and an immutable witness"});
    if (history === "older SQLite history and an immutable witness") await original.setLedgerEnabled(false);
    assert.equal(offStore.scheduleBaseline(), null);
    mkdirSync(checkpoint);
    db.exec("PRAGMA query_only = ON");
    try {
      await original.measure();
    } finally {
      db.exec("PRAGMA query_only = OFF");
      rmSync(checkpoint, {recursive: true});
    }
    assert.equal(walks, 1);
    assert.equal(original.usage().error, "listing failed");
    if (witness) assert.equal(readFileSync(witness, "utf8"), String(olderStart));
    t.mock.timers.tick(60_000);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    const store = new StorageLedgerStore(reopened, {previous: "walk-only", current: "restarted"});
    const restarted = new StorageUsageMonitor({...deps, store, ledgerEnabled: true});
    const interval = 6 * 3600_000;
    const boot = Date.now();
    const stop = restarted.start({firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: 60_000});
    try {
      assert.equal(store.latestReconcile()?.startedAt ?? null, prior ? olderStart : null);
      assert.equal(restarted.usage().startedAt, prior ? olderStart : null);
      assert.equal(restarted.usage().totalBytes, prior ? 24 : null);
      assert.equal(restarted.usage().updatedAt, prior ? olderStart : null);
      t.mock.timers.tick(120_000);
      assert.equal(walks, 1);
      if (prior) {
        t.mock.timers.tick(olderStart + interval - Date.now());
        assert.equal(walks, 1, "the old SQLite deadline must not launch a walk");
      }
      t.mock.timers.tick(boot + interval - Date.now() - 1);
      assert.equal(walks, 1);
      t.mock.timers.tick(1);
      assert.equal(walks, 2);
      await restarted.measure();
      assert.equal(store.latestReconcile()?.startedAt, boot + interval);
    } finally {
      stop();
      reopened.close();
    }
  });
}

test("abrupt restart ignores the same owner's stale baseline after live deactivation lost all start writes", async t => {
  const older = 100_000;
  const interval = 6 * 3600_000;
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: older});
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const root = tempDir("abrupt-deactivation-");
  let walks = 0;
  const deps = {root, ledgerEnabled: true, onChange() {}, rootFiles: async () => new Map([["", 0]]),
    volume: async () => ({totalBytes: 1000, freeBytes: 500}),
    listDirectories: async () => {
      const bytes = ++walks * 24;
      return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
    }};
  const store = new StorageLedgerStore(db, {previous: "first", current: "departed"});
  const first = new StorageUsageMonitor({...deps, store});
  await first.measure();
  assert.equal(store.scheduleBaseline(), older);
  t.mock.timers.tick(5 * 3600_000);
  mkdirSync(join(root, ".storage-walk-start")); // The fallback rename cannot replace a directory.
  db.exec("PRAGMA query_only = ON");
  try {
    assert.throws(() => first.setLedgerEnabled(false), /readonly/);
    await first.measure();
    assert.equal(first.usage().tracking?.mode, "walk-only");
    assert.equal(first.usage().measuredAt, Date.now());
    assert.equal(first.usage().totalBytes, 48);
    assert.equal(first.usage().error, null);
    assert.equal(store.latestReconcile()?.startedAt, older);
    assert.equal(store.scheduleBaseline(), older);
  } finally { db.exec("PRAGMA query_only = OFF"); }

  // Abrupt exit skips the shutdown handoff. Reopen with the departed daemon as predecessor.
  t.mock.timers.tick(60_000);
  const boot = Date.now();
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  const successor = new StorageLedgerStore(reopened, {previous: "departed", current: "successor"});
  const restarted = new StorageUsageMonitor({...deps, store: successor});
  const stop = restarted.start({firstMeasureMs: 120_000, measureEveryMs: interval, volumeEveryMs: 60_000});
  try {
    assert.equal(restarted.usage().totalBytes, 24);
    assert.equal(restarted.usage().updatedAt, older);
    t.mock.timers.tick(older + interval - Date.now());
    assert.equal(walks, 2, "the surviving ledger start is too old to schedule this walk");
    t.mock.timers.tick(boot + interval - Date.now() - 1);
    assert.equal(walks, 2);
    t.mock.timers.tick(1);
    assert.equal(walks, 3);
    await restarted.measure();
    assert.equal(successor.latestReconcile()?.startedAt, boot + interval);
  } finally {
    stop();
    reopened.close();
  }
});

test("native owner recovery rejects a grandparent's scheduling baseline after an abrupt exit", async () => {
  const {ensureNativeStateLockAddon} = await import("./helpers/native-state-lock.ts");
  ensureNativeStateLockAddon();
  const {acquireStateOwnership} = await import("../src/server/state-ownership.ts");
  const root = tempDir("crashed-storage-owner-");
  const db = openDb();
  const first = acquireStateOwnership({stateDir: root});
  try {
    new SqliteStorageLedgerStore(db, first.generations).setScheduleBaseline(1000, "handoff");
  } finally { first.release(); }

  // Terminate the child while its native handle is live, bypassing clean release.
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { writeSync } from "node:fs";
    import { acquireStateOwnership } from "./src/server/state-ownership.ts";
    const owner = acquireStateOwnership({stateDir: process.argv[1]});
    writeSync(1, JSON.stringify(owner.generations));
    process.kill(process.pid, "SIGKILL");
  `, root], {encoding: "utf8", timeout: 15_000});
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const departed = JSON.parse(child.stdout);
  assert.equal(departed.previous, first.generations.current);
  assert.notEqual(departed.current, departed.previous);
  const successor = acquireStateOwnership({stateDir: root});
  try {
    assert.equal(successor.generations.previous, departed.current);
    assert.notEqual(successor.generations.current, departed.current);
    assert.equal(new SqliteStorageLedgerStore(db, first.generations).scheduleBaseline(), 1000);
    assert.equal(new SqliteStorageLedgerStore(db, successor.generations).scheduleBaseline("previous"), null);
  } finally { successor.release(); }
});

for (const readOnlyAtStartup of [true, false]) {
  const scenario = readOnlyAtStartup
    ? "startup reads a predecessor baseline without writing to read-only SQLite"
    : "shutdown survives a rejected baseline handoff";
  test(`walk-only ${scenario} and restart waits six hours`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const root = tempDir("walk-only-handoff-");
    const { acquireStateOwnership } = await import("../src/server/state-ownership.ts");
    const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
    ensureNativeStateLockAddon();
    const acquire = () => acquireStateOwnership({stateDir: root});
    const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000};
    let walks = 0;
    const deps = {root, monotonicNow: Date.now, onChange() {}, rootFiles: async () => new Map([["", 0]]),
      volume: async () => ({totalBytes: 1000, freeBytes: 500}),
      listDirectories: async () => {
        const bytes = ++walks * 24;
        return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
      }};
    const first = acquire();
    const seed = new SqliteStorageLedgerStore(db, first.generations);
    const olderStart = Date.now();
    try {
      const monitor = new StorageUsageMonitor({...deps, store: seed, ledgerEnabled: true});
      const stop = monitor.start(schedule);
      await monitor.measure();
      stop();
      assert.equal(seed.scheduleBaseline(), olderStart);
    } finally { first.release(); }
    t.mock.timers.tick(5 * 3600_000);
    const off = acquire();
    const store = new SqliteStorageLedgerStore(db, off.generations);
    assert.equal(store.scheduleBaseline("previous"), olderStart);
    // For the shutdown case isolate an empty schedule with an older walk still in history.
    if (readOnlyAtStartup) db.exec("PRAGMA query_only = ON");
    else store.setScheduleBaseline(null);
    try {
      mkdirSync(join(root, ".storage-walk-start"));
      const baselineWrites = t.mock.method(store, "setScheduleBaseline");
      const monitor = new StorageUsageMonitor({...deps, store});
      const stop = monitor.start(schedule);
      assert.equal(baselineWrites.mock.callCount(), 0, "walk-only construction and start must not write the schedule");
      await monitor.measure();
      assert.equal(monitor.usage().tracking?.mode, "walk-only");
      assert.equal(monitor.usage().totalBytes, 48);
      assert.equal(monitor.usage().error, null);
      db.exec("PRAGMA query_only = ON");
      const warning = t.mock.method(console, "warn", () => {});
      assert.doesNotThrow(stop);
      assert.deepEqual(baselineWrites.mock.calls.map(call => call.arguments), [[Date.now(), "handoff"]]);
      assert.ok(warning.mock.calls.some(c => String(c.arguments[0]).includes("could not hand off storage schedule")));
      assert.equal(store.scheduleBaseline(), null);
      assert.equal(store.scheduleBaseline("previous"), readOnlyAtStartup ? olderStart : null);
    } finally {
      db.exec("PRAGMA query_only = OFF");
      off.release();
    }
    t.mock.timers.tick(60_000);
    const boot = Date.now();
    const next = acquire();
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const saved = new SqliteStorageLedgerStore(reopened, next.generations);
      assert.equal(next.generations.previous, off.generations.current);
      assert.equal(saved.scheduleBaseline("previous"), null);
      const monitor = new StorageUsageMonitor({...deps, store: saved, ledgerEnabled: true});
      const stop = monitor.start(schedule);
      try {
        assert.equal(monitor.usage().updatedAt, olderStart);
        assert.equal(monitor.usage().totalBytes, 24);
        t.mock.timers.tick(olderStart + schedule.measureEveryMs - Date.now());
        assert.equal(walks, 2);
        t.mock.timers.tick(boot + schedule.measureEveryMs - Date.now() - 1);
        assert.equal(walks, 2);
        t.mock.timers.tick(1);
        assert.equal(walks, 3);
        await monitor.measure();
        assert.equal(saved.latestReconcile()?.startedAt, boot + schedule.measureEveryMs);
      } finally { stop(); }
    } finally {
      reopened.close();
      next.release();
    }
  });
}

for (const enabled of [false, true]) {
  test(`rejected history insert ${enabled ? "prevents a ledger walk" : "allows a walk-only measurement"}`, async () => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
    const store = new StorageLedgerStore(db);
    const root = tempDir("rejected-storage-history-");
    let calls = 0;
    const monitor = new StorageUsageMonitor({
      root, store, ledgerEnabled: enabled, onChange() {}, now: () => (calls + 1) * 1000, monotonicNow: () => calls * 25,
      rootFiles: async () => new Map([["", 0]]),
      listDirectories: async () => {
        const bytes = ++calls * 100;
        return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
      },
    });
    await monitor.measure();
    assert.equal(monitor.usage().totalBytes, 100);
    const before = store.latestReconcile();
    db.exec(`CREATE TEMP TRIGGER reject_history_start BEFORE INSERT ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history insert rejected'); END`);
    try {
      await monitor.measure();
      const usage = monitor.usage();
      assert.equal(usage.measuring, false);
      assert.equal(calls, enabled ? 1 : 2);
      assert.equal(usage.totalBytes, enabled ? 100 : 200);
      if (enabled) assert.match(usage.error ?? "", /history insert rejected/);
      else assert.equal(usage.error, null);
      assert.deepEqual(store.latestReconcile(), before);
    } finally {
      db.exec("DROP TRIGGER reject_history_start");
    }
    if (!enabled) {
      // The imported walk can be newer than its last surviving history row.
      await monitor.setLedgerEnabled(true);
      assert.deepEqual(store.lastAdoption(), {startedAt: 2000, finishedAt: 3000, durationMs: 25, resolvedRoot: realpathSync(root)});
      const restarted = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {}});
      assert.equal(restarted.usage().startedAt, 2000);
      assert.equal(restarted.usage().totalBytes, 200);
    }
  });
}

test("rejected scheduling write rolls back the ledger walk start and preserves the saved measurement", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  const listDirectories = t.mock.fn(async () => fixtureListing({directories: new Map([["", 80], ["archives", 80]]), partial: null}));
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, onChange() {},
    now: () => now, listDirectories, rootFiles: async () => new Map([["", 0]])});
  await monitor.measure();
  const history = store.listReconciles(200);
  assert.equal(history.length, 1);
  assert.equal(store.scheduleBaseline(), now);
  db.exec(`CREATE TEMP TRIGGER reject_walk_schedule BEFORE INSERT ON storage_schedule
    BEGIN SELECT RAISE(ABORT, 'schedule write rejected'); END`);
  try {
    now = 2000;
    await monitor.measure();
    const usage = monitor.usage();
    assert.equal(listDirectories.mock.callCount(), 1);
    assert.equal(usage.measuring, false);
    assert.match(usage.error ?? "", /schedule write rejected/);
    assert.equal(usage.totalBytes, 80);
    assert.equal(usage.measuredAt, 1000);
    assert.equal(usage.updatedAt, 1000);
    assert.equal(usage.startedAt, 1000);
    assert.equal(store.scheduleBaseline(), 1000);
    assert.deepEqual(store.listReconciles(200), history);
  } finally {
    db.exec("DROP TRIGGER reject_walk_schedule");
  }
});

for (const enabled of [false, true]) {
  test(`rejected history update in ${enabled ? "ledger" : "walk-only"} mode`, async t => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    let bytes = 10;
    let now = 1000;
    const monitor = new StorageUsageMonitor({
      root: ROOT, store, ledgerEnabled: enabled, now: () => now, onChange() {},
      listDirectories: async () => fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null}),
      rootFiles: async () => new Map([["", 0]]),
    });
    await monitor.measure();
    assert.equal(monitor.usage().totalBytes, 10);
    const updates = t.mock.method(store, "finishReconcile");
    db.exec(`CREATE TEMP TRIGGER reject_history_finish BEFORE UPDATE ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history update rejected'); END`);
    try {
      bytes = 150;
      now = 2000;
      await monitor.measure();
      const usage = monitor.usage();
      assert.equal(usage.measuring, false);
      assert.equal(usage.totalBytes, enabled ? 10 : 150);
      assert.equal(usage.measuredAt, enabled ? 1000 : 2000);
      assert.equal(updates.mock.callCount(), enabled ? 2 : 1);
      if (enabled) {
        assert.match(usage.error ?? "", /history update rejected/);
        assert.equal(usage.updatedAt, 1000);
        const restored = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, onChange() {}}).usage();
        assert.equal(restored.totalBytes, 10);
        assert.equal(restored.updatedAt, 1000);
      } else {
        assert.equal(usage.error, null);
      }
      const attempt = store.latestReconcile()!;
      assert.equal(attempt.startedAt, 2000);
      assert.equal(attempt.finishedAt, null);
    } finally {
      db.exec("DROP TRIGGER reject_history_finish");
    }
  });
}

for (const mode of ["retained root link", "retained Archives link", "adopted Archives link", "link created after measurement", "activation during rejected history insert"]) {
  test(`removing a slot charged for a shared file preserves the ${mode} total and age on reopen`, async t => {
    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption; DELETE FROM storage_reconciles");
    const root = tempDir("retained-slot-alias-");
    const slot = join(root, "worktree-pools/p/1");
    mkdirSync(slot, {recursive: true});
    const archives = join(root, "archives");
    mkdirSync(archives);
    const shared = join(mode === "retained root link" ? root : archives, "shared");
    const linkedLater = mode === "link created after measurement";
    const activateDuringWalk = mode === "activation during rejected history insert";
    const slotFile = join(slot, "alias");
    writeFileSync(slotFile, Buffer.alloc(256 * 1024, 1));
    if (!linkedLater) linkSync(slotFile, shared);
    // Force du to visit the slot before the root file on every filesystem.
    const bin = tempDir("slot-first-du-");
    const sharedBytes = lstatSync(slotFile).blocks * 512;
    writeFileSync(join(bin, "du"), [
      "#!/bin/sh", "set -eu", "for root do :; done", '/usr/bin/du "$@"',
      // Keep the real deduplicated total and select the slot-first subtree lines.
      '/usr/bin/du -k -x -d 2 "$root/worktree-pools"',
      // Count Archives after the slot. Only the directory inode is charged there.
      `printf '%s\\t%s/archives\\n' ${lstatSync(archives).blocks / 2} "$root"`,
    ].join("\n"), {mode: 0o755});
    const {executableLocator} = await import("../src/server/executables/locator.ts");
    const resolve = executableLocator.resolveCommand.bind(executableLocator);
    t.mock.method(executableLocator, "resolveCommand", (cmd: string) => resolve(cmd, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
    let now = 1000;
    const deps = {root, onChange() {}, now: () => now};
    const store = new StorageLedgerStore(db);
    const adopted = mode === "adopted Archives link" || linkedLater;
    const writes = t.mock.method(store, "saveRetainedWalk");
    const monitor = new StorageUsageMonitor({...deps, store, ledgerEnabled: adopted});
    if (activateDuringWalk) db.exec(`CREATE TEMP TRIGGER reject_shared_start BEFORE INSERT ON storage_reconciles
      BEGIN SELECT RAISE(ABORT, 'history insert rejected'); END`);
    const walking = monitor.measure();
    if (activateDuringWalk) {
      assert.equal(monitor.usage().measuring, true);
      assert.equal(store.latestReconcile(), null);
      db.exec("DROP TRIGGER reject_shared_start");
      await monitor.setLedgerEnabled(true);
    }
    await walking;
    const before = monitor.usage();
    assert.ok(sharedBytes > 0 && monitor.slotBytes(slot)! >= sharedBytes);
    if (mode === "retained Archives link") {
      // A later root file makes the units unimportable without changing the walked total.
      writeFileSync(join(root, "later-file"), Buffer.alloc(8192, 1));
    }
    await monitor.setLedgerEnabled(true);
    assert.equal(Boolean(store.readRetainedWalk()), !adopted);
    if (adopted) assert.equal(store.latestReconcile()?.detail.adopted, true);
    const stop = monitor.start({firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000});
    now = 2000;
    if (linkedLater) {
      assert.equal(lstatSync(slotFile).nlink, 1);
      linkSync(slotFile, shared);
    }
    if (activateDuringWalk) {
      assert.equal(store.readUnits().length, 0);
      assert.equal(store.readRetainedWalk()?.measurement.totalBytes, before.totalBytes);
      assert.equal(monitor.measurement(), writes.mock.calls.at(-1)?.arguments[0]);
    }
    rmSync(slot, {recursive: true});
    assert.equal(lstatSync(shared).nlink, 1);
    monitor.touched(slot, "removed");
    monitor.forgetRemovedSlots();
    stop();
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const successor = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(reopened), ledgerEnabled: true});
      successor.forgetRemovedSlots();
      reopened.exec("UPDATE storage_retained_walk SET measurement_json=json_set(measurement_json, '$.exclusiveSlots', json_array('worktree-pools/p/1'))");
      const legacy = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(reopened), ledgerEnabled: true});
      legacy.forgetRemovedSlots();
      for (const usage of [monitor.usage(), successor.usage(), legacy.usage()]) {
        assert.equal(usage.totalBytes, before.totalBytes);
        assert.deepEqual(usage.categories, before.categories);
        assert.equal(usage.updatedAt, before.measuredAt);
      }
    } finally { reopened.close(); }
  });
}

for (const source of ["adopted units", "retained walk", "rejected retained walk", "retained walk retried on shutdown", "retained walk retried on flush", "retained write superseded by adoption"]) {
  test(`zero-byte slot removal after restart from ${source} preserves the full-walk time`, async t => {
    t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const root = tempDir("restored-slot-removal-");
    const slot = join(root, "worktree-pools", "p", "1");
    mkdirSync(slot, {recursive: true});
    writeFileSync(join(slot, "empty"), "");
    const adopted = source === "adopted units";
    const deps = {root, onChange() {}, volume: async () => ({totalBytes: 100, freeBytes: 50})};
    // A zero-byte charge can be removed on disappearance in either mode.
    const key = "worktree-pools/p/1";
    const sizes = {directories: new Map([["", 1024], ["worktree-pools", 512], ["worktree-pools/p", 512], [key, 0]]), partial: null};
    const first = new StorageUsageMonitor({...deps, store, ledgerEnabled: adopted, listDirectories: async () =>
      adopted ? {...sizes, ...accountRoot(sizes, new Map([["", 512]]))} : {...sizes, ...totalOnly(sizes, true)}});
    const walking = first.measure();
    t.mock.timers.tick(4000);
    await walking;
    await first.setLedgerEnabled(true);
    assert.equal(store.lastAdoption() !== null, adopted);
    assert.equal(store.readRetainedWalk() !== null, !adopted);
    const seed = first.usage();
    const slotBytes = first.slotBytes(slot);
    assert.equal(slotBytes, 0);
    assert.ok(seed.totalBytes);
    const reduced = seed.totalBytes - slotBytes;

    const connection = new DatabaseSync(join(stateHome, "harness.db"));
    t.after(() => connection.close());
    const live = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(connection), ledgerEnabled: true});
    const stop = live.start({firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000});
    const retry = source.includes("retried");
    const superseded = source === "retained write superseded by adoption";
    const rejected = source === "rejected retained walk" || retry || superseded;
    if (rejected) connection.exec(`CREATE TEMP TRIGGER reject_slot_snapshot BEFORE INSERT ON storage_retained_walk
      BEGIN SELECT RAISE(ABORT, 'slot snapshot rejected'); END`);
    t.mock.timers.tick(60_000);
    live.forgetRemovedSlots();
    assert.equal(live.usage().tracking?.restored, true);
    assert.equal(live.usage().updatedAt, seed.measuredAt);

    rmSync(slot, {recursive: true});
    const removedAt = Date.now();
    live.forgetRemovedSlots();
    assert.equal(live.usage().totalBytes, reduced);
    assert.equal(live.usage().updatedAt, removedAt);
    assert.equal(live.usage().tracking?.restored, false);
    assert.equal(live.usage().measuredAt, 104_000);
    if (rejected) assert.match(live.usage().error ?? "", /slot snapshot rejected/);
    else assert.equal(live.usage().error, null);
    if (superseded) {
      // Keep the snapshot INSERT rejected until a newer walk has committed its units.
      t.mock.timers.tick(1);
      writeFileSync(join(root, "later-allocation"), Buffer.alloc(128 * 1024, 1));
      await live.measure();
      assert.equal(store.latestReconcile()?.detail.adopted, true);
      assert.ok(live.usage().totalBytes! > reduced);
      connection.exec("DROP TRIGGER reject_slot_snapshot");
    }
    if (retry) {
      assert.equal(store.readRetainedWalk()?.updatedAt, seed.measuredAt);
      connection.exec("DROP TRIGGER reject_slot_snapshot");
      if (source.endsWith("flush")) {
        t.mock.timers.tick(30_000);
        assert.equal(store.readRetainedWalk()?.updatedAt, removedAt);
        assert.equal(live.usage().error, null);
      }
    }
    stop();

    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    t.after(() => reopened.close());
    const durable = new StorageLedgerStore(reopened);
    const restored = new StorageUsageMonitor({...deps, store: durable, ledgerEnabled: true});
    if (superseded) {
      assert.equal(durable.readRetainedWalk(), null, "shutdown cannot replay the older snapshot after adoption");
      assert.equal(restored.usage().totalBytes, live.usage().totalBytes);
      assert.equal(restored.usage().updatedAt, removedAt + 1);
      return;
    }
    assert.equal(restored.usage().totalBytes, rejected && !retry ? seed.totalBytes : reduced);
    assert.equal(restored.usage().updatedAt, rejected && !retry ? seed.measuredAt : removedAt);
    assert.equal(restored.slotBytes(slot), rejected && !retry ? slotBytes : null);
    assert.equal(restored.usage().tracking?.restored, true);
    assert.equal(restored.usage().measuredAt, 104_000);
    assert.equal(restored.usage().startedAt, 100_000);
    assert.equal(durable.listReconciles(200).length, 1);
    assert.equal(durable.lastAdoption() !== null, adopted);
  });
}

test("a newer retained plain walk includes a slot reallocated after an in-flight removal", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const key = "worktree-pools/p/1";
  const release = deferred();
  let walk = 0;
  let present = true;
  const deps = {root: ROOT, ledgerEnabled: true, onChange() {}, now: () => walk * 1000};
  const monitor = new StorageUsageMonitor({...deps, store, slotPresent: () => present,
    listDirectories: async () => {
      const bytes = ++walk === 3 ? 75 : 0;
      const listing = {directories: new Map([["", bytes + 10], ["worktree-pools", bytes], ["worktree-pools/p", bytes], [key, bytes]]), partial: null};
      if (walk === 1) return {...listing, ...accountRoot(listing, new Map([["", 10]]))};
      if (walk === 2) await release.promise;
      return {...listing, ...totalOnly(listing, true)};
    },
  });
  await monitor.measure();
  const walking = monitor.measure();
  present = false;
  monitor.forgetRemovedSlots();
  release.resolve();
  await walking;
  assert.equal(monitor.usage().totalBytes, 10);
  present = true;
  await monitor.measure();
  assert.equal(store.latestReconcile()?.detail.adopted, false);
  assert.equal(store.latestReconcile()?.walkedBytes, 85);
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    const restored = new StorageUsageMonitor({...deps, store: saved});
    for (const view of [monitor, restored]) {
      assert.equal(view.slotBytes(join(ROOT, key)), 75);
      assert.equal(view.usage().totalBytes, 85);
      assert.equal(view.usage().updatedAt, 3000);
    }
    assert.equal(saved.readRetainedWalk()?.measurement.slotBytes.get(key), 75);
  } finally { reopened.close(); }
});

test("SQLite adoption replaces a walked directory and its child with the closing file", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let replacement = false;
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, onChange() {},
    now: () => replacement ? 2000 : 1000,
    listDirectories: async () => fixtureListing({partial: null, measuredRootFiles: new Map([["harness.db", replacement ? 18 : 20]]), directories: new Map([
      ["", 30], ["backups", replacement ? 12 : 10], ["backups/database", replacement ? 8 : 7],
    ])}),
    rootFiles: async () => replacement ? new Map([["", 0], ["harness.db", 20], ["backups", 5]])
      : new Map([["", 0], ["harness.db", 20]]),
  });
  await monitor.measure();
  const seeded = store.readUnits();
  assert.equal(seeded.find(unit => unit.key === "backups")?.topLevelDirectory, true);
  assert.equal(seeded.find(unit => unit.key === "backups/database")?.bytes, 7);
  replacement = true;
  await monitor.measure();
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    const units = new Map(saved.readUnits().map(unit => [unit.key, unit]));
    assert.equal(units.get("backups")?.bytes, 5);
    assert.equal(units.get("backups")?.topLevelDirectory, false);
    assert.equal(units.has("backups/database"), false);
    const row = saved.latestReconcile()!;
    assert.equal(row.outcome, "complete");
    assert.equal(row.detail.adopted, true);
    assert.equal(row.ledgerBytes, 30);
    assert.equal(row.walkedBytes, 30);
    // The walk saw directory growth of two bytes and a two-byte decrease at the root.
    assert.equal(row.driftBytes, 0);
    assert.equal(row.absDriftBytes, 4);
    assert.equal(row.detail.keptDeltaBytes, -5);
    const restored = new StorageUsageMonitor({root: ROOT, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.totalBytes, 25);
    assert.equal(restored.measuredAt, 2000);
  } finally {
    reopened.close();
  }
});

test("deactivation during the first root-files-first walk leaves Storage unmeasured and finishes its history row", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const root = tempDir("first-ledger-hard-link-");
  mkdirSync(join(root, "archives"));
  writeFileSync(join(root, "root-file"), Buffer.alloc(64 * 1024, 1));
  linkSync(join(root, "root-file"), join(root, "archives", "alias"));
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {}});
  const walking = monitor.measure();
  const [start] = store.listReconciles(2);
  assert.equal(start?.finishedAt, null);
  assert.equal(monitor.usage().measuring, true);
  await monitor.setLedgerEnabled(false);
  await walking;
  const usage = monitor.usage();
  assert.equal(usage.measuring, false);
  assert.equal(usage.tracking?.mode, "walk-only");
  assert.equal(usage.totalBytes, null);
  assert.equal(usage.measuredAt, null);
  assert.deepEqual(usage.categories, []);
  const rows = store.listReconciles(2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.startedAt, start.startedAt);
  assert.ok(rows[0]?.finishedAt != null);
  assert.ok(rows[0].walkedBytes! > 0);
  assert.equal(rows[0].outcome, "complete");
  assert.equal(rows[0].detail.adopted, false);
  assert.deepEqual(store.readUnits(), []);
  assert.equal(store.lastAdoption(), null);
});

test("a root-files-first walk finishing after deactivation preserves the last walk-only Archives figures", async t => {
  const { executableLocator } = await import("../src/server/executables/locator.ts");
  const root = tempDir("deactivate-hard-link-");
  mkdirSync(join(root, "archives"));
  writeFileSync(join(root, "harness.db"), Buffer.alloc(64 * 1024, 1));
  linkSync(join(root, "harness.db"), join(root, "archives", "alias"));
  const bin = tempDir("deactivate-hard-link-bin-");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", (command: string) =>
    resolve(command, {env: {...process.env, PATH: bin + ":" + process.env.PATH}}));
  // Plain du finds the nested alias first. Explicit file operands charge it to the root.
  writeFileSync(join(bin, "du"), [
    "#!/bin/sh",
    'for last do :; done',
    'case "$last" in',
    '  */archives) printf "64\\t%s\\n" "${last%/*}/harness.db"; printf "0\\t%s\\n64\\ttotal\\n" "$last" ;;',
    '  *) printf "64\\t%s/archives\\n64\\t%s\\n" "$last" "$last" ;;',
    'esac',
  ].join("\n"), {mode: 0o755});
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  const monitor = new StorageUsageMonitor({root, store, now: () => now, onChange() {}});
  await monitor.measure();
  const before = monitor.usage();
  assert.equal(before.categories.find(category => category.id === "archives")?.bytes, 64 * 1024);
  await monitor.setLedgerEnabled(true);
  now = 2000;
  await monitor.measure();
  assert.equal(monitor.usage().categories.find(category => category.id === "archives")?.bytes, 0);
  const units = store.readUnits();
  now = 3000;
  const walking = monitor.measure();
  await monitor.setLedgerEnabled(false);
  now += 37;
  await walking;

  const off = monitor.usage();
  assert.equal(off.tracking?.mode, "walk-only");
  assert.deepEqual(off.categories, before.categories);
  assert.equal(off.totalBytes, before.totalBytes);
  assert.equal(off.measuredAt, before.measuredAt);
  assert.deepEqual(store.readUnits(), units);
  assert.equal(store.listReconciles(10).length, 3);
  const row = store.latestReconcile()!;
  assert.equal(row.startedAt, 3000);
  assert.equal(row.finishedAt, 3037);
  assert.equal(row.outcome, "complete");
  assert.equal(row.detail.adopted, false);
  assert.equal(row.driftBytes, 0);
  await monitor.measure();
  assert.equal(monitor.usage().measuredAt, 3037);
  assert.deepEqual(monitor.usage().categories, before.categories);
});

test("disabling the preview during a walk publishes walk-only figures and finishes the original attempt without adoption", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const release = deferred();
  let now = 1000;
  let seeded = false;
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, now: () => now, monotonicNow: () => now, onChange() {},
    listDirectories: async () => {
      if (seeded) await release.promise;
      return fixtureListing({measuredRootFiles: new Map([["harness.db", seeded ? 22 : 20]]), directories: new Map([["", seeded ? 34 : 30], ["archives", seeded ? 12 : 10]]), partial: null});
    },
    // du saw a directory each time. Only the second closing inventory sees its replacement file.
    rootFiles: async () => seeded ? new Map([["", 0], ["harness.db", 20], ["archives", 5]])
      : new Map([["", 0], ["harness.db", 20]]),
  });
  await monitor.measure();
  const savedUnits = store.readUnits();
  const adoption = store.lastAdoption();
  assert.deepEqual(adoption, {startedAt: 1000, finishedAt: 1000, durationMs: 0, resolvedRoot: ROOT});
  seeded = true;
  now = 2000;
  const walking = monitor.measure("scheduled");
  const attempt = db.prepare("SELECT id FROM storage_reconciles WHERE finished_at IS NULL").get()!;
  await monitor.setLedgerEnabled(false);
  assert.equal(monitor.usage().tracking?.mode, "walk-only");
  assert.equal(monitor.usage().measuring, true);
  now += 37;
  release.resolve();
  await walking;

  const usage = monitor.usage();
  assert.equal(usage.tracking?.mode, "walk-only");
  assert.equal(usage.measuring, false);
  assert.equal(usage.totalBytes, 34);
  assert.equal(usage.measuredAt, 2037);
  assert.equal(usage.durationMs, 37);
  assert.equal(db.prepare("SELECT finished_at FROM storage_reconciles WHERE id=?").get(attempt.id!)?.finished_at, 2037);
  const history = store.listReconciles(3);
  assert.equal(history.length, 2);
  const row = history[0]!;
  assert.equal(row.startedAt, 2000);
  assert.equal(row.finishedAt, 2037);
  assert.equal(row.trigger, "scheduled");
  assert.equal(row.outcome, "complete");
  assert.equal(row.ledgerBytes, 30);
  assert.equal(row.walkedBytes, 34);
  assert.equal(row.driftBytes, 4);
  assert.equal(row.absDriftBytes, 4);
  assert.equal(row.detail.keptDeltaBytes, -9);
  assert.equal(row.detail.adopted, false);
  assert.deepEqual(store.readUnits(), savedUnits);
  assert.deepEqual(store.lastAdoption(), adoption);
});

for (const comparison of ["unavailable", "aggregate only"]) {
  test(`activation keeps the saved measurement when the completed walk comparison was ${comparison}`, async t => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    let archives = 10;
    const rootFiles = t.mock.fn(async () => new Map([["", 0]]));
    const monitor = new StorageUsageMonitor({
      root: ROOT, store, ledgerEnabled: true, now: () => now, onChange() {}, rootFiles,
      listDirectories: async () => fixtureListing({directories: new Map([["", archives], ["archives", archives]]), partial: null}),
    });
    await monitor.measure();
    const saved = store.lastAdoption();
    await monitor.setLedgerEnabled(false);
    now = 2000;
    archives = 70;
    rootFiles.mock.mockImplementationOnce(async () => {
      if (comparison === "unavailable") throw new Error("closing inventory failed");
      return new Map([["", 8]]);
    });
    await monitor.measure();
    assert.equal(monitor.usage().totalBytes, 70);
    assert.equal(store.latestReconcile()?.walkedBytes, 70);
    const comparisons = rootFiles.mock.callCount();
    await monitor.setLedgerEnabled(true);
    assert.equal(rootFiles.mock.callCount(), comparisons);
    assert.equal(store.readRetainedWalk(), null);
    assert.deepEqual(store.lastAdoption(), saved);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const restored = new StorageUsageMonitor({root: ROOT, ledgerEnabled: true, store: new StorageLedgerStore(reopened), onChange() {}}).usage();
      assert.equal(restored.totalBytes, 10);
      assert.equal(restored.updatedAt, 1000);
      assert.equal(restored.measuredAt, 1000);
    } finally { reopened.close(); }
  });
}

test("startup and volume inventory wait for a completed walk to establish the slot charges", async t => {
  const root = tempDir("slot-charge-import-");
  const key = "worktree-pools/p/1";
  mkdirSync(join(root, key, "repo"), {recursive: true});
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const listing = {partial: null, directories: new Map([["", 1024], ["worktree-pools", 1024], ["worktree-pools/p", 1024], [key, 1024]])};
  const closing = deferred();
  let importing = false;
  const monitor = new StorageUsageMonitor({
    root, store: new StorageLedgerStore(db), onChange() {},
    listDirectories: async () => ({...listing, kind: "pending", resolve: () => totalOnly(listing, true)}),
    rootFiles: async () => {
      if (importing) await closing.promise;
      return new Map();
    },
    measureUnit: async () => assert.fail("the imported slot already has a full-walk charge"),
  });
  t.after(monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000}));
  await monitor.measure();
  importing = true;
  const activation = monitor.setLedgerEnabled(true);
  await monitor.checkVolume();
  assert.equal(monitor.usage().tracking?.pendingUnits, 0);
  closing.resolve();
  await activation;
  assert.equal(monitor.slotBytes(join(root, key)), 1024);
  assert.equal(monitor.usage().tracking?.pendingUnits, 0);
});

test("disabling the preview during activation inventory leaves the completed walk in walk-only mode", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let now = 1000;
  let archives = 20;
  const rootFiles = t.mock.fn(async () => new Map([["", 8]]));
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, ledgerEnabled: true, now: () => now, monotonicNow: () => now, onChange() {}, rootFiles,
    listDirectories: async () => fixtureListing({directories: new Map([["", archives + 8], ["archives", archives]]), partial: null}),
  });
  await monitor.measure();
  const savedUnits = store.readUnits();
  const adoption = store.lastAdoption();
  assert.deepEqual(adoption, {startedAt: 1000, finishedAt: 1000, durationMs: 0, resolvedRoot: ROOT});
  await monitor.setLedgerEnabled(false);
  now = 2000;
  archives = 40;
  await monitor.measure();
  const walkOnly = monitor.usage();
  assert.equal(walkOnly.tracking?.mode, "walk-only");
  assert.equal(walkOnly.totalBytes, 48);
  assert.equal(walkOnly.measuredAt, now);

  const entered = deferred();
  const release = deferred();
  rootFiles.mock.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return new Map([["", 8]]);
  });
  const activation = monitor.setLedgerEnabled(true);
  await entered.promise;
  assert.equal(monitor.usage().tracking?.mode, "ledger");
  await monitor.setLedgerEnabled(false);
  const writes = t.mock.method(store, "importRetainedWalk");
  release.resolve();
  await activation;

  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(monitor.usage(), walkOnly);
  assert.deepEqual(store.readUnits(), savedUnits);
  assert.deepEqual(store.lastAdoption(), adoption);
});

test("activation inventory completing during a newer full walk leaves adoption to that walk", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const rootFiles = t.mock.fn(async () => new Map([["", 0]]));
  let now = 1000;
  let bytes = 20;
  const listing = () => ({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
  const listDirectories = t.mock.fn(async () => fixtureListing(listing()));
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, rootFiles, listDirectories, now: () => now, monotonicNow: () => now, onChange() {}});
  await monitor.measure();
  const savedUnits = store.readUnits();
  const adoption = store.lastAdoption();
  assert.deepEqual(adoption, {startedAt: 1000, finishedAt: 1000, durationMs: 0, resolvedRoot: ROOT});

  await monitor.setLedgerEnabled(false);
  now = 2000;
  bytes = 48;
  await monitor.measure();
  const releaseInventory = deferred();
  rootFiles.mock.mockImplementationOnce(async () => {
    await releaseInventory.promise;
    return new Map([["", 0]]);
  });
  const activation = monitor.setLedgerEnabled(true);
  assert.equal(store.readRetainedWalk(), null, "the activation inventory is still pending");

  const releaseWalk = deferred();
  listDirectories.mock.mockImplementationOnce(async () => {
    await releaseWalk.promise;
    return fixtureListing(listing());
  });
  now = 3000;
  bytes = 96;
  const walking = monitor.measure();
  const writes = t.mock.method(store, "importRetainedWalk");
  releaseInventory.resolve();
  await activation;
  assert.equal(monitor.usage().tracking?.mode, "ledger");
  assert.equal(monitor.usage().measuring, true);
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(store.readUnits(), savedUnits);
  assert.deepEqual(store.lastAdoption(), adoption);

  now = 3037;
  releaseWalk.resolve();
  await walking;
  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.deepEqual(saved.lastAdoption(), {startedAt: 3000, finishedAt: 3037, durationMs: 37, resolvedRoot: ROOT});
    assert.equal(saved.readRetainedWalk(), null);
    const restored = new StorageUsageMonitor({root: ROOT, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.tracking?.restored, true);
    assert.equal(restored.totalBytes, 96);
    assert.equal(restored.measuredAt, 3037);
    assert.equal(restored.updatedAt, 3037);
  } finally {
    reopened.close();
  }
});

test("rejected activation inventory retains the completed walk across restart and preserves the previous adoption", async t => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const adoption = {startedAt: 900, finishedAt: 1000, durationMs: 100};
  store.importRetainedWalk({changed: [{
    key: "archives", bytes: 20, measuredAt: 1000, source: "reconcile", walkMs: null, intervalMs: null, topLevelDirectory: true,
  }], removedKeys: []}, adoption, 1000);
  const units = store.readUnits();
  const rootFiles = t.mock.fn(async () => new Map([["", 0]]));
  let now = 2000;
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, now: () => now, onChange() {}, rootFiles,
    listDirectories: async () => fixtureListing({directories: new Map([["", 48], ["archives", 48]]), partial: null}),
  });
  await monitor.measure();
  const walk = monitor.usage();
  assert.equal(walk.tracking?.mode, "walk-only");
  assert.equal(walk.totalBytes, 48);
  assert.equal(walk.measuredAt, 2000);

  now = 3000;
  const failure = new Error("activation inventory unavailable");
  rootFiles.mock.mockImplementationOnce(async () => { throw failure; });
  const warning = t.mock.method(console, "warn");
  await monitor.setLedgerEnabled(true);
  assert.ok(warning.mock.calls.some(({arguments: [message, error]}) =>
    message === "[mission-control] storage ledger initialization failed" && error === failure));

  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    const restored = new StorageUsageMonitor({root: ROOT, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.tracking?.restored, true);
    for (const usage of [monitor.usage(), restored]) {
      assert.equal(usage.tracking?.mode, "ledger");
      assert.equal(usage.totalBytes, walk.totalBytes);
      assert.equal(usage.measuredAt, walk.measuredAt);
      assert.equal(usage.updatedAt, walk.measuredAt);
    }
    assert.deepEqual(saved.readUnits(), units);
    assert.deepEqual(saved.lastAdoption(), adoption);
  } finally {
    reopened.close();
  }
});

test("activation during an importable walk adopts the original history attempt and units", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const release = deferred();
  let now = 1000;
  const monitor = new StorageUsageMonitor({root: ROOT, store, now: () => now, monotonicNow: () => now, onChange() {},
    rootFiles: async () => new Map([["", 8]]),
    listDirectories: async () => {
      await release.promise;
      return fixtureListing({directories: new Map([["", 48], ["archives", 40]]), partial: null});
    }});
  const walking = monitor.measure();
  const attempt = db.prepare("SELECT id, finished_at FROM storage_reconciles").get()!;
  assert.equal(attempt.finished_at, null);
  await monitor.setLedgerEnabled(true);
  assert.equal(monitor.usage().measuring, true);
  now += 375;
  release.resolve();
  await walking;

  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  try {
    const saved = new StorageLedgerStore(reopened);
    assert.deepEqual(reopened.prepare("SELECT id, finished_at FROM storage_reconciles").all().map(r => [r.id, r.finished_at]), [[attempt.id, now]]);
    const record = saved.latestReconcile()!;
    assert.equal(record.outcome, "complete");
    assert.equal(record.detail.adopted, true);
    assert.deepEqual(saved.lastAdoption(), {startedAt: 1000, finishedAt: now, durationMs: 375, resolvedRoot: ROOT});
    assert.equal(saved.readRetainedWalk(), null);
    assert.deepEqual(new Map(saved.readUnits().map(unit => [unit.key, unit.bytes])), new Map([["", 8], ["archives", 40]]));
    const restored = new StorageUsageMonitor({root: ROOT, store: saved, ledgerEnabled: true, onChange() {}}).usage();
    assert.equal(restored.tracking?.restored, true);
    assert.equal(restored.totalBytes, 48);
    assert.equal(restored.measuredAt, now);
    assert.equal(restored.updatedAt, now);
    assert.equal(restored.durationMs, 375);
  } finally {
    reopened.close();
  }
});

for (const timing of ["after", "during"]) {
  test(`hard-link activation ${timing} the walk restores its total and six-hour schedule on restart`, async t => {
    t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
    const store = new StorageLedgerStore(db);
    const root = tempDir("walk-only-linked-file-");
    mkdirSync(join(root, "archives"));
    const file = join(root, "harness.db");
    writeFileSync(file, Buffer.alloc(256 * 1024, 1));
    linkSync(file, join(root, "archives", "alias"));
    const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000};
    const deps = {root, store, monotonicNow: Date.now, onChange() {}, volume: async () => ({totalBytes: 100, freeBytes: 50})};
    const monitor = new StorageUsageMonitor(deps);
    const stop = monitor.start(schedule);
    const walking = monitor.measure();
    t.mock.timers.tick(4000);
    if (timing === "during") {
      assert.equal(monitor.usage().measuring, true);
      assert.equal(store.latestReconcile()?.finishedAt, null);
      await monitor.setLedgerEnabled(true);
    }
    await walking;
    const before = monitor.usage();
    assert.ok(before.totalBytes && before.totalBytes >= lstatSync(file).blocks * 512);
    if (timing === "after") await monitor.setLedgerEnabled(true);
    assert.equal(before.measuredAt, 104_000);
    const due = before.startedAt! + schedule.measureEveryMs;
    const after = monitor.usage();
    assert.equal(after.tracking?.mode, "ledger");
    assert.equal(after.totalBytes, before.totalBytes);
    assert.equal(after.updatedAt, before.measuredAt);
    assert.deepEqual(store.readUnits(), []);
    assert.equal(store.lastAdoption(), null);
    assert.equal(store.listReconciles(200).length, 1);
    assert.equal(store.latestReconcile()?.detail.adopted, false);
    assert.equal(after.reconcile?.nextDueAt, due);
    t.mock.timers.tick(schedule.firstMeasureMs);
    assert.equal(store.listReconciles(200).length, 1);
    stop();

    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    const restarted = new StorageUsageMonitor({...deps, ledgerEnabled: true, store: new StorageLedgerStore(reopened)});
    const stopRestarted = restarted.start(schedule);
    try {
      const restored = restarted.usage();
      assert.equal(restored.totalBytes, before.totalBytes);
      assert.equal(restored.updatedAt, before.measuredAt);
      assert.equal(restored.durationMs, 4000);
      assert.deepEqual(restored.categories, before.categories);
      assert.equal(restored.tracking?.restored, true);
      assert.equal(restored.reconcile?.nextDueAt, due);
      const oldBlocks = lstatSync(file).blocks;
      writeFileSync(file, Buffer.alloc((timing === "after" ? 64 : 512) * 1024, 1));
      const delta = (lstatSync(file).blocks - oldBlocks) * 512;
      assert.ok(timing === "after" ? delta < 0 : delta > 0);
      t.mock.timers.tick(due - Date.now() - 1);
      assert.equal(store.listReconciles(200).length, 1);
      t.mock.timers.tick(1);
      assert.equal(store.listReconciles(200).length, 2);
      assert.equal(store.latestReconcile()?.startedAt, due);
      await restarted.measure();
      const scheduled = store.latestReconcile()!;
      assert.equal(scheduled.detail.adopted, true);
      assert.equal(scheduled.trigger, "scheduled");
      assert.equal(scheduled.ledgerBytes, before.totalBytes);
      assert.equal(scheduled.walkedBytes, before.totalBytes + delta);
      assert.equal(scheduled.driftBytes, delta);
      assert.equal(scheduled.absDriftBytes, Math.abs(delta));
      assert.deepEqual(scheduled.detail.byCategory, {});
      assert.deepEqual(scheduled.detail.topUnits, []);
      assert.equal(restarted.usage().totalBytes, scheduled.walkedBytes);
      const nextRestart = new StorageUsageMonitor({...deps, ledgerEnabled: true}).usage();
      assert.equal(nextRestart.updatedAt, due);
      assert.equal(nextRestart.totalBytes, restarted.usage().totalBytes);
    } finally {
      stopRestarted();
      reopened.close();
    }
  });
}

for (const enabled of [false, true]) {
  test(`root inventory failure with a saved baseline in ${enabled ? "ledger" : "walk-only"} mode`, async () => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption");
    const store = new StorageLedgerStore(db);
    let now = 1000;
    let inventoryCalls = 0;
    let listings = 0;
    const deps = {
      root: ROOT, store, now: () => now, monotonicNow: () => now, onChange() {},
      rootFiles: async () => {
        if (++inventoryCalls > 1) {
          now += 25;
          throw new Error("inventory unavailable");
        }
        return new Map([["", 0]]);
      },
      listDirectories: async () => {
        const bytes = ++listings === 1 ? 80 : 40;
        if (listings === 2) now += 100;
        return fixtureListing({directories: new Map([["", bytes], ["archives", bytes]]), partial: null});
      },
    };
    const monitor = new StorageUsageMonitor({...deps, ledgerEnabled: true});
    await monitor.measure();
    const units = store.readUnits();
    const adoption = store.lastAdoption();
    assert.deepEqual(adoption, {startedAt: 1000, finishedAt: 1000, durationMs: 0, resolvedRoot: ROOT});
    monitor.setLedgerEnabled(enabled);
    now = 2000;
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(listings, 2);
    assert.equal(inventoryCalls, 2);
    assert.equal(row.startedAt, 2000);
    assert.equal(row.finishedAt, enabled ? 2125 : 2100);
    assert.equal(row.outcome, enabled ? "failed" : "complete");
    assert.equal(row.ledgerBytes, 80);
    assert.equal(row.walkedBytes, 40);
    assert.equal(row.driftBytes, -40);
    assert.equal(row.absDriftBytes, 40);
    assert.deepEqual(row.detail.byCategory, {});
    assert.deepEqual(row.detail.topUnits, []);
    assert.equal(row.detail.adopted, false);
    assert.deepEqual(store.lastAdoption(), adoption);
    assert.deepEqual(store.readUnits(), units);
    const usage = monitor.usage();
    assert.equal(usage.totalBytes, enabled ? 80 : 40);
    assert.equal(usage.measuredAt, enabled ? adoption.finishedAt : 2100);
    assert.equal(usage.updatedAt, enabled ? adoption.finishedAt : undefined);
    assert.equal(usage.error, enabled ? "inventory unavailable" : null);
  });
}

for (const scenario of ["listing", "adoption", "walk-only"]) {
  const name = scenario === "walk-only" ? "completed walk-only history paces the first ledger walk across restart"
    : `first ledger walk with a rejected ${scenario} paces the automatic retry across restart`;
  test(name, async t => {
    t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000};
    if (scenario === "adoption") {
      db.exec(`CREATE TEMP TRIGGER reject_first_adoption BEFORE INSERT ON storage_ledger_adoption
        BEGIN SELECT RAISE(ABORT, 'first adoption rejected'); END`);
      t.after(() => db.exec("DROP TRIGGER reject_first_adoption"));
    }
    let walks = 0;
    const deps = {
      root: ROOT, ledgerEnabled: true, monotonicNow: Date.now, onChange() {},
      volume: async () => ({totalBytes: 100, freeBytes: 50}),
      rootFiles: async () => new Map([["", 24]]),
      listDirectories: async () => {
        if (++walks === 1 && scenario === "listing") throw new Error("first walk failed");
        return fixtureListing({directories: new Map([["", 24]]), partial: null});
      },
    };
    const first = new StorageUsageMonitor({...deps, store, newStateDatabase: true, ledgerEnabled: scenario !== "walk-only"});
    const stopFirst = first.start(schedule);
    t.mock.timers.tick(schedule.firstMeasureMs);
    const startedAt = Date.now();
    assert.equal(walks, 1);
    const inFlight = first.measure();
    t.mock.timers.tick(500);
    await inFlight;
    stopFirst();
    const attempt = store.latestReconcile()!;
    assert.equal(attempt.trigger, "first");
    assert.equal(attempt.outcome, scenario === "listing" ? "failed" : "complete");
    assert.equal(attempt.detail.adopted, false);
    assert.equal(attempt.finishedAt, startedAt + 500);
    assert.deepEqual(store.readUnits(), []);
    assert.equal(store.lastAdoption(), null);
    assert.equal(store.readRetainedWalk(), null);

    t.mock.timers.tick(60_000);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    const restarted = new StorageUsageMonitor({...deps, store: new StorageLedgerStore(reopened)});
    const stop = restarted.start(schedule);
    try {
      const due = startedAt + schedule.measureEveryMs;
      assert.equal(restarted.usage().totalBytes, null);
      assert.equal(restarted.usage().reconcile?.nextDueAt, due);
      t.mock.timers.tick(due - Date.now() - 1);
      assert.equal(walks, 1);
      t.mock.timers.tick(1);
      assert.equal(walks, 2);
      await restarted.measure();
      assert.equal(store.latestReconcile()?.startedAt, due);
      assert.equal(restarted.usage().totalBytes, 24);
    } finally {
      stop();
      reopened.close();
    }
  });
}

test("rejected activation import restores the retained walk and its schedule on reopen", async t => {
  t.mock.timers.enable({apis: ["setInterval", "setTimeout", "Date"], now: 100_000});
  const db = openDb();
  db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let walks = 0;
  const deps = {
    root: ROOT, monotonicNow: Date.now, onChange() {},
    volume: async () => ({totalBytes: 100, freeBytes: 50}),
    rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => {
      walks++;
      return fixtureListing({directories: new Map([["", 128], ["archives", 128]]), partial: null});
    },
  };
  const monitor = new StorageUsageMonitor({...deps, store});
  const schedule = {firstMeasureMs: 120_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 60_000};
  const stopFirst = monitor.start(schedule);
  const startedAt = Date.now();
  const walking = monitor.measure();
  t.mock.timers.tick(1250);
  await walking;
  const finishedAt = Date.now();
  assert.equal(monitor.usage().totalBytes, 128);
  t.mock.timers.tick(60_000);
  const warning = t.mock.method(console, "warn");
  db.exec(`CREATE TEMP TRIGGER reject_import BEFORE INSERT ON storage_ledger_adoption
    BEGIN SELECT RAISE(ABORT, 'activation adoption rejected'); END`);
  try {
    await monitor.setLedgerEnabled(true);
    assert.ok(warning.mock.calls.some(call => String(call.arguments[1]).includes("activation adoption rejected")));
  } finally {
    db.exec("DROP TRIGGER reject_import");
  }
  stopFirst();

  const reopened = new DatabaseSync(join(stateHome, "harness.db"));
  const persisted = new StorageLedgerStore(reopened);
  const restarted = new StorageUsageMonitor({...deps, store: persisted, ledgerEnabled: true});
  const stop = restarted.start(schedule);
  try {
    assert.deepEqual(persisted.readUnits(), []);
    assert.equal(persisted.lastAdoption(), null);
    assert.equal(persisted.readRetainedWalk()?.measurement.totalBytes, 128);
    const restored = restarted.usage();
    assert.equal(restored.totalBytes, 128);
    assert.equal(restored.measuredAt, finishedAt);
    assert.equal(restored.updatedAt, finishedAt);
    assert.equal(restored.tracking?.restored, true);
    const due = startedAt + schedule.measureEveryMs;
    assert.equal(restored.reconcile?.nextDueAt, due);
    t.mock.timers.tick(due - Date.now() - 1);
    assert.equal(walks, 1);
    t.mock.timers.tick(1);
    assert.equal(walks, 2);
    await restarted.measure();
    assert.equal(persisted.lastAdoption()?.startedAt, due);
    assert.equal(persisted.readRetainedWalk(), null);
  } finally {
    stop();
    reopened.close();
  }
});

for (const nestedAlias of [false, true]) {
  test(`rejected retained measurement write during activation with ${nestedAlias ? "ambiguous" : "importable"} units`, async t => {
    const db = openDb();
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const root = tempDir("retained-write-rejection-");
    const directory = join(root, "archives");
    mkdirSync(directory);
    let now = 1000;
    const deps = {root, now: () => now, onChange() {}, store, ledgerEnabled: true};
    const monitor = new StorageUsageMonitor(deps);
    await monitor.measure();
    const saved = monitor.usage();
    monitor.setLedgerEnabled(false);
    const file = join(root, "data");
    writeFileSync(file, Buffer.alloc(256 * 1024, 1));
    if (nestedAlias) linkSync(file, join(directory, "alias"));
    now = 2000;
    await monitor.measure();
    const latest = monitor.usage();
    assert.ok(latest.totalBytes! > saved.totalBytes!);
    db.exec(`CREATE TEMP TRIGGER reject_retained BEFORE INSERT ON storage_retained_walk
      BEGIN SELECT RAISE(ABORT, 'retained measurement rejected'); END`);
    const warnings = t.mock.method(console, "warn");
    try {
      await monitor.setLedgerEnabled(true);
      assert.ok(warnings.mock.calls.some(call => call.arguments.join(" ").includes("retained measurement rejected")));
      const live = monitor.usage();
      assert.equal(live.tracking?.mode, "ledger");
      assert.equal(live.totalBytes, latest.totalBytes);
      assert.equal(live.updatedAt, latest.measuredAt);
      if (nestedAlias) assert.match(live.error ?? "", /retained measurement rejected/);
      else assert.equal(live.error, null);
    } finally {
      db.exec("DROP TRIGGER reject_retained");
    }
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    try {
      const persisted = new StorageLedgerStore(reopened);
      assert.equal(persisted.readRetainedWalk(), null);
      const restored = new StorageUsageMonitor({...deps, store: persisted}).usage();
      const expected = nestedAlias ? saved : latest;
      assert.equal(restored.tracking?.restored, true);
      assert.equal(restored.totalBytes, expected.totalBytes);
      assert.equal(restored.updatedAt, expected.measuredAt);
      assert.equal(persisted.lastAdoption()?.finishedAt, expected.measuredAt);
    } finally {
      reopened.close();
    }
  });
}

test("walk-only history compares a saved total even when it is zero and there are no unit rows", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  const monitor = new StorageUsageMonitor({root: ROOT, store, onChange() {},
    listDirectories: async () => fixtureListing({directories: new Map([["", 40]]), partial: null}),
  });
  for (const totalBytes of [0, 100]) {
    store.saveRetainedWalk({totalBytes, measuredAt: 1000, durationMs: 10, categories: [], pools: [],
      slotBytes: new Map(), partial: null}, 1000);
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.ledgerBytes, totalBytes);
    assert.equal(row.walkedBytes, 40);
    assert.equal(row.driftBytes, 40 - totalBytes);
    assert.equal(row.absDriftBytes, Math.abs(40 - totalBytes));
    assert.deepEqual(row.detail.byCategory, {});
    assert.deepEqual(row.detail.topUnits, []);
    assert.equal(row.detail.adopted, false);
    assert.equal(monitor.usage().reconcile?.driftBytes, null);
    assert.equal(store.readRetainedWalk()?.measurement.totalBytes, totalBytes);
  }
});

test("retained unit deltas survive restart, backup pruning and checkout reset without replacing unrelated bytes", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1000});
  const root = tempDir("retained-unit-deltas-");
  const store = new StorageLedgerStore(openDb());
  const slot = "worktree-pools/repo/1";
  const worktree = "worktrees/task";
  let backup = 200;
  let measured = 350;
  store.saveRetainedWalk({
    totalBytes: 1200, measuredAt: 10, durationMs: 1, partial: null,
    pools: [{name: "repo", bytes: 300}], slotBytes: new Map([[slot, 300]]),
    categories: [{id: "pools", bytes: 300}, {id: "backups", bytes: 200}, {id: "worktrees", bytes: 100}, {id: "other", bytes: 600}],
    retainedUnitBytes: new Map([[worktree, 100], ["backups/database", 200]]),
  }, 10);
  const deps = {root, store, ledgerEnabled: true, onChange() {}, directoryBytes: () => backup,
    measureUnit: async () => ({kind: "ok" as const, bytes: measured, durationMs: 0})};
  let monitor = new StorageUsageMonitor(deps);
  const touch = async (key: string, reason: "created" | "reset" | "released") => {
    monitor.touched(join(root, key), reason);
    t.mock.timers.tick(10_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await touch(slot, "reset");
  assert.equal(monitor.slotBytes(join(root, slot)), 350);
  measured = 150;
  await touch(worktree, "released");
  measured = 75;
  await touch("worktrees/new", "created");
  backup = 400;
  monitor.backupsChanged();
  assert.equal(monitor.usage().totalBytes, 1575);
  const stop = monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 60_000});
  stop();
  monitor = new StorageUsageMonitor(deps);
  assert.equal(monitor.usage().totalBytes, 1575);
  backup = 100;
  monitor.backupsChanged();
  monitor.touched(join(root, worktree), "removed");
  monitor.touched(join(root, worktree), "removed");
  assert.equal(monitor.usage().totalBytes, 1125);
  assert.equal(monitor.usage().categories.find(c => c.id === "other")?.bytes, 600);
  assert.equal(monitor.usage().measuredAt, 10);
});

test("retained backup capture and pruning change only the database directory contribution", () => {
  const store = new StorageLedgerStore(openDb());
  const sibling = 3 * GIB;
  const container = 4096;
  const initial = GIB;
  const retained = sibling + container + initial;
  store.saveRetainedWalk({
    totalBytes: retained, measuredAt: 1, durationMs: 0, partial: null, pools: [], slotBytes: new Map(),
    categories: [{id: "backups", bytes: retained}],
    retainedUnitBytes: new Map([["backups", container], ["backups/archives", sibling], ["backups/database", initial]]),
  }, 1);
  let measured = initial;
  const monitor = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, onChange() {}, directoryBytes: () => measured});
  const health = new StorageHealthService({
    backups: {status: () => databaseBackupStatusFrom(undefined), keptCopies: () => []},
    usage: monitor, limits: () => ({...DEFAULT_STORAGE_LIMITS_CONFIG, limitBytes: 3 * GIB, warnAtPercent: 100}),
    publish() {},
  });
  for (measured of [2 * GIB, 0, 0]) {
    monitor.backupsChanged();
    const {usage, problems} = health.recompute();
    assert.equal(usage.totalBytes, sibling + container + measured);
    assert.equal(usage.categories.find(category => category.id === "backups")?.bytes, usage.totalBytes);
    assert.ok(problems.some(problem => problem.kind === "storage-limit"));
  }
});

test("a retained walk applies the settled database backup size alongside the sibling and container measurements", async () => {
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
  const store = new StorageLedgerStore(db);
  let databaseBytes = 200;
  const monitor = new StorageUsageMonitor({
    root: ROOT, store, onChange() {}, fileBytes: () => 0, directoryBytes: () => databaseBytes,
    listDirectories: async () => fixtureListing({partial: null, directories: new Map([
      ["", 1000], ["backups", 550], ["backups/database", 100], ["backups/archives", 400],
    ])}),
    // The later root inventory prevents adoption of this walk-only measurement.
    rootFiles: async () => new Map([["harness.db", 9999]]),
  });
  await monitor.measure();
  await monitor.setLedgerEnabled(true);
  const units = store.readRetainedWalk()?.measurement.retainedUnitBytes;
  assert.equal(units?.get("backups/database"), 100);
  monitor.backupsChanged();
  assert.equal(units?.get("backups/archives"), 400);
  assert.equal(units?.get("backups"), 50);
  assert.equal(monitor.usage().totalBytes, 1100);
  databaseBytes = 300;
  monitor.backupsChanged();
  assert.equal(monitor.usage().totalBytes, 1200);
  assert.equal(monitor.usage().categories.find(c => c.id === "backups")?.bytes, 300);
});

for (const [event, before, after] of [["capture", 1, 3], ["prune", 3, 1]] as const) {
  test(`Phase 1 retained snapshot applies the first backup ${event} and subsequent changes exactly once`, () => {
    const db = openDb();
    const snapshot = {
      measuredAt: 100, durationMs: 10, totalBytes: (before + 1) * GIB, pools: [], slotBytes: [], partial: null,
      categories: [{id: "backups", bytes: before * GIB}, {id: "other", bytes: GIB}],
    };
    db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(100, JSON.stringify(snapshot));
    let measured = after * GIB;
    const usage = new StorageUsageMonitor({root: ROOT, store: new StorageLedgerStore(db),
      ledgerEnabled: true, onChange() {}, directoryBytes: () => measured});
    const health = new StorageHealthService({
      backups: {status: () => databaseBackupStatusFrom(undefined), keptCopies: () => []},
      usage, limits: () => ({...DEFAULT_STORAGE_LIMITS_CONFIG, limitBytes: 3 * GIB, warnAtPercent: 100}), publish() {},
    });
    for (const bytes of [after * GIB, after * GIB, 2 * GIB]) {
      measured = bytes;
      usage.backupsChanged();
      const current = health.recompute();
      assert.equal(current.usage.totalBytes, bytes + GIB);
      assert.equal(current.usage.categories.find(c => c.id === "backups")?.bytes, bytes);
      assert.equal(current.problems.some(p => p.kind === "storage-limit"), bytes + GIB >= 3 * GIB);
    }
  });
}

test("a complete total-only walk charges a first backup and preserves an unknown existing backup baseline", () => {
  const key = "backups/database";
  for (const present of [true, false]) {
    const directories = new Map([["", 500]]);
    if (present) directories.set(key, 200);
    const {fallback} = totalOnly({directories, partial: null, traversal: "root-files-first"});
    const view = new RetainedStorageWalk({...fallback, measuredAt: 10, durationMs: 1});
    assert.equal(view.bytes(key), present ? undefined : 0);
    view.update(key, 200);
    assert.equal(view.measurement.totalBytes, present ? 500 : 700);
    view.update(key, 250);
    assert.equal(view.measurement.totalBytes, present ? 550 : 750);
  }
  const partial = totalOnly({directories: new Map([["", 500]]), partial: "unreadable", traversal: "root-files-first"});
  assert.equal(partial.fallback.retainedUnitBytes.has(key), false);
});

test("adopting a removed slot cancels its old walk and preserves the queued replacement", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1000});
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption");
  const key = "worktree-pools/p/1";
  let directories = new Map([["", 10], ["worktree-pools", 10], ["worktree-pools/p", 10], [key, 10]]);
  let finish!: () => void;
  let signal!: AbortSignal;
  let calls = 0;
  const monitor = new StorageUsageMonitor({root: ROOT, ledgerEnabled: true, store: new StorageLedgerStore(db), onChange() {},
    rootFiles: async () => new Map([["", 0]]), listDirectories: async () => fixtureListing({directories, partial: null}),
    measureUnit: async (_root, _key, current) => {
      if (++calls === 1) { signal = current; await new Promise<void>(resolve => { finish = resolve; }); return {kind: "ok", bytes: 500, durationMs: 1}; }
      return {kind: "ok", bytes: 80, durationMs: 1};
    }});
  await monitor.measure();
  monitor.touched(join(ROOT, key), "reset");
  t.mock.timers.tick(1);
  monitor.touched(join(ROOT, key), "created");
  directories = new Map([["", 0]]);
  await monitor.measure();
  assert.equal(signal.aborted, true);
  finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(monitor.usage().totalBytes, 0);
  t.mock.timers.tick(1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(monitor.usage().totalBytes, 80);
});

test("a total-only retained walk attributes an existing slot once and charges a newly created slot", () => {
  const initial = {measuredAt: 1, durationMs: 1, totalBytes: 300,
    categories: [{id: "pools" as const, bytes: 0}, {id: "other" as const, bytes: 300}],
    pools: [], slotBytes: new Map<string, number>(), retainedUnitBytes: new Map<string, number>(), partial: null};
  const view = new RetainedStorageWalk(initial);
  const slot = "worktree-pools/repo/1";
  assert.equal(view.bytes(slot), undefined);
  view.update(slot, 270);
  assert.equal(view.measurement.totalBytes, 300);
  assert.deepEqual(view.measurement.categories.map(c => c.bytes), [270, 30]);
  assert.deepEqual(view.measurement.pools, [{name: "repo", bytes: 270}]);
  assert.equal(initial.retainedUnitBytes.has(slot), false, "the pending listing still has its original baseline");
  const saved = view.measurement;
  view.update(slot, 280);
  assert.equal(view.measurement.totalBytes, 310);
  assert.equal(saved.retainedUnitBytes?.get(slot), 270, "a previous snapshot can still be reimported");
  const created = "worktree-pools/repo/2";
  view.update(created, 0);
  view.update(created, 15);
  assert.equal(view.measurement.totalBytes, 325);
  view.update(slot, null);
  assert.equal(view.measurement.totalBytes, 45);
  assert.deepEqual(view.measurement.categories.map(c => c.bytes), [15, 30]);
});

test("retargeting the home during a Phase 1 inventory rebuild only publishes the new target", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const fixture = tempDir("storage-inventory-retarget-");
  const root = join(fixture, "home");
  const oldRoot = join(fixture, "old");
  const newRoot = join(fixture, "new");
  mkdirSync(join(oldRoot, "worktrees"), {recursive: true});
  const key = "worktrees/new-task";
  mkdirSync(join(newRoot, key), {recursive: true});
  symlinkSync(oldRoot, root, "dir");
  const db = openDb();
  db.exec("DELETE FROM storage_units");
  const store = new StorageLedgerStore(db);
  const original = {totalBytes: 500, measuredAt: 20, durationMs: 1, partial: null,
    categories: [{id: "worktrees", bytes: 300}, {id: "other", bytes: 200}], pools: [], slotBytes: []};
  db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(20, JSON.stringify(original));
  const walks: string[][] = [];
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {},
    listDirectories: async () => assert.fail("unexpected full walk"),
    measureUnit: async (path, key) => { walks.push([path, key]); return {kind: "ok", bytes: 77, durationMs: 0}; }});
  const stop = monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000});
  t.after(stop);
  const inventory = monitor.checkVolume();
  symlinkSync(newRoot, root + "-new", "dir");
  renameSync(root + "-new", root);
  await inventory;
  assert.equal(monitor.usage().totalBytes, original.totalBytes, "discard the old empty inventory");
  t.mock.timers.tick(10_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(walks, [[realpathSync(newRoot), key]]);
  const expected = 77 + lstatSync(join(newRoot, "worktrees")).blocks * 512;
  assert.equal(monitor.usage().categories.find(c => c.id === "worktrees")?.bytes, expected);
  assert.equal(monitor.usage().totalBytes, 200 + expected);
});

test("Phase 1 worktree upgrade replaces the old aggregate after early removal and first reset, preserving other categories", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const root = tempDir("phase-one-worktrees-");
  const db = openDb();
  const store = new StorageLedgerStore(db);
  db.exec("DELETE FROM storage_units");
  const key = "worktrees/task";
  const sibling = "check-worktrees/check";
  const removed = "worktrees/removed-before-measurement";
  for (const name of [key, sibling, removed]) mkdirSync(join(root, name), {recursive: true});
  writeFileSync(join(root, "worktrees", "loose"), Buffer.alloc(8192, 1));
  const containers = ["worktrees", "worktrees/loose", "check-worktrees"].reduce((sum, name) =>
    sum + lstatSync(join(root, name)).blocks * 512, 0);
  const other = GIB;
  const old = {measuredAt: 100, durationMs: 1, totalBytes: other + containers + 600,
    categories: [{id: "worktrees", bytes: containers + 600}, {id: "other", bytes: other}],
    pools: [], slotBytes: [], partial: null};
  db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(100, JSON.stringify(old));
  // These older ledger rows were never adopted by the retained walk.
  store.writeUnits([key, sibling, removed].map(key => ({key, bytes: 900, source: "reconcile", measuredAt: 99, intervalMs: null, walkMs: null})), []);
  let bytes = 2 * GIB;
  const walks: string[] = [];
  const deps = {root, store, ledgerEnabled: true, onChange() {},
    listDirectories: async () => assert.fail("unexpected full walk"),
    measureUnit: async (_root: string, name: string) => {
      walks.push(name);
      return {kind: "ok" as const, bytes: name === key ? bytes : 300, durationMs: 0};
    }};
  const schedule = {firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000};
  let monitor = new StorageUsageMonitor(deps);
  rmSync(join(root, removed), {recursive: true});
  monitor.touched(join(root, removed), "removed");
  monitor.touched(join(root, key), "reset");
  const stopFirstDaemon = monitor.start(schedule);
  await monitor.checkVolume();
  const tick = async () => {
    t.mock.timers.tick(10_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await tick();
  assert.equal(monitor.usage().totalBytes, old.totalBytes, "hold the aggregate until its siblings are sized");
  assert.deepEqual(walks, [key]);
  stopFirstDaemon();
  const saved = store.readRetainedWalk()!.measurement;
  assert.equal(saved.rebuildingWorktrees, true);
  assert.equal(saved.retainedUnitBytes?.get(key), bytes);
  assert.equal(saved.totalBytes, old.totalBytes);

  bytes += GIB;
  monitor = new StorageUsageMonitor(deps);
  const stopSecondDaemon = monitor.start(schedule);
  assert.equal(monitor.usage().totalBytes, old.totalBytes);
  await monitor.checkVolume();
  await tick();
  assert.equal(monitor.usage().totalBytes, old.totalBytes, "a persisted observation cannot complete the new inventory");
  await tick();
  assert.deepEqual(walks.slice(1).sort(), [key, sibling].sort(), "both live checkouts were freshly measured");
  const health = new StorageHealthService({backups: {status: () => databaseBackupStatusFrom(undefined), keptCopies: () => []},
    usage: monitor, limits: () => ({...DEFAULT_STORAGE_LIMITS_CONFIG, limitBytes: 3 * GIB, warnAtPercent: 100}), publish() {}});

  const assertCurrent = (current: typeof monitor, children: number) => {
    const usage = current.usage();
    assert.equal(usage.categories.find(category => category.id === "worktrees")?.bytes, containers + children);
    assert.equal(usage.categories.find(category => category.id === "other")?.bytes, other);
    assert.equal(usage.totalBytes, other + containers + children);
    assert.equal(usage.measuredAt, old.measuredAt);
  };
  assertCurrent(monitor, bytes + 300);
  assert.ok(health.recompute().problems.some(problem => problem.kind === "storage-limit"));
  bytes = 100;
  monitor.touched(join(root, key), "released");
  await tick();
  assertCurrent(monitor, bytes + 300);
  monitor.touched(join(root, sibling), "removed");
  monitor.touched(join(root, sibling), "removed");
  assertCurrent(monitor, bytes);
  stopSecondDaemon();
  assertCurrent(new StorageUsageMonitor(deps), bytes);
});

test("removing the last Phase 1 Git worktree clears its allocation before any unit walk", async () => {
  const root = tempDir("phase-one-removed-worktree-");
  const db = openDb();
  db.exec("DELETE FROM storage_units");
  const old = {measuredAt: 100, durationMs: 1, totalBytes: 3 * GIB,
    categories: [{id: "worktrees", bytes: 2 * GIB}, {id: "other", bytes: GIB}],
    pools: [], slotBytes: [], partial: null};
  db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(100, JSON.stringify(old));
  const walks: string[] = [];
  const monitor = new StorageUsageMonitor({root, store: new StorageLedgerStore(db), ledgerEnabled: true, onChange() {},
    measureUnit: async (_, key) => { walks.push(key); return {kind: "gone", durationMs: 0}; }});
  monitor.touched(join(root, "check-worktrees", "completed"), "removed");
  await monitor.checkVolume();
  assert.equal(monitor.usage().categories.find(category => category.id === "worktrees")?.bytes, 0);
  assert.equal(monitor.usage().totalBytes, GIB);
  assert.equal(monitor.usage().tracking?.pendingUnits, 0);
  assert.deepEqual(walks, []);
});

for (const first of ["partial", "failed"] as const) {
  test(`an incomplete first Git walk (${first}) keeps the Phase 1 aggregate until its backed-off retry`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1_000_000});
    const root = tempDir("incomplete-git-rebuild-");
    const [a, b] = ["worktrees/a", "worktrees/b"] as const;
    for (const key of [a, b]) mkdirSync(join(root, key), {recursive: true});
    const remainder = lstatSync(join(root, "worktrees")).blocks * 512;
    const db = openDb();
    const store = new StorageLedgerStore(db);
    db.exec("DELETE FROM storage_units");
    const old = {measuredAt: 1, durationMs: 1, totalBytes: 5000,
      categories: [{id: "worktrees", bytes: 3000}, {id: "other", bytes: 2000}], pools: [], slotBytes: [], partial: null};
    db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(1, JSON.stringify(old));
    store.writeUnits([{key: b, bytes: 700, measuredAt: 1, source: "reconcile", intervalMs: null, walkMs: null}], []);
    const walks: string[] = [];
    const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {},
      listDirectories: async () => assert.fail("unexpected full walk"),
      measureUnit: async (_, key) => {
        walks.push(key);
        if (walks.length === 2) return first === "partial" ? {kind: first, bytes: 750, durationMs: 0} : {kind: first, durationMs: 0};
        return {kind: "ok", bytes: key === a ? 100 : 800, durationMs: 0};
      }});
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    await monitor.checkVolume();
    await tick(1);
    await tick(1000);
    assert.deepEqual(walks, [a, b]);
    assert.equal(monitor.usage().totalBytes, old.totalBytes);
    await tick(4 * 60_000 - 1);
    await monitor.checkVolume();
    assert.equal(monitor.usage().tracking?.pendingUnits, 0);
    await tick(1);
    await monitor.checkVolume();
    await tick(1);
    assert.deepEqual(walks, [a, b, b]);
    assert.equal(monitor.usage().categories.find(row => row.id === "worktrees")?.bytes, remainder + 900);
    assert.equal(monitor.usage().totalBytes, 2000 + remainder + 900);
  });
}

test("a queued release is durable before its walk starts and refreshes an already sized idle slot on restart", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000});
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const key = "worktree-pools/p/1";
  const root = tempDir("queued-release-");
  const slot = join(root, key, "repo");
  mkdirSync(slot, {recursive: true});
  store.writeUnits([{key, bytes: 100, source: "unit-walk", measuredAt: Date.now(), intervalMs: 900_000, walkMs: 1}], [], Date.now(), []);
  const schedule = {firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000};
  const held = deferred();
  const walked: string[] = [];
  const original = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {},
    measureUnit: async (_, unit) => {
      walked.push(unit);
      await held.promise;
      return {kind: "ok", bytes: 100, durationMs: 1};
    }});
  const stopOriginal = original.start(schedule);
  await original.checkVolume();
  original.touched(join(root, "worktrees/busy"), "reset");
  t.mock.timers.tick(1);
  original.touched(slot, "released");
  assert.deepEqual(walked, ["worktrees/busy"]);
  const connection = new DatabaseSync(join(stateHome, "harness.db"));
  t.after(() => connection.close());
  const reopened = new StorageLedgerStore(connection);
  assert.deepEqual(reopened.readPoolSlotRetries(), [key], "committed even before shutdown flush");
  stopOriginal();
  held.resolve();

  const resumed: string[] = [];
  const checks = store.listReconciles(200).length;
  const restarted = new StorageUsageMonitor({root, store: reopened, ledgerEnabled: true, onChange() {}, leasedUnitPaths: () => [],
    measureUnit: async (_, unit) => { resumed.push(unit); return {kind: "ok", bytes: 350, durationMs: 1}; }});
  assert.equal(restarted.slotBytes(slot), 100);
  const stop = restarted.start(schedule);
  await restarted.checkVolume();
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(resumed, [key]);
  assert.equal(restarted.slotBytes(slot), 350);
  stop();
  assert.equal(store.readUnits().find(unit => unit.key === key)?.bytes, 350);
  assert.deepEqual(store.readPoolSlotRetries(), []);
  assert.equal(store.listReconciles(200).length, checks);
});

for (const retained of [false, true]) {
  test(`an unfinished idle slot retry survives an abrupt restart with ${retained ? "a retained walk" : "ledger rows"}`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000});
    const root = tempDir("released-pool-retry-");
    const db = openDb();
    db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk");
    const store = new StorageLedgerStore(db);
    const key = "worktree-pools/pool/1";
    const path = join(root, key, "repo");
    mkdirSync(path, {recursive: true});
    if (retained) {
      store.saveRetainedWalk({measuredAt: 1, durationMs: 0, totalBytes: 100,
        categories: [{id: "pools", bytes: 100}], pools: [{name: "pool", bytes: 100}],
        slotBytes: new Map([[key, 100]]), partial: null}, 1);
    } else {
      store.writeUnits([{key, bytes: 100, measuredAt: 1, source: "reconcile", intervalMs: null, walkMs: null}], []);
    }
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    const failed = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {},
      measureUnit: async () => ({kind: "failed", durationMs: 2})});
    failed.touched(path, "released");
    await tick(1);
    assert.equal(failed.slotBytes(path), 100);
    const reopened = new DatabaseSync(join(stateHome, "harness.db"));
    t.after(() => reopened.close());
    const saved = new StorageLedgerStore(reopened);
    assert.deepEqual(saved.readPoolSlotRetries(), [key], "durable before shutdown or the periodic flush");

    const retryKeys: string[] = [];
    const fullWalks = store.listReconciles(200).length;
    const restarted = new StorageUsageMonitor({root, store: saved, ledgerEnabled: true, leasedUnitPaths: () => [], onChange() {},
      measureUnit: async (_, key) => { retryKeys.push(key); return {kind: "ok", bytes: 250, durationMs: 1}; }});
    assert.equal(restarted.slotBytes(path), 100);
    const stop = restarted.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000});
    await restarted.checkVolume();
    for (let minute = 0; minute < 6; minute++) await tick(60_000);
    assert.deepEqual(retryKeys, [key]);
    assert.equal(restarted.slotBytes(path), 250);
    stop();
    assert.deepEqual(store.readPoolSlotRetries(), []);
    assert.equal(store.readUnits().find(unit => unit.key === key)?.bytes, 250);
    assert.equal(store.listReconciles(200).length, fullWalks);
  });
}

test("combined file growth caps dirty intervals in the threshold band and promotes every growing unit at the crossing", async t => {
  const root = tempDir("watch-threshold-band-");
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_reconciles; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const minute = 60_000;
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000});
  const keys = Array.from({length: 21}, (_, i) => "worktrees/slot-" + i);
  const bytes = 2 * GIB;
  for (const key of keys) mkdirSync(join(root, key), {recursive: true});
  store.writeUnits(keys.map(key => ({key, bytes, source: "unit-walk", measuredAt: Date.now(),
    walkMs: 10, intervalMs: 60 * minute})), [], Date.now());
  const warning = keys.length * bytes + GIB + 150 * 2 ** 20;
  let publish!: (report: import("../src/server/storage-watch.ts").ChangeReport) => void;
  const monitor = new StorageUsageMonitor({root, store, ledgerEnabled: true, onChange() {},
    storageThresholds: () => ({warning, limit: warning + GIB}),
    measureUnit: async () => new Promise(() => {}),
    createWatch(transition, report) {
      publish = report;
      return {state: "live", start: () => transition("live"), stop() {}, removed() {}, walked() {}};
    },
  });
  t.after(monitor.start({firstMeasureMs: 60 * minute, measureEveryMs: 360 * minute, volumeEveryMs: 60 * minute}));
  await monitor.checkVolume();
  const send = (group: string[], growthBytes: number) => publish({type: "events", postedAt: Date.now(), containers: [],
    units: group.map(key => [key, {events: 1, growthBytes, unbasedBytes: 0, unbased: false, burst: false, unsized: false}])});
  const intervals = () => new Map(store.readUnits().map(unit => [unit.key, unit.intervalMs]));
  send([keys[0]!], 15 * 2 ** 20);
  t.mock.timers.tick(30_000);
  assert.equal(intervals().get(keys[0]!), 60 * minute);
  send(keys.slice(1, 20), 15 * 2 ** 20);
  t.mock.timers.tick(30_000);
  for (const key of keys.slice(0, 20)) assert.equal(intervals().get(key), 4 * minute);
  assert.equal(intervals().get(keys[20]!), 60 * minute);
  send([keys[20]!], GIB);
  t.mock.timers.tick(30_000);
  for (const key of keys) assert.equal(intervals().get(key), 2 * minute);
  assert.equal(monitor.usage().tracking!.pendingUnits, keys.length);
});

test("deactivation restores the plain walk's kept-backup baseline after a newer ledger walk", async () => {
  let kept = GIB;
  let ledgerWalk = false;
  let now = 1000;
  const usage = new StorageUsageMonitor({root: ROOT, now: () => now,
    directoryBytes: () => kept, rootFiles: async () => new Map([["", 0]]),
    listDirectories: async () => fixtureListing({partial: null, traversal: ledgerWalk ? "root-files-first" : "plain",
      directories: new Map([["", kept], ["backups", kept], ["backups/database", kept]])}),
    onChange: () => health.recompute(),
  });
  const health = new StorageHealthService({usage, publish() {},
    backups: {status: () => databaseBackupStatusFrom(undefined), keptCopies: () => [], keptDiskBytes: () => kept},
    limits: () => ({...DEFAULT_STORAGE_LIMITS_CONFIG, limitBytes: 2 * GIB, warnAtPercent: 100})});
  await usage.measure();
  await usage.setLedgerEnabled(true);
  kept = 3 * GIB;
  usage.backupsChanged();
  ledgerWalk = true;
  now++;
  await usage.measure();
  const before = health.recompute();
  usage.setLedgerEnabled(false);
  const after = health.recompute();
  assert.equal(after.usage.measuredAt, 1000);
  assert.equal(after.usage.totalBytes, 3 * GIB);
  assert.equal(after.usage.categories.find(c => c.id === "backups")?.bytes, kept);
  assert.ok(before.problems.some(p => p.kind === "storage-limit"));
  assert.deepEqual(after.problems, before.problems);
});

test("reactivation replays a grown idle row and retries its rejected write with its timestamp", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 100_000});
  const db = openDb();
  db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_reconciles; DELETE FROM storage_ledger_adoption");
  const store = new StorageLedgerStore(db);
  const key = "worktree-pools/p/1";
  const path = join(ROOT, key, "repo");
  store.writeUnits([{key, bytes: 100, source: "reconcile", measuredAt: 1000, intervalMs: null, walkMs: null}], [], 1000);
  const deps = {root: ROOT, ledgerEnabled: true, store, onChange() {},
    measureUnit: async () => ({kind: "ok" as const, bytes: 270, durationMs: 0})};
  const monitor = new StorageUsageMonitor(deps);
  monitor.touched(path, "released");
  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  const updatedAt = monitor.usage().updatedAt;
  assert.equal(monitor.slotBytes(path), 270);
  db.exec("CREATE TEMP TRIGGER reject_grown_slot BEFORE INSERT ON storage_units BEGIN SELECT RAISE(ABORT, 'reject new size'); END");
  try {
    assert.throws(() => monitor.setLedgerEnabled(false), /reject new size/);
    await monitor.setLedgerEnabled(true);
    assert.equal(monitor.slotBytes(path), 270);
    assert.equal(monitor.usage().totalBytes, 270);
    assert.equal(monitor.usage().tracking?.restored, false);
    assert.equal(monitor.usage().updatedAt, updatedAt);
    assert.equal(store.readUnits()[0]?.bytes, 100);
  } finally { db.exec("DROP TRIGGER reject_grown_slot"); }
  monitor.setLedgerEnabled(false);
  const restored = new StorageUsageMonitor(deps);
  assert.equal(restored.slotBytes(path), 270);
  assert.equal(restored.usage().updatedAt, updatedAt);
  assert.deepEqual(store.readPoolSlotRetries(), []);
});

test("incomplete slot walks preserve a full-walk charge through restart and verified removal", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 100_000});
  const db = openDb();
  const store = new StorageLedgerStore(db);
  const key = "worktree-pools/shared/1";
  const path = join(ROOT, key, "repo");
  for (const outcome of [{kind: "failed"}, {kind: "partial", bytes: 190}, {kind: "partial", bytes: 310}] as const) {
    db.exec("DELETE FROM storage_units; DELETE FROM storage_retained_walk; DELETE FROM storage_ledger_adoption");
    store.writeUnits([{key, bytes: 270, measuredAt: 1000, source: "reconcile", walkMs: null, intervalMs: null}], [], 1000);
    const calls: string[] = [];
    const deps = {root: ROOT, ledgerEnabled: true, store, onChange() {},
      measureUnit: async (_root: string, unit: string) => { calls.push(unit); return {...outcome, durationMs: 1}; }};

    const monitor = new StorageUsageMonitor(deps);
    monitor.touched(path, "released");
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [key]);
    const expected = outcome.kind === "partial" ? Math.max(270, outcome.bytes) : 270;
    const restart = new StorageUsageMonitor(deps);
    for (const live of [monitor, restart]) {
      live.touched(path, "removed");
      assert.equal(live.usage().totalBytes, expected);
      assert.equal(live.slotBytes(path), expected);
    }
  }
});

test("turning worktree evidence cleanup on and off re-splits the saved measurement without a walk, however it is held", async () => {
  const db = openDb();
  const store = new StorageLedgerStore(db);
  const directories = new Map([["", 1000], ["worktree-ignored-evidence", 300], ["worktree-holding", 200], ["workflow-repositories", 100],
    ["workflow-evidence", 50], ["uploads", 90]]);
  for (const held of ["adopted", "retained", "walk-only"] as const) {
    db.exec("DELETE FROM storage_reconciles; DELETE FROM storage_units; DELETE FROM storage_ledger_update; DELETE FROM storage_ledger_adoption; DELETE FROM storage_retained_walk");
    const ledgerEnabled = held !== "walk-only";
    let expanded = false;
    let walks = 0;
    const deps = {root: ROOT, store, onChange() {}, ledgerEnabled, expandedCategories: () => expanded,
      fileBytes: (path: string) => path.endsWith("/harness.db") ? 200 : null,
      rootFiles: async () => new Map([["", 10], ["harness.db", 200], ["daemon.log", 50]]),
      listDirectories: async (): Promise<WalkListing> => {
        walks++;
        const listing = {directories, partial: null};
        // A retained walk's root files cannot be told apart, so the ledger keeps the walk whole.
        return held === "retained" ? {...listing, kind: "pending", resolve: () => totalOnly(listing)} : fixtureListing(listing);
      }};
    const monitor = new StorageUsageMonitor(deps);
    await monitor.measure();
    const legacy = monitor.usage();
    assert.deepEqual(legacy.categories.map(({id}) => id), [...MEASURED_STORAGE_CATEGORY_IDS]);
    assert.equal("otherEntries" in legacy, false, "off, the payload is the original one");

    expanded = true;
    const shown = monitor.usage();
    const size = (id: string) => shown.categories.find((category) => category.id === id)?.bytes;
    assert.equal(size("removed-worktrees"), 500, held);
    assert.equal(size("evidence"), 150);
    assert.equal(shown.otherEntries?.find(({key}) => key === "uploads")?.bytes, 90);
    assert.equal(shown.otherEntries?.find(({key}) => key === "daemon.log")?.bytes, held === "retained" ? undefined : 50);
    assert.equal(shown.otherEntries?.reduce((sum, {bytes}) => sum + bytes, 0), size("other"));
    assert.equal(shown.categories.reduce((sum, {bytes}) => sum + bytes, 0), shown.totalBytes);
    assert.equal(StorageUsageSchema.safeParse(shown).success, true);

    // Saved while it is on, a retained walk still names only the categories an older daemon reads.
    await monitor.measure();
    const saved = db.prepare("SELECT * FROM storage_retained_walk").all() as Array<Record<string, unknown>>;
    assert.equal(saved.length, held === "retained" ? 1 : 0);
    for (const row of saved) {
      const json = Object.values(row).find((value): value is string => typeof value === "string" && value.startsWith("{"))!;
      const measurement = JSON.parse(json) as {categories: Array<{id: string}>};
      assert.deepEqual(measurement.categories.map(({id}) => id), [...MEASURED_STORAGE_CATEGORY_IDS]);
      assert.equal("otherBytes" in measurement, false);
    }
    // The next daemon opens what was saved and works out the same split.
    const reopened = new StorageUsageMonitor(deps).usage();
    if (ledgerEnabled) assert.equal(reopened.categories.find(({id}) => id === "removed-worktrees")?.bytes, 500);

    expanded = false;
    assert.deepEqual(monitor.usage().categories, legacy.categories);
    assert.equal(walks, 2);
  }
});

test("a retained walk saved by an older daemon opens with the new categories at zero until the next walk", () => {
  const store = new StorageLedgerStore(openDb());
  store.saveRetainedWalk({
    totalBytes: 900, measuredAt: 10, durationMs: 1, partial: null, pools: [], slotBytes: new Map(),
    categories: MEASURED_STORAGE_CATEGORY_IDS.map((id) => ({id, bytes: id === "other" ? 600 : id === "evidence" ? 300 : 0})),
  }, 10);
  const usage = new StorageUsageMonitor({root: ROOT, store, ledgerEnabled: true, onChange() {}, expandedCategories: () => true}).usage();
  const size = (id: string) => usage.categories.find((category) => category.id === id)?.bytes;
  assert.equal(usage.totalBytes, 900);
  assert.equal(size("removed-worktrees"), 0);
  assert.equal(size("evidence"), 300);
  assert.equal(size("other"), 600);
  assert.deepEqual(usage.otherEntries, []);
});
