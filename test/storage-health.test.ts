import { storagePacing } from "../src/server/storage-pacing.ts";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import {
  backupFailedProblems,
  StorageHealthSchema,
  type RemovedWorktrees,
  type StorageHealth,
  type StorageView,
} from "../src/shared/storage-health.ts";
import { databaseBackupStatusFrom } from "../src/shared/database-backups.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: Settings > Storage reads one aggregate, and each problem is one occurrence
// with a stable id. An id that changed across a daemon restart would report one failure as two;
// one that stayed after its failure cleared would hide the next one.

const stateHome = tempDir("mission-storage-health-");
// Set the supported test home before importing any server module that can resolve the DB.
process.env.MISSION_HOME = stateHome;
after(() => {
  closeDb();
  rmSync(stateHome, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { DatabaseBackupService } = await import("../src/server/database-backups/service.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { StorageHealthService } = await import("../src/server/storage-health.ts");
const { RemovedWorktreesStatus } = await import("../src/server/worktrees/removed-worktrees-status.ts");

const backupRoot = join(stateHome, "backups", "database");
const HOUR = 60 * 60 * 1_000;
const ENOSPC = async () => { throw new Error("ENOSPC: no space left on device"); };

beforeEach(() => {
  rmSync(backupRoot, { recursive: true, force: true });
  openDb().prepare("DELETE FROM app_config WHERE key = ?").run(APP_CONFIG_ENTRIES.backupsStatus.key);
});

/** A daemon generation: a backup service and a storage service over the same database. */
function daemon(options: { failing?: boolean; now?: () => number } = {}) {
  const published: StorageHealth[] = [];
  const backups = new DatabaseBackupService(openDb(), {
    root: backupRoot,
    ...(options.failing ? { onlineBackup: ENOSPC } : {}),
    ...(options.now ? { now: () => new Date(options.now!()) } : {}),
  });
  const health = new StorageHealthService({
    backups,
    now: options.now,
    publish: (value) => published.push(value),
  });
  backups.onChange(() => health.recompute());
  return { backups, health, published };
}

function problemIds(health: StorageHealth): string[] {
  return health.problems.map((problem) => problem.id);
}

test("no failure streak raises no backup problem", () => {
  assert.deepEqual(backupFailedProblems(databaseBackupStatusFrom(undefined)), []);
});

test("a failed scheduled capture raises backup-failed with an id from failingSince, stable across a restart", async () => {
  let clock = Date.UTC(2026, 9, 27, 12);
  const first = daemon({ failing: true, now: () => clock });
  await assert.rejects(first.backups.captureScheduled(), /ENOSPC/);

  const failingSince = first.backups.status().scheduled.failingSince;
  assert.equal(failingSince, clock);
  const raised = first.published.at(-1)!;
  assert.deepEqual(raised.problems, [{
    id: `backup-failed:scheduled:${failingSince}`,
    kind: "backup-failed",
    message: "Scheduled backup failed because the disk is full. Free up disk space. Mission Control retries automatically.",
    link: { target: "backups", kind: "scheduled" },
  }], "the capture's own settle published the problem");

  // A second failure later in the same streak keeps the occurrence.
  clock += 10 * 60 * 1_000;
  await assert.rejects(first.backups.captureScheduled(), /ENOSPC/);
  assert.deepEqual(problemIds(first.published.at(-1)!), [`backup-failed:scheduled:${failingSince}`]);

  // A new daemon generation over the same database reports the same id.
  const restarted = daemon({ now: () => clock });
  assert.deepEqual(problemIds(restarted.health.recompute()), [`backup-failed:scheduled:${failingSince}`]);

  // The next success clears it, and a later failure is a new occurrence with a new id.
  clock += HOUR;
  await restarted.backups.captureScheduled();
  assert.deepEqual(restarted.published.at(-1)!.problems, []);
  clock += HOUR;
  const again = daemon({ failing: true, now: () => clock });
  await assert.rejects(again.backups.captureScheduled(), /ENOSPC/);
  assert.deepEqual(problemIds(again.health.current()), [`backup-failed:scheduled:${clock}`]);
});

test("the last space refusal gives immediate advice even for a recent scheduled success", () => {
  const failure = (message: string) => backupFailedProblems(databaseBackupStatusFrom({
    scheduled: { lastSuccessAt: 1, failingSince: 2, lastFailure: { at: 2, kind: "scheduled", message } },
  }))[0]!.message;
  const legacy = "Insufficient backup workspace for snapshot: need 104857600 bytes, 67108864 available";
  assert.match(failure(legacy), /100 MiB.*64 MiB.*Free up disk space/);
  assert.match(failure(legacy + ". Backup folder holds 52428800 bytes in published copies."), /50 MiB.*Free up disk space/);
  assert.match(failure("permission denied"), /permission denied/);
});

test("scheduled health crosses twice the configured interval even without another capture and survives manual success", async t => {
  const start = Date.UTC(2026, 9, 27, 12);
  let clock = start;
  const { backups, health } = daemon({ now: () => clock });
  await backups.captureScheduled();
  const key = APP_CONFIG_ENTRIES.backups.key;
  t.after(() => { openDb().prepare("DELETE FROM app_config WHERE key = ?").run(key); });
  openDb().prepare("INSERT OR REPLACE INTO app_config(key, value) VALUES (?, ?)").run(key, JSON.stringify({ intervalHours: 3 }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  clock += 6 * HOUR;
  assert.deepEqual(health.recompute().problems, []);
  clock++;
  t.mock.timers.tick(1);
  const warning = health.current().problems[0]!;
  assert.match(warning.message, /more than 6 hours/);
  t.mock.timers.reset();
  await backups.captureManual();
  assert.deepEqual(health.current().problems, [warning]);
  assert.deepEqual(daemon({ now: () => clock }).health.recompute().problems, [warning]);
  await backups.captureScheduled();
  assert.deepEqual(health.current().problems, []);
});

test("a schedule with no success gets a durable grace period that manual successes cannot restart", async () => {
  let clock = Date.UTC(2026, 9, 27, 12);
  const first = daemon({ now: () => clock });
  first.backups.startSchedule();
  assert.deepEqual(first.health.recompute().problems, []);
  clock += HOUR;
  await first.backups.captureManual();
  const restarted = daemon({ now: () => clock });
  restarted.backups.startSchedule();
  clock += HOUR + 1;
  assert.match(restarted.health.recompute().problems[0]!.message, /more than 2 hours/);
});

test("a Back up now failure raises only backup-failed:manual, and a manual success clears both kinds", async () => {
  let clock = Date.UTC(2026, 9, 27, 12);
  const failing = daemon({ failing: true, now: () => clock });
  await assert.rejects(failing.backups.captureManual(), /ENOSPC/);
  assert.deepEqual(problemIds(failing.published.at(-1)!), [`backup-failed:manual:${clock}`]);
  assert.equal(failing.published.at(-1)!.backups.status.scheduled.lastFailure, null);

  clock += HOUR;
  await assert.rejects(failing.backups.captureScheduled(), /ENOSPC/);
  assert.deepEqual(problemIds(failing.published.at(-1)!), [
    `backup-failed:manual:${clock - HOUR}`,
    `backup-failed:scheduled:${clock}`,
  ]);

  clock += 1_000;
  const working = daemon({ now: () => clock });
  await working.backups.captureManual();
  const cleared = working.published.at(-1)!;
  assert.deepEqual(cleared.problems, []);
  assert.equal(cleared.backups.status.scheduled.failingSince, null);
  assert.deepEqual(cleared.backups.copies.map((copy) => copy.kind), ["manual"]);
});

test("a scheduled success clears a stale Back up now failure too", async () => {
  let clock = Date.UTC(2026, 9, 27, 12);
  const failing = daemon({ failing: true, now: () => clock });
  await assert.rejects(failing.backups.captureManual(), /ENOSPC/);
  assert.deepEqual(problemIds(failing.published.at(-1)!), [`backup-failed:manual:${clock}`]);

  clock += HOUR;
  const working = daemon({ now: () => clock });
  await working.backups.captureScheduled();
  const cleared = working.published.at(-1)!;
  assert.deepEqual(cleared.problems, []);
  assert.equal(cleared.backups.status.manual.failingSince, null);
  assert.equal(cleared.backups.status.manual.consecutiveFailures, 0);
  assert.equal(cleared.backups.status.manual.lastSuccessAt, null, "a scheduled success is not a manual one");
});

test("the aggregate lists kept copies newest first with their total size, and publishes only on change", () => {
  mkdirSync(backupRoot, { recursive: true });
  writeFileSync(join(backupRoot, `scheduled-20261027T100000000Z-${"a".repeat(32)}.sqlite3`), "12345");
  writeFileSync(join(backupRoot, `pre-migration-20261027T110000000Z-${"b".repeat(32)}.sqlite3`), "123");
  writeFileSync(join(backupRoot, "notes.txt"), "not a copy");
  const { health, published } = daemon();

  const first = health.recompute();
  assert.deepEqual(first.backups.copies.map(({ kind, at, bytes }) => ({ kind, at, bytes })), [
    { kind: "preMigration", at: Date.UTC(2026, 9, 27, 11), bytes: 3 },
    { kind: "scheduled", at: Date.UTC(2026, 9, 27, 10), bytes: 5 },
  ]);
  assert.equal(first.backups.totalBytes, 8);
  assert.equal(published.length, 1);

  health.recompute();
  assert.equal(published.length, 1, "an unchanged aggregate wakes no browser");

  writeFileSync(join(backupRoot, `manual-20261027T120000000Z-${"c".repeat(32)}.sqlite3`), "1");
  assert.equal(health.recompute().backups.totalBytes, 9);
  assert.equal(published.length, 2);
});

test("a throwing change listener is reported and never turns a capture or prune around", async () => {
  const warnings: unknown[] = [];
  const originalWarn = console.warn;
  console.warn = (message: unknown) => { warnings.push(message); };
  const throwing = () => { throw new Error("listener exploded"); };
  try {
    const working = new DatabaseBackupService(openDb(), { root: backupRoot });
    working.onChange(throwing);
    const record = await working.captureManual();
    assert.equal(record.kind, "manual", "a successful capture still resolves");
    assert.deepEqual(working.keptCopies().map((copy) => copy.filename), [record.filename]);

    const failing = new DatabaseBackupService(openDb(), { root: backupRoot, onlineBackup: ENOSPC });
    failing.onChange(throwing);
    await assert.rejects(failing.captureScheduled(), /ENOSPC: no space left on device/);

    for (let hour = 10; hour < 15; hour += 1) {
      writeFileSync(join(backupRoot, `scheduled-20261027T${hour}0000000Z-${String(hour).padStart(32, "e")}.sqlite3`), "copy");
    }
    working.prune();
    assert.equal(
      working.keptCopies().filter((copy) => copy.kind === "scheduled").length,
      3,
      "prune still removed the copies above the default count",
    );
    assert.ok(warnings.length >= 3, "each throw is reported");
    assert.ok(warnings.every((warning) => /change listener failed: listener exploded/.test(String(warning))));
  } finally {
    console.warn = originalWarn;
  }
});

test("the registry carries the aggregate in the snapshot and emits it as storage_health", () => {
  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  assert.equal(
    registry.snapshot().storageHealth,
    null,
    "unseeded: unknown, never an empty aggregate that reads as no copies and no problems",
  );

  const health = new StorageHealthService({
    backups: {
      status: () => databaseBackupStatusFrom({ scheduled: { failingSince: 5, consecutiveFailures: 1 } }),
      keptCopies: () => [],
    },
    publish: (value) => registry.setStorageHealth(value),
  });
  health.recompute();
  health.recompute();
  const frames = events.filter((event) => event.type === "storage_health");
  assert.equal(frames.length, 1);
  assert.deepEqual(problemIds(registry.snapshot().storageHealth!), ["backup-failed:scheduled:5"]);
});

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

test("GET /api/storage returns the aggregate and config, and a saved count prunes what it lists", async () => {
  mkdirSync(backupRoot, { recursive: true });
  for (let hour = 10; hour < 15; hour += 1) {
    writeFileSync(join(backupRoot, `scheduled-20261027T${hour}0000000Z-${String(hour).padStart(32, "d")}.sqlite3`), "copy");
  }
  const { backups, health, published } = daemon();
  const routes = app({ databaseBackups: backups, storageHealth: health });

  const read = await routes.request("/api/storage", { headers: HEADERS });
  assert.equal(read.status, 200);
  const view = await read.json() as StorageView;
  assert.equal(view.health.backups.copies.length, 5, "seeded copies above the default count are listed until a prune");
  assert.deepEqual(view.config, {
    scheduledCount: 3,
    preMigrationCount: 2,
    intervalHours: 1,
    scheduledMaxAgeDays: null,
    preMigrationMaxAgeDays: null,
    maxTotalBytes: null,
  });

  // Lowering the count deletes copies, so the save is refused until it names them.
  const unconfirmed = await routes.request("/api/storage/backups/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ scheduledCount: 2 }),
  });
  assert.equal(unconfirmed.status, 409);
  const preview = await unconfirmed.json() as { error: string; remove: string[] };
  assert.equal(preview.error, "preview_required");
  assert.equal(preview.remove.length, 3);
  const saved = await routes.request("/api/storage/backups/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ scheduledCount: 2, expectRemove: preview.remove }),
  });
  assert.equal(saved.status, 200);
  assert.equal(published.at(-1)!.backups.copies.length, 2, "the save's prune published the smaller list");

  const refused = await routes.request("/api/storage/backups/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ scheduledCount: 49 }),
  });
  assert.equal(refused.status, 400);

  const reread = await (await routes.request("/api/storage", { headers: HEADERS })).json() as StorageView;
  assert.equal(reread.config.scheduledCount, 2);
  assert.deepEqual(
    reread.health.backups.copies.map((copy) => new Date(copy.at).getUTCHours()),
    [14, 13],
    "the newest copies are the ones kept",
  );
  // The config is per database; leave it at the default for any test after this one.
  await routes.request("/api/storage/backups/config", {
    method: "PUT",
    headers: HEADERS,
    body: JSON.stringify({ scheduledCount: 3 }),
  });
});

test("GET /api/storage answers 503 without a storage service", async () => {
  const response = await app().request("/api/storage", { headers: HEADERS });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "service_unavailable",
    message: "Storage health service is unavailable",
  });
});

for (const [divisor, clearanceMs] of [[1, 300_000], [60, 5_000]] as const) {
  test(`a ledger warning keeps its occurrence until ${clearanceMs}ms below the limit at pace divisor ${divisor}`, async t => {
    const {DEFAULT_STORAGE_LIMITS_CONFIG} = await import("../src/shared/storage-limits.ts");
    t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1000});
    let total = 300 * 2 ** 20;
    let ledger = true;
    const service = new StorageHealthService({
      pacing: storagePacing(String(divisor)), backups: daemon().backups, publish() {},
      limits: () => ({...DEFAULT_STORAGE_LIMITS_CONFIG, limitBytes: 256 * 2 ** 20, warnAtPercent: 100}),
      usage: {volume: () => null, usage: () => ({
        root: "/state", measuredAt: 1, durationMs: 1, measuring: false, error: null,
        totalBytes: total, categories: [], pools: [],
        tracking: {mode: ledger ? "ledger" : "walk-only", restored: false, watcher: "off", pendingUnits: 0, unconfirmedUnits: 0},
      })},
    });
    const occurrence = () => service.recompute().problems.find(p => p.kind === "storage-limit")?.id;
    const first = occurrence();
    assert.ok(first);
    total = 0;
    assert.equal(occurrence(), first);
    assert.match(service.recompute().problems.find(p => p.kind === "storage-limit")!.message, /below your .* warning threshold/);
    t.mock.timers.tick(clearanceMs - 1);
    assert.equal(occurrence(), first);
    total = 300 * 2 ** 20;
    assert.equal(occurrence(), first);
    total = 0;
    occurrence();
    t.mock.timers.tick(clearanceMs);
    assert.equal(occurrence(), undefined);
    total = 300 * 2 ** 20;
    const second = occurrence();
    assert.ok(second && second !== first);
    ledger = false;
    total = 0;
    occurrence();
    t.mock.timers.tick(1);
    total = 300 * 2 ** 20;
    assert.notEqual(occurrence(), second);
  });
}

