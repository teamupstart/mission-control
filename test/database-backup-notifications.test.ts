import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { writeOldDatabase, writeUnbackupableDatabase } from "./helpers/upgrade-database.ts";
import { tempDir } from "./temp-root.mjs";

ensureNativeStateLockAddon();

const home = realpathSync(tempDir("mission-db-backup-notifs-"));
process.env.MISSION_HOME = join(home, "state");

const { SYSTEM_NOTIFICATIONS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const {
  SystemNotificationService,
  clearBootSystemNotificationQueue,
} = await import("../src/server/system-notifications/index.ts");
const { DatabaseBackupService } = await import("../src/server/database-backups/service.ts");
const {
  DATABASE_BACKUP_NOTIFICATION_LABEL,
  DATABASE_BACKUP_NOTIFICATION_SOURCE,
  DATABASE_BACKUP_PRE_MIGRATION_KEY,
  DATABASE_BACKUP_SCHEDULED_KEY,
  DATABASE_BACKUP_SETTINGS_LINK,
  buildDatabaseBackupFixBrief,
  classifyDatabaseBackupFailure,
  reconcileDatabaseBackupNotifications,
  recordPreMigrationBackupFailureNotification,
  wireDatabaseBackupNotifications,
} = await import("../src/server/database-backups/notifications.ts");

const GIB = 1024n ** 3n;
const MIB = 1024n ** 2n;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function setSystemNotificationsFlag(enabled: boolean): void {
  const res = applyFeatureFlagIntent({
    kind: "flag",
    id: SYSTEM_NOTIFICATIONS_FLAG_ID,
    enabled,
  });
  assert.equal(res.ok, true);
}

function resetState(): void {
  const d = openDb();
  d.exec("DELETE FROM system_notifications");
  d.exec("DELETE FROM attention_snoozes");
  d.exec("DELETE FROM attention_dismissals");
  d.exec("DELETE FROM app_config WHERE key = 'backups.status'");
  clearBootSystemNotificationQueue();
}

function createHarness(options: {
  availableBytes?: () => bigint;
  backupRoot?: string;
  now?: () => number;
  enabled?: boolean;
} = {}) {
  resetState();
  setSystemNotificationsFlag(options.enabled ?? true);

  let clock = options.now ? options.now() : Date.UTC(2026, 11, 1, 12, 0, 0);
  const now = options.now ?? (() => clock);
  const backupRoot = options.backupRoot ?? realpathSync(tempDir("db-backup-root-"));
  const bootHandoffPath = join(home, "diagnostics", "boot-notifications.json");

  const db = openDb();
  const backups = new DatabaseBackupService(db, {
    root: backupRoot,
    now: () => new Date(now()),
    ...(options.availableBytes ? { availableBytes: options.availableBytes } : {}),
  });

  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const queues = new QueueManager(registry);
  const tasks = new TaskManager(registry);
  const systemNotifications = new SystemNotificationService({
    registry,
    tasks,
    remediationWorkspacesDir: join(home, "remediation"),
    stateDir: process.env.MISSION_HOME!,
    bootHandoffPath,
    now,
  });
  const unsubBackups = wireDatabaseBackupNotifications({
    backups,
    systemNotifications,
    dbPath: join(process.env.MISSION_HOME!, "harness.db"),
  });
  registry.setSystemNotificationsReader(() => systemNotifications.listOpen());

  const app = buildApp({
    registry,
    reviews,
    tasks,
    queues,
    databaseBackups: backups,
    systemNotifications,
  });

  return {
    backups,
    backupRoot,
    bootHandoffPath,
    registry,
    tasks,
    systemNotifications,
    app,
    advanceClock(ms: number) {
      clock += ms;
    },
    cleanup() {
      unsubBackups();
      systemNotifications.stop();
      registry.setSystemNotificationsReader(null);
      rmSync(backupRoot, { recursive: true, force: true });
    },
  };
}

function postJson(app: ReturnType<typeof buildApp>, path: string, body: unknown = {}) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:7317",
      host: "127.0.0.1:7317",
    },
    body: JSON.stringify(body),
  });
}

