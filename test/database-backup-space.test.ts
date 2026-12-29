// A scheduled snapshot must be able to make room before it can publish a replacement.
import assert from "node:assert/strict";
import { existsSync, linkSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DatabaseBackupService, validateDatabaseBackupForRestore } from "../src/server/database-backups/service.ts";
import { backupWorkspaceBytes, databaseImageBytes } from "../src/server/database-backups/space.ts";
import { tempDir } from "./temp-root.mjs";

async function fixture(t: TestContext) {
  const home = tempDir("backup-space-");
  const db = new DatabaseSync(join(home, "source.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE app_config(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE payload(v); INSERT INTO payload VALUES (42)");
  const root = join(home, "backups");
  let clock = Date.UTC(2026, 1, 1);
  const options = { root, now: () => new Date(clock++), retention: { scheduled: 4, preMigration: 2 } };
  const service = new DatabaseBackupService(db, options);
  const migration = service.capturePreMigration();
  const manual = await service.captureManual();
  const oldest = await service.captureScheduled();
  const middle = await service.captureScheduled();
  const newest = await service.captureScheduled();
  const required = backupWorkspaceBytes(databaseImageBytes(db));
  const limited = (availableBytes: () => bigint, onlineBackup?: () => Promise<void>) =>
    new DatabaseBackupService(db, { ...options, availableBytes, onlineBackup });
  return { service, root, manual, migration, oldest, middle, newest, required, limited };
}

test("sufficient workspace leaves every retained copy in place", async t => {
  const { service, root, required, limited } = await fixture(t);
  const before = readdirSync(root);
  const published = await limited(() => required).captureScheduled();
  assert.deepEqual(readdirSync(root).sort(), [...before, published.filename].sort());
  assert.equal(service.status().scheduled.consecutiveFailures, 0);
});

test("a scheduled snapshot removes only the oldest copy when that suffices", async t => {
  const { root, manual, migration, oldest, middle, newest, required, limited } = await fixture(t);
  const backup = limited(() => existsSync(oldest.path) ? required - 1n : required);
  const published = await backup.captureScheduled();
  assert.deepEqual(readdirSync(root).sort(), [manual, migration, middle, newest, published].map(c => c.filename).sort());
  for (const copy of [newest, published]) assert.equal(validateDatabaseBackupForRestore(copy.path).integrity, "ok");
});

test("a persistent shortage rechecks after each deletion and reports remaining backup bytes", async t => {
  const { service, root, manual, migration, oldest, middle, newest, required, limited } = await fixture(t);
  const extra = "notes";
  writeFileSync(join(root, extra), Buffer.alloc(8192, 1));
  linkSync(join(root, extra), join(root, "another-name"));
  const link = `scheduled-20200101T000000000Z-${"e".repeat(32)}.sqlite3`;
  symlinkSync(manual.path, join(root, link));
  const readings: string[] = [];
  const backup = limited(() => {
    const left = [oldest, middle, newest].filter(c => existsSync(c.path));
    readings.push(left.map(c => c.filename).join());
    return BigInt(4 - left.length);
  });
  const message = () => {
    const held = service.keptDiskBytes() + (statSync(root).blocks + statSync(join(root, extra)).blocks) * 512;
    return `Insufficient backup workspace for snapshot: need ${required} bytes, 3 available. Backup folder holds ${held} bytes.`;
  };
  await assert.rejects(backup.captureScheduled(), error => {
    assert.equal((error as Error).message, `Scheduled database backup failed: ${message()}`);
    return true;
  });
  assert.deepEqual([...new Set(readings)], [
    [oldest.filename, middle.filename, newest.filename].join(), [middle.filename, newest.filename].join(), newest.filename,
  ]);
  assert.deepEqual(readdirSync(root).sort(), [manual.filename, migration.filename, newest.filename, extra, "another-name", link].sort());
  assert.equal(service.status().scheduled.lastFailure?.message, message());
  assert.equal(backup.scheduledDue(), false, "failure still backs off");
});

test("an interruption after reclamation leaves a verified recovery point before copying starts", async t => {
  const { root, manual, migration, oldest, newest, required, limited } = await fixture(t);
  const backup = limited(() => existsSync(oldest.path) ? 0n : required, async () => {
    assert.equal(existsSync(oldest.path), false);
    assert.equal(validateDatabaseBackupForRestore(newest.path).integrity, "ok");
    throw new Error("interrupted before snapshot");
  });
  await assert.rejects(backup.captureScheduled(), /interrupted before snapshot/);
  assert.equal(readdirSync(root).length, 4);
  for (const copy of [newest, migration, manual]) assert.equal(validateDatabaseBackupForRestore(copy.path).integrity, "ok");
});

test("a damaged newest file cannot displace the newest verified scheduled copy", async t => {
  const { oldest, middle, newest, limited } = await fixture(t);
  writeFileSync(newest.path, "damaged");
  await assert.rejects(limited(() => 0n).captureScheduled(), /Insufficient backup workspace/);
  assert.equal(existsSync(oldest.path), false);
  assert.equal(validateDatabaseBackupForRestore(middle.path).integrity, "ok");
});

test("no deletion when the oldest is the only good copy or when space returns during verification", async t => {
  const { root, oldest, middle, newest, required, limited } = await fixture(t);
  let checks = 0;
  const published = await limited(() => ++checks === 1 ? 0n : required).captureScheduled();
  const before = readdirSync(root);
  assert.equal(before.length, 6, "all previous copies survived");
  for (const copy of [middle, newest, published]) writeFileSync(copy.path, "damaged");
  await assert.rejects(limited(() => 0n).captureScheduled(), /Insufficient backup workspace/);
  assert.deepEqual(readdirSync(root), before);
  assert.equal(validateDatabaseBackupForRestore(oldest.path).integrity, "ok");
});

test("other capture kinds and a failed space probe never trigger emergency deletion", async t => {
  const { root, limited } = await fixture(t);
  const before = readdirSync(root);
  const backup = limited(() => 0n);
  await assert.rejects(backup.captureManual(), /Insufficient backup workspace/);
  assert.throws(() => backup.capturePreMigration(), /Insufficient backup workspace/);
  await assert.rejects(limited(() => { throw new Error("statfs failed"); }).captureScheduled(), /statfs failed/);
  assert.deepEqual(readdirSync(root), before);
});