test("the aggregate carries what automatic cleanup holds, and leaves the field out while it is not shown", () => {
  let removed: RemovedWorktrees | null = null;
  const published: StorageHealth[] = [];
  const health = new StorageHealthService({
    backups: new DatabaseBackupService(openDb(), { root: backupRoot }),
    removedWorktrees: () => removed,
    publish: (value) => published.push(value),
  });
  assert.equal("removedWorktrees" in health.recompute(), false);
  for (const automaticCleanupMode of ["on", "dry-run", "off", "disabled"] as const) {
    removed = { automaticCleanupMode, holdDays: 3, heldCount: 1, evidenceCount: 53, dueCount: 52, awaitingApprovalCount: 52, nextPurgeAt: null };
    const value = health.recompute();
    assert.deepEqual(value.removedWorktrees, removed);
    assert.deepEqual(published.at(-1)?.removedWorktrees, removed, "a change is published");
    assert.equal(StorageHealthSchema.safeParse(value).success, true);
  }
});

test("the held-worktrees reading coalesces refreshes, keeps the last answer on a failure and hides with its flag", async (t) => {
  const reading = (heldCount: number): RemovedWorktrees =>
    ({ automaticCleanupMode: "on", holdDays: 3, heldCount, evidenceCount: 0, dueCount: 0, awaitingApprovalCount: 0, nextPurgeAt: null });
  let enabled = true;
  let reads = 0;
  let changed = 0;
  let next: () => Promise<RemovedWorktrees | null> = async () => reading(reads);
  const status = new RemovedWorktreesStatus({ enabled: () => enabled, read: () => { reads++; return next(); }, changed: () => { changed++; } });
  assert.equal(status.current(), null);
  await Promise.all([status.refresh(), status.refresh(), status.refresh()]);
  assert.equal(reads, 2, "refreshes during a read make one more follow it");
  assert.equal(changed, 2);
  assert.equal(status.current()?.heldCount, 2);

  t.mock.method(console, "warn", () => {});
  next = async () => { throw new Error("EACCES"); };
  await status.refresh();
  assert.equal(status.current()?.heldCount, 2);

  enabled = false;
  assert.equal(status.current(), null, "hidden at once, before any read");
  await status.refresh();
  enabled = true;
  assert.equal(status.current(), null, "and not brought back stale");
});