function runPrepareDatabase(stateDirectory: string, mode: "check" | "prepare") {
  const proc = spawnSync(
    process.execPath,
    ["--import", "tsx", new URL("../src/server/prepare-database.ts", import.meta.url).pathname, `--${mode}`],
    {
      encoding: "utf8",
      env: { ...process.env, MISSION_HOME: stateDirectory },
    },
  );
  let answer: { result?: string; message?: string } | null = null;
  for (const line of proc.stdout.split("\n").reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.missionDatabasePreparation === 1) {
        answer = parsed;
        break;
      }
    } catch {}
  }
  return { proc, answer };
}

function openDbInChild(stateDirectory: string) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { openDb } from ${JSON.stringify(new URL("../src/server/db.ts", import.meta.url).href)}; openDb().close();`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, MISSION_HOME: stateDirectory },
    },
  );
}

describe("database backup failure classification", () => {
  test("maps distinct error classes to stable fingerprints and collapses volatile temporary names", () => {
    const eacces = classifyDatabaseBackupFailure(
      "scheduled",
      Object.assign(new Error("EACCES: permission denied, open '/tmp/x'"), { code: "EACCES" }),
    );
    assert.equal(eacces.fingerprint, "permission-denied");
    assert.match(eacces.summary, /permission/i);

    const erofs = classifyDatabaseBackupFailure(
      "preMigration",
      Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" }),
    );
    assert.equal(erofs.fingerprint, "read-only-filesystem");
    assert.match(erofs.summary, /read-only/i);

    const busy = classifyDatabaseBackupFailure(
      "preMigration",
      new Error("Another program is still using the database. Quit it, then install the update again."),
    );
    assert.equal(busy.fingerprint, "database-busy");
    assert.match(busy.summary, /Another program is still using the database/);

    const corrupt = classifyDatabaseBackupFailure(
      "scheduled",
      Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
    );
    assert.equal(corrupt.fingerprint, "database-corrupt");
    assert.match(corrupt.summary, /corrupt/i);

    const io = classifyDatabaseBackupFailure(
      "scheduled",
      Object.assign(new Error("disk I/O error"), { errcode: 10 }),
    );
    assert.equal(io.fingerprint, "disk-io-error");

    const tmpA = classifyDatabaseBackupFailure(
      "scheduled",
      new Error("Unexpected failure writing .database-backup-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp (code 42)"),
    );
    const tmpB = classifyDatabaseBackupFailure(
      "scheduled",
      new Error("Unexpected failure writing .database-backup-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.tmp (code 99)"),
    );
    assert.equal(tmpA.fingerprint, tmpB.fingerprint);
  });
});

describe("scheduled database backup notifications", () => {
  test("notifies on disk space failure, collapses fluctuating repeats, respects acknowledge, reopens on new reason, and auto-clears on recovery", async () => {
    let freeBytes = 32n * MIB;
    const h = createHarness({ availableBytes: () => freeBytes });
    const elsewhere = realpathSync(tempDir("db-backup-elsewhere-"));
    try {
      await assert.rejects(() => h.backups.captureScheduled(), /Insufficient backup workspace/);

      const open1 = h.systemNotifications.listOpen();
      assert.equal(open1.length, 1);
      const alert1 = open1[0]!;
      assert.equal(alert1.id, `${DATABASE_BACKUP_NOTIFICATION_SOURCE}:${DATABASE_BACKUP_SCHEDULED_KEY}`);
      assert.equal(alert1.sourceLabel, DATABASE_BACKUP_NOTIFICATION_LABEL);
      assert.equal(alert1.title, "Scheduled database backup failed");
      assert.equal(alert1.fingerprint, "insufficient-space");
      assert.equal(alert1.occurrenceCount, 1);
      assert.equal(alert1.occurrenceRevision, 1);
      assert.equal(alert1.canFix, true);
      assert.equal(alert1.canRetry, true);
      assert.deepEqual(alert1.settingsLink, DATABASE_BACKUP_SETTINGS_LINK);
      assert.match(alert1.summary, /Not enough free disk space/i);
      assert.match(alert1.summary, /32\.0 MiB is available/);
      assert.match(alert1.details ?? "", /Insufficient backup workspace/);

      // Repeat with a slightly different free-space reading collapses in place without duplicates.
      h.advanceClock(60_000);
      freeBytes = 24n * MIB;
      await assert.rejects(() => h.backups.captureScheduled(), /Insufficient backup workspace/);
      const open2 = h.systemNotifications.listOpen();
      assert.equal(open2.length, 1);
      assert.equal(open2[0]!.occurrenceCount, 2);
      assert.equal(open2[0]!.occurrenceRevision, 1);
      assert.match(open2[0]!.summary, /24\.0 MiB is available/);

      // Acknowledge suppresses identical space repeats even when free bytes fluctuate.
      const ackRes = await postJson(
        h.app,
        `/api/system-notifications/${encodeURIComponent(alert1.id)}/acknowledge`,
      );
      assert.equal(ackRes.status, 200);
      assert.equal(h.systemNotifications.listOpen().length, 0);

      h.advanceClock(60_000);
      freeBytes = 16n * MIB;
      await assert.rejects(() => h.backups.captureScheduled(), /Insufficient backup workspace/);
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.equal(h.systemNotifications.getStored(alert1.id)?.occurrenceCount, 3);

      // A different failure reason (symlink in place of backup folder) re-opens the alert.
      h.advanceClock(60_000);
      freeBytes = 10n * GIB;
      rmSync(h.backupRoot, { recursive: true, force: true });
      symlinkSync(elsewhere, h.backupRoot);
      await assert.rejects(() => h.backups.captureScheduled(), /Database backup root must be a real directory/);
      const reopened = h.systemNotifications.listOpen();
      assert.equal(reopened.length, 1);
      assert.equal(reopened[0]!.fingerprint, "invalid-backup-path");
      assert.equal(reopened[0]!.occurrenceRevision, 2);
      assert.match(reopened[0]!.summary, /not a valid writable directory/i);

      // Restoring the folder and running a scheduled backup auto-clears the alert.
      rmSync(h.backupRoot, { force: true });
      mkdirSync(h.backupRoot, { mode: 0o700 });
      await h.backups.captureScheduled();
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.equal(h.systemNotifications.getStored(alert1.id)?.status, "resolved");

      // A fresh failure starts a new incident (count = 1), and a manual backup recovery clears it too.
      freeBytes = 8n * MIB;
      await assert.rejects(() => h.backups.captureScheduled(), /Insufficient backup workspace/);
      assert.equal(h.systemNotifications.listOpen()[0]?.occurrenceCount, 1);
      freeBytes = 10n * GIB;
      await h.backups.captureManual();
      assert.equal(h.systemNotifications.listOpen().length, 0);
    } finally {
      h.cleanup();
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("manual backup failure does not raise a scheduled system alert", async () => {
    const h = createHarness({ availableBytes: () => 0n });
    try {
      await assert.rejects(() => h.backups.captureManual(), /Insufficient backup workspace/);
      assert.equal(h.systemNotifications.listOpen().length, 0);
    } finally {
      h.cleanup();
    }
  });

  test("Retry re-attempts scheduled capture and Fix with agent spawns one repo-less chat with backup brief", async () => {
    let freeBytes = 10n * MIB;
    const h = createHarness({ availableBytes: () => freeBytes });
    try {
      await assert.rejects(() => h.backups.captureScheduled(), /Insufficient backup workspace/);
      const id = `${DATABASE_BACKUP_NOTIFICATION_SOURCE}:${DATABASE_BACKUP_SCHEDULED_KEY}`;

      // Retry while still short of space returns ok:false and collapses occurrenceCount to 2.
      const retryFailRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/retry`);
      assert.equal(retryFailRes.status, 200);
      const retryFailBody = (await retryFailRes.json()) as { ok: boolean; message?: string };
      assert.equal(retryFailBody.ok, false);
      assert.match(retryFailBody.message ?? "", /Not enough free disk space/i);
      assert.equal(h.systemNotifications.listOpen().length, 1);
      assert.equal(h.systemNotifications.listOpen()[0]!.occurrenceCount, 2);

      // Fix with agent launches one deduplicated repo-less chat with the database backup brief.
      const fixRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/fix`);
      assert.equal(fixRes.status, 200);
      const fixBody = (await fixRes.json()) as {
        ok: true;
        existing: boolean;
        task: { id: string; kind: string; workspaceKind: string; intent: string; title: string };
      };
      assert.equal(fixBody.existing, false);
      assert.equal(fixBody.task.kind, "chat");
      assert.equal(fixBody.task.workspaceKind, "remediation-workspace");
      assert.match(fixBody.task.title, /Scheduled database backup failed/);
      assert.match(fixBody.task.intent, /Backup directory:/);
      assert.match(fixBody.task.intent, /Workspace needed:/);
      assert.match(fixBody.task.intent, /Never delete `harness\.db`/);

      const fixAgainRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/fix`);
      assert.equal(fixAgainRes.status, 200);
      const fixAgainBody = (await fixAgainRes.json()) as { existing: boolean; task: { id: string } };
      assert.equal(fixAgainBody.existing, true);
      assert.equal(fixAgainBody.task.id, fixBody.task.id);

      // Free space and click Retry -> real scheduled copy written and alert auto-cleared.
      freeBytes = 10n * GIB;
      const retryOkRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/retry`);
      assert.equal(retryOkRes.status, 200);
      const retryOkBody = (await retryOkRes.json()) as { ok: boolean; message?: string };
      assert.equal(retryOkBody.ok, true);
      assert.match(retryOkBody.message ?? "", /succeeded/i);
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.ok(
        readdirSync(h.backupRoot).some((name) => name.startsWith("scheduled-")),
        "expected a real scheduled backup file on disk",
      );
    } finally {
      h.cleanup();
    }
  });

  test("startup reconciliation seeds pre-existing scheduled failures once without inflating counts on restart", () => {
    const h = createHarness();
    try {
      const now = Date.UTC(2026, 11, 2, 10, 0, 0);
      openDb()
        .prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('backups.status', ?)")
        .run(
          JSON.stringify({
            scheduled: {
              lastAttemptAt: now,
              lastSuccessAt: null,
              consecutiveFailures: 2,
              failingSince: now - 300_000,
              lastFailure: {
                at: now,
                kind: "scheduled",
                message:
                  "Insufficient backup workspace for snapshot: need 104857600 bytes, 67108864 available. Backup folder holds 52428800 bytes.",
              },
            },
          }),
        );

      reconcileDatabaseBackupNotifications({
        backups: h.backups,
        systemNotifications: h.systemNotifications,
        ranMigrationOnOpen: false,
      });
      const open1 = h.systemNotifications.listOpen();
      assert.equal(open1.length, 1);
      assert.equal(open1[0]!.fingerprint, "insufficient-space");
      assert.equal(open1[0]!.occurrenceCount, 1);
      assert.match(open1[0]!.summary, /100\.0 MiB free/);

      // Second restart reconciliation does not inflate occurrenceCount.
      reconcileDatabaseBackupNotifications({
        backups: h.backups,
        systemNotifications: h.systemNotifications,
        ranMigrationOnOpen: false,
      });
      assert.equal(h.systemNotifications.listOpen()[0]!.occurrenceCount, 1);

      // Acknowledging stays quiet across another startup reconciliation.
      h.systemNotifications.acknowledge(open1[0]!.id);
      reconcileDatabaseBackupNotifications({
        backups: h.backups,
        systemNotifications: h.systemNotifications,
        ranMigrationOnOpen: false,
      });
      assert.equal(h.systemNotifications.listOpen().length, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("pre-migration database backup notifications during upgrade", () => {
  test("prepare-database --prepare writes boot handoff on shortage, collapses repeats, reopens on new reason, and clears after migration", async () => {
    const upgradeState = realpathSync(tempDir("upgrade-prepare-notif-"));
    const h = createHarness();
    try {
      const dbPath = writeUnbackupableDatabase(upgradeState);
      const bootFile = join(upgradeState, "diagnostics", "boot-notifications.json");

      // `--check` is strictly read-only and must write nothing.
      const beforeCheck = readdirSync(upgradeState).sort();
      const checkRun = runPrepareDatabase(upgradeState, "check");
      assert.equal(checkRun.answer?.result, "refused");
      assert.deepEqual(readdirSync(upgradeState).sort(), beforeCheck);
      assert.equal(existsSync(bootFile), false);

      // `--prepare` fails with real disk-space shortage and writes boot handoff.
      const prep1 = runPrepareDatabase(upgradeState, "prepare");
      assert.equal(prep1.answer?.result, "refused");
      assert.equal(existsSync(bootFile), true);

      // Next daemon startup ingests the boot handoff into the Inbox.
      const ingested1 = h.systemNotifications.ingestBootHandoff(bootFile);
      assert.equal(ingested1, 1);
      assert.equal(existsSync(bootFile), false);

      const open1 = h.systemNotifications.listOpen();
      assert.equal(open1.length, 1);
      const alert = open1[0]!;
      assert.equal(alert.id, `${DATABASE_BACKUP_NOTIFICATION_SOURCE}:${DATABASE_BACKUP_PRE_MIGRATION_KEY}`);
      assert.equal(alert.title, "Pre-migration database backup failed");
      assert.equal(alert.fingerprint, "insufficient-space");
      assert.equal(alert.occurrenceCount, 1);
      assert.equal(alert.canFix, true);
      assert.equal(alert.canRetry, true);
      assert.deepEqual(alert.settingsLink, DATABASE_BACKUP_SETTINGS_LINK);
      assert.match(alert.summary, /There is not enough free disk space/i);
      assert.match(alert.details ?? "", /Stage: prepare-upgrade/);

      // Second failed `--prepare` collapses into the same alert without duplicates.
      const prep2 = runPrepareDatabase(upgradeState, "prepare");
      assert.equal(prep2.answer?.result, "refused");
      assert.equal(h.systemNotifications.ingestBootHandoff(bootFile), 1);
      assert.equal(h.systemNotifications.listOpen().length, 1);
      assert.equal(h.systemNotifications.listOpen()[0]!.occurrenceCount, 2);

      // Acknowledge suppresses another identical shortage failure.
      assert.equal(h.systemNotifications.acknowledge(alert.id).ok, true);
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.equal(runPrepareDatabase(upgradeState, "prepare").answer?.result, "refused");
      assert.equal(h.systemNotifications.ingestBootHandoff(bootFile), 1);
      assert.equal(h.systemNotifications.listOpen().length, 0);

      // A different pre-migration error (another program holding WAL) re-opens the alert.
      rmSync(dbPath);
      const normalDbPath = writeOldDatabase(upgradeState);
      const holder = new DatabaseSync(normalDbPath);
      try {
        holder.exec("PRAGMA journal_mode=WAL; INSERT INTO kept VALUES ('held'); BEGIN; SELECT * FROM kept;");
        holder.prepare("SELECT COUNT(*) FROM kept").get();
        const prepBusy = runPrepareDatabase(upgradeState, "prepare");
        assert.equal(prepBusy.answer?.result, "refused");
        assert.match(prepBusy.answer?.message ?? "", /Another program is still using the database/);
      } finally {
        holder.close();
      }
      assert.equal(h.systemNotifications.ingestBootHandoff(bootFile), 1);
      const reopened = h.systemNotifications.listOpen();
      assert.equal(reopened.length, 1);
      assert.equal(reopened[0]!.fingerprint, "database-busy");
      assert.equal(reopened[0]!.occurrenceRevision, 2);

      // Fix with agent brief includes upgrade / pre-migration guidance.
      const fixRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(alert.id)}/fix`);
      assert.equal(fixRes.status, 200);
      const fixBody = (await fixRes.json()) as { task: { intent: string } };
      assert.match(fixBody.task.intent, /pre-migration \(upgrade\)/);
      assert.match(fixBody.task.intent, /re-run the Mission Control update/i);

      // Completing a forward migration on open auto-clears the pre-migration alert.
      reconcileDatabaseBackupNotifications({
        backups: h.backups,
        systemNotifications: h.systemNotifications,
        ranMigrationOnOpen: true,
      });
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.equal(h.systemNotifications.getStored(alert.id)?.status, "resolved");
    } finally {
      h.cleanup();
      rmSync(upgradeState, { recursive: true, force: true });
    }
  });

  test("pre-migration retry checks folder writability and space without creating an extra backup copy", async () => {
    let freeBytes = 10n * MIB;
    const h = createHarness({ availableBytes: () => freeBytes });
    const elsewhere = realpathSync(tempDir("db-premig-elsewhere-"));
    try {
      const id = `${DATABASE_BACKUP_NOTIFICATION_SOURCE}:${DATABASE_BACKUP_PRE_MIGRATION_KEY}`;
      h.systemNotifications.raise({
        source: DATABASE_BACKUP_NOTIFICATION_SOURCE,
        key: DATABASE_BACKUP_PRE_MIGRATION_KEY,
        fingerprint: "insufficient-space",
        title: "Pre-migration database backup failed",
        summary: "There is not enough free disk space.",
        canFix: true,
      });

      // Retry while space is still short fails and keeps the alert open.
      const failSpace = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/retry`);
      assert.equal(failSpace.status, 200);
      assert.equal(((await failSpace.json()) as { ok: boolean }).ok, false);
      assert.equal(h.systemNotifications.listOpen().length, 1);

      // Retry when space is ok but backup folder is a symlink fails with invalid-backup-path.
      freeBytes = 10n * GIB;
      rmSync(h.backupRoot, { recursive: true, force: true });
      symlinkSync(elsewhere, h.backupRoot);
      const failDir = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/retry`);
      assert.equal(failDir.status, 200);
      assert.equal(((await failDir.json()) as { ok: boolean }).ok, false);
      assert.equal(h.systemNotifications.listOpen()[0]!.fingerprint, "invalid-backup-path");

      // Restoring the folder makes retry succeed, resolves the alert, and writes zero files.
      rmSync(h.backupRoot, { force: true });
      mkdirSync(h.backupRoot, { mode: 0o700 });
      const okRes = await postJson(h.app, `/api/system-notifications/${encodeURIComponent(id)}/retry`);
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ok: boolean; message?: string };
      assert.equal(okBody.ok, true);
      assert.match(okBody.message ?? "", /Re-run the update/i);
      assert.equal(h.systemNotifications.listOpen().length, 0);
      assert.deepEqual(readdirSync(h.backupRoot), []);
    } finally {
      h.cleanup();
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("openDb pre-migration backup failure records a boot handoff for a rolled-back daemon", () => {
    const startupState = realpathSync(tempDir("startup-premig-notif-"));
    const h = createHarness();
    try {
      writeUnbackupableDatabase(startupState);
      const bootFile = join(startupState, "diagnostics", "boot-notifications.json");

      const child = openDbInChild(startupState);
      assert.notEqual(child.status, 0);
      assert.equal(existsSync(bootFile), true);

      // A rolled-back daemon that can open the database ingests the failure into the Inbox.
      assert.equal(h.systemNotifications.ingestBootHandoff(bootFile), 1);
      const open = h.systemNotifications.listOpen();
      assert.equal(open.length, 1);
      assert.equal(open[0]!.key, DATABASE_BACKUP_PRE_MIGRATION_KEY);
      assert.equal(open[0]!.fingerprint, "insufficient-space");
      assert.match(open[0]!.details ?? "", /Stage: startup-migration/);
    } finally {
      h.cleanup();
      rmSync(startupState, { recursive: true, force: true });
    }
  });

  test("a corrupt backup root file does not prevent boot handoff persistence when disk allows", () => {
    const startupState = realpathSync(tempDir("startup-premig-file-"));
    const h = createHarness();
    try {
      writeOldDatabase(startupState);
      mkdirSync(join(startupState, "backups"), { recursive: true });
      writeFileSync(join(startupState, "backups", "database"), "not a directory");
      const bootFile = join(startupState, "diagnostics", "boot-notifications.json");

      const prep = runPrepareDatabase(startupState, "prepare");
      assert.equal(prep.answer?.result, "refused");
      assert.equal(existsSync(bootFile), true);
      assert.equal(h.systemNotifications.ingestBootHandoff(bootFile), 1);
      const open = h.systemNotifications.listOpen();
      assert.equal(open.length, 1);
      assert.equal(open[0]!.fingerprint, "invalid-backup-path");
    } finally {
      h.cleanup();
      rmSync(startupState, { recursive: true, force: true });
    }
  });

  test("a state-lock conflict in prepare-database --prepare refuses without recording a backup failure alert", async () => {
    const lockedState = realpathSync(tempDir("upgrade-prepare-locked-"));
    const bootFile = join(lockedState, "diagnostics", "boot-notifications.json");
    writeOldDatabase(lockedState);
    const holder = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { holdStateLock } from ${JSON.stringify(new URL("../src/server/state-ownership.ts", import.meta.url).href)};
         const release = holdStateLock();
         process.stdout.write("LOCKED\\n");
         setTimeout(() => { release(); process.exit(0); }, 30000);`,
      ],
      { env: { ...process.env, MISSION_HOME: lockedState }, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        holder.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("LOCKED")) resolve();
        });
        holder.once("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
      });

      const prep = runPrepareDatabase(lockedState, "prepare");
      assert.equal(prep.answer?.result, "refused");
      assert.equal(existsSync(bootFile), false);
    } finally {
      holder.kill("SIGKILL");
      await new Promise((resolve) => holder.once("close", resolve));
      rmSync(lockedState, { recursive: true, force: true });
    }
  });

  test("buildDatabaseBackupFixBrief shell-escapes paths with variable expansion and quotes, and handoff write failures log without throwing", () => {
    const hostileRoot = "/tmp/$archive/$(id)/o'hare";
    const brief = buildDatabaseBackupFixBrief({
      id: "database-backup:scheduled",
      source: DATABASE_BACKUP_NOTIFICATION_SOURCE,
      key: DATABASE_BACKUP_SCHEDULED_KEY,
      sourceLabel: DATABASE_BACKUP_NOTIFICATION_LABEL,
      status: "open",
      fingerprint: "permission-denied",
      acknowledgedFingerprint: null,
      occurrenceRevision: 1,
      occurrenceCount: 1,
      title: "Scheduled database backup failed",
      summary: "Permission denied",
      details: null,
      context: {
        kind: "scheduled",
        reasonCode: "permission-denied",
        backupDir: `${hostileRoot}/backups/database`,
        dbPath: `${hostileRoot}/harness.db`,
      },
      settingsLink: DATABASE_BACKUP_SETTINGS_LINK,
      canFix: true,
      remediationTaskId: null,
      firstSeenAt: 1,
      lastSeenAt: 1,
      acknowledgedAt: null,
      resolvedAt: null,
    });
    assert.match(brief, /df -h '\/tmp\/\$archive\/\$\(id\)\/o'\\''hare\/backups'/);
    assert.match(brief, /ls -lh '\/tmp\/\$archive\/\$\(id\)\/o'\\''hare\/harness\.db'/);
    assert.doesNotMatch(brief, /df -h "\//);

    const blockedDir = realpathSync(tempDir("handoff-write-fail-"));
    const fileAsParent = join(blockedDir, "not-a-dir");
    writeFileSync(fileAsParent, "blocker");
    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      recordPreMigrationBackupFailureNotification(new Error("disk full"), {
        bootHandoffPath: join(fileAsParent, "boot-notifications.json"),
      });
    } finally {
      console.warn = origWarn;
      rmSync(blockedDir, { recursive: true, force: true });
    }
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0]?.[0] ?? ""), /boot-handoff notification was not written/);
  });
});
