import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, describe, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-system-notifications-");
process.env.MISSION_HOME = join(home, "state");

const { SYSTEM_NOTIFICATIONS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const {
  MAX_CONTEXT_BYTES,
  MAX_DETAILS,
  MAX_FINGERPRINT,
  MAX_SUMMARY,
  MAX_TITLE,
  isSystemAlertSnoozeId,
  isSystemNotificationId,
  systemAlertItemId,
  systemNotificationId,
} = await import("../src/shared/system-notifications.ts");
const { SnoozeAttentionItemSchema } = await import("../src/shared/protocol.ts");
const { CURRENT_DATABASE_SCHEMA_VERSION, closeDb, openDb, upgradeDatabaseToCurrentSchema } =
  await import("../src/server/db.ts");
const { applyFeatureFlagIntent, reloadFeatureFlags } = await import(
  "../src/server/feature-flags/index.ts"
);
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { listAttentionSnoozes, snoozeAttentionItem } = await import(
  "../src/server/attention-snoozes.ts"
);
const {
  MAX_BOOT_SYSTEM_NOTIFICATIONS,
  SystemNotificationService,
  SystemNotificationSourceRegistry,
  clearBootSystemNotificationQueue,
  queueBootSystemNotification,
  recordBootSystemNotificationFile,
} = await import("../src/server/system-notifications/index.ts");
import type { ServerEvent } from "../src/shared/types.ts";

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

function resetSystemNotificationsState(): void {
  const d = openDb();
  d.exec("DELETE FROM system_notifications");
  d.exec("DELETE FROM attention_snoozes");
  d.exec("DELETE FROM attention_dismissals");
  clearBootSystemNotificationQueue();
}

function createHarness(options: { enabled?: boolean; now?: () => number } = {}) {
  resetSystemNotificationsState();
  setSystemNotificationsFlag(options.enabled ?? true);

  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const queues = new QueueManager(registry);
  const tasks = new TaskManager(registry);
  const service = new SystemNotificationService({
    registry,
    tasks,
    remediationWorkspacesDir: join(home, "remediation"),
    stateDir: process.env.MISSION_HOME!,
    bootHandoffPath: join(home, "diagnostics", "boot-notifications.json"),
    now: options.now,
  });
  registry.setSystemNotificationsReader(() => service.listOpen());

  const events: ServerEvent[] = [];
  const unsub = registry.subscribe((e) => events.push(e));
  const app = buildApp({ registry, reviews, tasks, queues, systemNotifications: service });

  return {
    registry,
    tasks,
    service,
    app,
    events,
    cleanup() {
      unsub();
      service.stop();
      registry.setSystemNotificationsReader(null);
    },
  };
}

afterEach(() => {
  clearBootSystemNotificationQueue();
});

describe("shared system-notification contracts", () => {
  test("validates deterministic ids and snooze keys", () => {
    assert.equal(systemNotificationId("database-backup", "scheduled"), "database-backup:scheduled");
    assert.equal(isSystemNotificationId("database-backup:scheduled"), true);
    assert.equal(isSystemNotificationId("bad/source:key"), false);
    assert.equal(isSystemNotificationId("missing-colon"), false);
    assert.equal(isSystemNotificationId("a:b:c"), false);

    const itemId = systemAlertItemId("database-backup:scheduled");
    assert.equal(itemId, "system-alert:database-backup:scheduled");
    assert.equal(isSystemAlertSnoozeId(itemId), true);
    assert.equal(isSystemAlertSnoozeId("system-alert:bad/path"), false);
    assert.equal(isSystemAlertSnoozeId("stuck:session-1"), false);

    assert.equal(
      SnoozeAttentionItemSchema.safeParse({
        itemId,
        rule: "system-alert",
        delay: "1h",
      }).success,
      true,
    );
    assert.equal(
      SnoozeAttentionItemSchema.safeParse({
        itemId: "stuck:session-1",
        rule: "system-alert",
        delay: "1h",
      }).success,
      false,
    );
  });

  test("source registry rejects invalid and duplicate source ids", () => {
    const reg = new SystemNotificationSourceRegistry();
    reg.registerSource({ id: "storage-check", label: "Storage check" });
    assert.equal(reg.getSource("storage-check")?.label, "Storage check");
    assert.equal(reg.listSources().length, 1);

    assert.throws(() => reg.registerSource({ id: "storage-check", label: "Duplicate" }), /already registered/);
    assert.throws(() => reg.registerSource({ id: "Bad/Id", label: "Bad" }), /Invalid/);
    assert.throws(() => reg.registerSource({ id: "empty-label", label: "   " }), /Invalid/);
  });
});

describe("SystemNotificationService lifecycle and persistence", () => {
  test("raise collapses repeats, preserves firstSeenAt, and enforces text/context bounds", () => {
    let clock = 1_000;
    const h = createHarness({ enabled: true, now: () => clock });
    try {
      h.service.registerSource({ id: "disk-guard", label: "Disk guard" });

      const exactContext = { p: "X".repeat(MAX_CONTEXT_BYTES - 8) };
      assert.equal(Buffer.byteLength(JSON.stringify(exactContext), "utf8"), MAX_CONTEXT_BYTES);
      const oversizedContext = { p: "X".repeat(MAX_CONTEXT_BYTES - 7) };
      assert.equal(Buffer.byteLength(JSON.stringify(oversizedContext), "utf8"), MAX_CONTEXT_BYTES + 1);

      const first = h.service.raise({
        source: "disk-guard",
        key: "volume-main",
        fingerprint: "ENOSPC",
        title: "A".repeat(MAX_TITLE + 40),
        summary: "B".repeat(MAX_SUMMARY + 40),
        details: "C".repeat(MAX_DETAILS + 40),
        context: oversizedContext,
        settingsLink: {
          category: "storage",
          anchor: "storage/backups",
          label: "Open storage settings",
        },
      });

      assert.equal(first.id, "disk-guard:volume-main");
      assert.equal(first.sourceLabel, "Disk guard");
      assert.equal(first.occurrenceRevision, 1);
      assert.equal(first.occurrenceCount, 1);
      assert.equal(first.firstSeenAt, 1_000);
      assert.equal(first.lastSeenAt, 1_000);
      assert.ok(first.title.length <= MAX_TITLE);
      assert.ok(first.summary.length <= MAX_SUMMARY);
      assert.ok((first.details?.length ?? 0) <= MAX_DETAILS);
      assert.equal(h.service.getStored(first.id)?.context, null);

      clock = 5_000;
      const second = h.service.raise({
        source: "disk-guard",
        key: "volume-main",
        fingerprint: "ENOSPC",
        title: "Disk space low",
        summary: "Still out of space",
        context: exactContext,
      });

      assert.equal(second.occurrenceRevision, 1);
      assert.equal(second.occurrenceCount, 2);
      assert.equal(second.firstSeenAt, 1_000);
      assert.equal(second.lastSeenAt, 5_000);
      assert.deepEqual(h.service.getStored(first.id)?.context, exactContext);
      assert.equal(h.events.filter((e) => e.type === "system_notification_upsert").length, 2);
    } finally {
      h.cleanup();
    }
  });

  test("two long fingerprints that share a prefix stay different problems", () => {
    const h = createHarness({ enabled: true });
    try {
      const raise = (fingerprint: string) =>
        h.service.raise({ source: "disk-guard", key: "main", fingerprint, title: "Failed", summary: "It failed." });
      const long = "X".repeat(MAX_FINGERPRINT);
      const first = raise(`${long}A`);
      assert.equal(first.fingerprint.length, MAX_FINGERPRINT);
      assert.equal(raise(long).fingerprint, long, "one that fits is stored as it came");
      raise(`${long}A`);
      assert.equal(h.service.acknowledge(first.id).ok, true);
      raise(`${long}A`);
      assert.equal(h.service.getStored(first.id)?.status, "acknowledged");
      raise(`${long}B`);
      assert.equal(h.service.getStored(first.id)?.status, "open");
    } finally {
      h.cleanup();
    }
  });

  test("a boot handoff file that cannot be read is kept for the next startup", () => {
    const handoffFile = join(home, "diagnostics", "unreadable-boot.json");
    const h = createHarness({ enabled: true });
    try {
      const claimed = `${handoffFile}.consuming-99999-feedface`;
      // A directory stands in for the file: reading it fails with EISDIR for every user, root too.
      mkdirSync(claimed, { recursive: true });
      assert.equal(h.service.ingestBootHandoff(handoffFile), 0);
      assert.equal(existsSync(claimed), true);
      rmSync(claimed, { recursive: true });

      recordBootSystemNotificationFile(
        { source: "boot-file", key: "denied", fingerprint: "EACCES", title: "Denied", summary: "Unreadable once." },
        claimed,
      );
      if (process.getuid?.() !== 0) {
        chmodSync(claimed, 0o000);
        assert.equal(h.service.ingestBootHandoff(handoffFile), 0);
        chmodSync(claimed, 0o600);
      }
      assert.equal(h.service.ingestBootHandoff(handoffFile), 1);
      assert.equal(existsSync(claimed), false);
    } finally {
      h.cleanup();
    }
  });

  test("an oversized action body is refused before it is parsed", async () => {
    const h = createHarness({ enabled: true });
    try {
      for (const action of ["acknowledge", "fix", "retry"]) {
        const res = await h.app.request(`/api/system-notifications/disk-guard:main/${action}`, {
          method: "POST",
          headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
          body: `{"pad":"${"x".repeat(2048)}`,
        });
        assert.equal(res.status, 413, action);
      }
    } finally {
      h.cleanup();
    }
  });

  test("acknowledge suppresses identical repeats, reopens on changed fingerprint, and resolve resets streak", () => {
    let clock = 10_000;
    const h = createHarness({ enabled: true, now: () => clock });
    try {
      const raised = h.service.raise({
        source: "sync-engine",
        key: "primary",
        sourceLabel: "Sync engine",
        fingerprint: "EACCES",
        title: "Permission denied",
        summary: "Cannot write sync state.",
      });

      // Add a snooze to confirm acknowledge clears it.
      snoozeAttentionItem({
        itemId: systemAlertItemId(raised.id),
        rule: "system-alert",
        until: clock + 60_000,
        snoozedAt: clock,
      });
      assert.equal(listAttentionSnoozes().length, 1);

      const ack = h.service.acknowledge(raised.id);
      assert.deepEqual(ack, { ok: true });
      assert.equal(h.service.listOpen().length, 0);
      assert.equal(listAttentionSnoozes().length, 0);
      assert.equal(h.events.filter((e) => e.type === "system_notification_remove").length, 1);

      const eventsBeforeRepeat = h.events.length;
      clock = 20_000;
      h.service.raise({
        source: "sync-engine",
        key: "primary",
        sourceLabel: "Sync engine",
        fingerprint: "EACCES",
        title: "Permission denied",
        summary: "Still denied.",
      });
      assert.equal(h.service.listOpen().length, 0);
      assert.equal(h.events.length, eventsBeforeRepeat);
      const storedAcked = h.service.getStored(raised.id);
      assert.equal(storedAcked?.status, "acknowledged");
      assert.equal(storedAcked?.occurrenceCount, 2);
      assert.equal(storedAcked?.lastSeenAt, 20_000);

      // Changed fingerprint bumps revision and re-opens alert.
      clock = 30_000;
      const reopened = h.service.raise({
        source: "sync-engine",
        key: "primary",
        sourceLabel: "Sync engine",
        fingerprint: "ENOSPC",
        title: "Out of disk space",
        summary: "Volume is full.",
      });
      assert.equal(reopened.occurrenceRevision, 2);
      assert.equal(reopened.occurrenceCount, 3);
      assert.equal(reopened.firstSeenAt, 10_000);
      assert.equal(h.service.listOpen().length, 1);

      // Snooze the reopened alert, then resolve: snooze and alert both clear.
      snoozeAttentionItem({
        itemId: systemAlertItemId(raised.id),
        rule: "system-alert",
        until: clock + 60_000,
        snoozedAt: clock,
      });
      clock = 40_000;
      assert.equal(h.service.resolve("sync-engine", "primary"), true);
      assert.equal(h.service.resolve("sync-engine", "primary"), false);
      assert.equal(h.service.listOpen().length, 0);
      assert.equal(listAttentionSnoozes().length, 0);

      // Next failure after recovery starts a fresh incident streak (count = 1).
      clock = 50_000;
      const fresh = h.service.raise({
        source: "sync-engine",
        key: "primary",
        sourceLabel: "Sync engine",
        fingerprint: "ENOSPC",
        title: "Out of disk space again",
        summary: "Disk filled up again.",
      });
      assert.equal(fresh.occurrenceRevision, 3);
      assert.equal(fresh.occurrenceCount, 1);
      assert.equal(fresh.firstSeenAt, 50_000);
      assert.equal(fresh.lastSeenAt, 50_000);

      // Open-to-open fingerprint change bumps revision, clears active snooze, and keeps firstSeenAt.
      snoozeAttentionItem({
        itemId: systemAlertItemId(raised.id),
        rule: "system-alert",
        until: clock + 60_000,
        snoozedAt: clock,
      });
      assert.equal(listAttentionSnoozes().length, 1);
      const upsertsBeforeOpenChange = h.events.filter(
        (e) => e.type === "system_notification_upsert",
      ).length;
      clock = 60_000;
      const changedWhileOpen = h.service.raise({
        source: "sync-engine",
        key: "primary",
        sourceLabel: "Sync engine",
        fingerprint: "EIO",
        title: "Disk I/O error",
        summary: "Underlying disk read failed.",
      });
      assert.equal(changedWhileOpen.occurrenceRevision, 4);
      assert.equal(changedWhileOpen.occurrenceCount, 2);
      assert.equal(changedWhileOpen.firstSeenAt, 50_000);
      assert.equal(changedWhileOpen.lastSeenAt, 60_000);
      assert.equal(listAttentionSnoozes().length, 0);
      assert.equal(
        h.events.filter((e) => e.type === "system_notification_upsert").length,
        upsertsBeforeOpenChange + 1,
      );

      // Resolving an acknowledged alert updates DB to resolved without emitting a duplicate remove event.
      assert.deepEqual(h.service.acknowledge(raised.id), { ok: true });
      const removesAfterAck = h.events.filter((e) => e.type === "system_notification_remove").length;
      clock = 70_000;
      assert.equal(h.service.resolve("sync-engine", "primary"), true);
      assert.equal(
        h.events.filter((e) => e.type === "system_notification_remove").length,
        removesAfterAck,
      );
      const resolvedFromAck = h.service.getStored(raised.id);
      assert.equal(resolvedFromAck?.status, "resolved");
      assert.equal(resolvedFromAck?.acknowledgedFingerprint, null);
    } finally {
      h.cleanup();
    }
  });

  test("upgrade from schema v192 adds system_notifications and preserves persistence across reopen", () => {
    const dbPath = join(home, "upgrade-v192.db");
    const raw = new DatabaseSync(dbPath);
    try {
      upgradeDatabaseToCurrentSchema(raw);
      raw.exec("DROP TABLE system_notifications; PRAGMA user_version = 192;");
      assert.equal(
        raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='system_notifications'").get(),
        undefined,
      );
      upgradeDatabaseToCurrentSchema(raw);
      assert.equal(
        (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        CURRENT_DATABASE_SCHEMA_VERSION,
      );
      assert.ok(
        raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='system_notifications'").get(),
      );
      assert.ok(
        raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_system_notifications_status'").get(),
      );
    } finally {
      raw.close();
    }

    // Persistence across closeDb() / reopen on the live test DB.
    const h1 = createHarness({ enabled: true });
    try {
      h1.service.raise({
        source: "persist-check",
        key: "k1",
        sourceLabel: "Persist check",
        fingerprint: "ERR_1",
        title: "Persistent failure",
        summary: "Must survive restart.",
        context: { attempt: 1 },
      });
      h1.service.acknowledge("persist-check:k1");
      h1.service.raise({
        source: "persist-check",
        key: "k2",
        sourceLabel: "Persist check",
        fingerprint: "ERR_2",
        title: "Still open failure",
        summary: "Open across restart.",
      });
    } finally {
      h1.cleanup();
    }

    closeDb();
    reloadFeatureFlags();
    const registry2 = new Registry();
    const tasks2 = new TaskManager(registry2);
    const service2 = new SystemNotificationService({ registry: registry2, tasks: tasks2 });
    try {
      assert.equal(service2.listOpen().map((n) => n.id).join(","), "persist-check:k2");
      // Repeating acknowledged failure after restart stays quiet.
      service2.raise({
        source: "persist-check",
        key: "k1",
        sourceLabel: "Persist check",
        fingerprint: "ERR_1",
        title: "Persistent failure",
        summary: "Repeat after restart.",
      });
      assert.equal(service2.listOpen().map((n) => n.id).join(","), "persist-check:k2");
      assert.equal(service2.getStored("persist-check:k1")?.occurrenceCount, 2);
    } finally {
      service2.stop();
    }
  });

  test("ingestBootHandoff drains in-memory queue and atomic handoff file and survives corruption", async () => {
    const handoffFile = join(home, "diagnostics", "custom-boot.json");
    const h = createHarness({ enabled: true });
    try {
      // Fill past MAX_BOOT_SYSTEM_NOTIFICATIONS to verify bounded queue.
      for (let i = 0; i < MAX_BOOT_SYSTEM_NOTIFICATIONS + 3; i++) {
        queueBootSystemNotification({
          source: "boot-mem",
          key: `item-${i}`,
          fingerprint: `F${i}`,
          title: `Mem alert ${i}`,
          summary: `Queued before DB ${i}`,
        });
      }

      recordBootSystemNotificationFile(
        {
          source: "boot-file",
          key: "pre-migration",
          sourceLabel: "Boot check",
          fingerprint: "ENOSPC",
          title: "Pre-migration backup failed",
          summary: "Not enough space before upgrade.",
          context: { requiredBytes: 4096 },
        },
        handoffFile,
      );
      assert.equal(existsSync(handoffFile), true);

      const count = h.service.ingestBootHandoff(handoffFile);
      assert.equal(count, MAX_BOOT_SYSTEM_NOTIFICATIONS + 1);
      assert.equal(existsSync(handoffFile), false);
      assert.equal(h.service.getStored("boot-mem:item-0"), null);
      assert.ok(h.service.getStored(`boot-mem:item-${MAX_BOOT_SYSTEM_NOTIFICATIONS + 2}`));
      assert.deepEqual(h.service.getStored("boot-file:pre-migration")?.context, {
        requiredBytes: 4096,
      });

      // Corrupt JSON file is safely ignored and cleaned up without throwing.
      mkdirSync(join(home, "diagnostics"), { recursive: true });
      writeFileSync(handoffFile, "{not-valid-json", "utf8");
      assert.equal(h.service.ingestBootHandoff(handoffFile), 0);
      assert.equal(existsSync(handoffFile), false);

      // Non-ENOENT read error propagates from recordBootSystemNotificationFile instead of
      // treating the existing path as an empty handoff and overwriting it.
      const dirAsFile = join(home, "diagnostics", "handoff-dir-collision");
      mkdirSync(dirAsFile, { recursive: true });
      assert.throws(
        () =>
          recordBootSystemNotificationFile(
            {
              source: "boot-io",
              key: "eisdir",
              fingerprint: "IO",
              title: "IO failure",
              summary: "Must not swallow non-ENOENT read errors.",
            },
            dirAsFile,
          ),
        (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === "EISDIR",
      );

      // Recording over a malformed JSON file still replaces it cleanly.
      writeFileSync(handoffFile, "{corrupt-json", "utf8");
      recordBootSystemNotificationFile(
        {
          source: "boot-corrupt-replace",
          key: "k1",
          fingerprint: "OK",
          title: "Replaced corrupt handoff",
          summary: "Malformed JSON is ignored when appending.",
        },
        handoffFile,
      );
      assert.equal(h.service.ingestBootHandoff(handoffFile), 1);
      assert.ok(h.service.getStored("boot-corrupt-replace:k1"));

      // Leftover `.consuming-*` file from an interrupted startup is recovered on the next boot.
      const interruptedPath = `${handoffFile}.consuming-99999-deadbeef`;
      writeFileSync(
        interruptedPath,
        JSON.stringify([
          {
            source: "boot-recover",
            key: "interrupted",
            fingerprint: "CRASH",
            title: "Interrupted boot alert",
            summary: "Survived mid-ingest crash.",
          },
        ]),
        "utf8",
      );
      assert.equal(h.service.ingestBootHandoff(handoffFile), 1);
      assert.equal(existsSync(interruptedPath), false);
      assert.ok(h.service.getStored("boot-recover:interrupted"));

      // Transient persistence failure retains valid entries on disk so a later startup persists them.
      recordBootSystemNotificationFile(
        {
          source: "boot-retry",
          key: "transient",
          fingerprint: "SQLITE_BUSY",
          title: "Transient failure alert",
          summary: "Must not be lost if SQLite fails once.",
        },
        handoffFile,
      );
      const originalRaise = h.service.raise.bind(h.service);
      let failOnce = true;
      h.service.raise = ((input) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("SQLITE_BUSY: database is locked");
        }
        return originalRaise(input);
      }) as typeof h.service.raise;
      assert.equal(h.service.ingestBootHandoff(handoffFile), 0);
      assert.equal(existsSync(handoffFile), true);
      assert.equal(h.service.getStored("boot-retry:transient"), null);

      assert.equal(h.service.ingestBootHandoff(handoffFile), 1);
      assert.equal(existsSync(handoffFile), false);
      assert.ok(h.service.getStored("boot-retry:transient"));

      // In-memory retry spills to the handoff file so it survives process exit, and malformed
      // optional fields (like non-string details) are dropped instead of retried forever.
      queueBootSystemNotification({
        source: "boot-mem-retry",
        key: "durable",
        fingerprint: "SQLITE_BUSY",
        title: "In-memory retry alert",
        summary: "Must spill to disk on transient error.",
      });
      recordBootSystemNotificationFile(
        {
          source: "boot-bad-opt",
          key: "bad-details",
          fingerprint: "ERR",
          title: "Bad optional field",
          summary: "Non-string details should be dropped.",
          details: {} as unknown as string,
        },
        handoffFile,
      );
      let failMemOnce = true;
      h.service.raise = ((input) => {
        if (input.source === "boot-mem-retry" && failMemOnce) {
          failMemOnce = false;
          throw new Error("SQLITE_BUSY: temporary lock");
        }
        return originalRaise(input);
      }) as typeof h.service.raise;
      assert.equal(h.service.ingestBootHandoff(handoffFile), 0);
      // Clear in-memory queue to simulate process exit; entry must still persist via handoffFile.
      clearBootSystemNotificationQueue();
      assert.equal(existsSync(handoffFile), true);
      assert.equal(h.service.ingestBootHandoff(handoffFile), 1);
      assert.equal(existsSync(handoffFile), false);
      assert.ok(h.service.getStored("boot-mem-retry:durable"));
      assert.equal(h.service.getStored("boot-bad-opt:bad-details"), null);

      // Generic array contexts survive round-trip through SQLite and reach registered retry handlers.
      let seenArrayContext: unknown = null;
      h.service.registerSource<number[]>({
        id: "array-ctx",
        label: "Array context source",
        retry: async (rec) => {
          seenArrayContext = rec.context;
          return { ok: true, message: "Seen" };
        },
      });
      const arrayAlert = h.service.raise<number[]>({
        source: "array-ctx",
        key: "k1",
        fingerprint: "ARR",
        title: "Array context alert",
        summary: "Stores array context.",
        context: [1, 2, 3],
      });
      assert.deepEqual(h.service.getStored(arrayAlert.id)?.context, [1, 2, 3]);
      const arrayRetry = await h.service.retry(arrayAlert.id);
      assert.equal(arrayRetry.ok, true);
      assert.deepEqual(seenArrayContext, [1, 2, 3]);
    } finally {
      h.cleanup();
    }
  });

  test("pruneOldResolved deletes only resolved rows older than 30 days", () => {
    let clock = 100_000;
    const h = createHarness({ enabled: true, now: () => clock });
    try {
      h.service.raise({ source: "prune", key: "old", fingerprint: "F", title: "Old", summary: "S" });
      h.service.resolve("prune", "old");
      h.service.raise({ source: "prune", key: "open", fingerprint: "F", title: "Open", summary: "S" });

      clock += 31 * 24 * 60 * 60 * 1000;
      h.service.raise({ source: "prune", key: "recent", fingerprint: "F", title: "Recent", summary: "S" });
      h.service.resolve("prune", "recent");

      const pruned = h.service.pruneOldResolved(clock);
      assert.equal(pruned, 1);
      assert.equal(h.service.getStored("prune:old"), null);
      assert.ok(h.service.getStored("prune:recent"));
      assert.ok(h.service.getStored("prune:open"));
    } finally {
      h.cleanup();
    }
  });
});

describe("HTTP routes, single-flight retry, snooze routes, and feature flag gating", () => {
  test("flag-off contract: routes return 404, snapshot omits systemNotifications, raises persist quietly, and toggling flag publishes live alerts", async () => {
    const h = createHarness({ enabled: false });
    try {
      h.service.raise({
        source: "flag-test",
        key: "k1",
        sourceLabel: "Flag test",
        fingerprint: "ERR",
        title: "Raised while off",
        summary: "Should persist quietly.",
      });

      assert.equal(h.events.filter((e) => e.type === "system_notification_upsert").length, 0);
      assert.equal("systemNotifications" in h.registry.snapshot(), false);

      const req = (path: string, method = "POST", body?: string, extraHeaders: Record<string, string> = {}) =>
        h.app.request(path, {
          method,
          headers: {
            host: "127.0.0.1:7317",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...extraHeaders,
          },
          ...(body !== undefined ? { body } : {}),
        });

      const ackOff = await req("/api/system-notifications/flag-test:k1/acknowledge", "POST", "{}");
      assert.equal(ackOff.status, 404);

      const fixOff = await req("/api/system-notifications/flag-test:k1/fix", "POST", "{}");
      assert.equal(fixOff.status, 404);

      const retryOff = await req("/api/system-notifications/flag-test:k1/retry", "POST", "{}");
      assert.equal(retryOff.status, 404);

      const snoozeOff = await req(
        "/api/attention/snoozes",
        "POST",
        JSON.stringify({
          itemId: systemAlertItemId("flag-test:k1"),
          rule: "system-alert",
          delay: "1h",
        }),
      );
      assert.equal(snoozeOff.status, 404);

      // Flip flag ON: persisted open alert publishes live and snapshot includes it.
      setSystemNotificationsFlag(true);
      assert.equal(h.events.filter((e) => e.type === "system_notification_upsert").length, 1);
      assert.equal(h.registry.snapshot().systemNotifications?.length, 1);

      // Snooze POST + DELETE work while flag is on.
      const snoozeOn = await req(
        "/api/attention/snoozes",
        "POST",
        JSON.stringify({
          itemId: systemAlertItemId("flag-test:k1"),
          rule: "system-alert",
          delay: "1h",
        }),
      );
      assert.equal(snoozeOn.status, 200);
      const snoozeDel = await req(
        `/api/attention/snoozes/${encodeURIComponent(systemAlertItemId("flag-test:k1"))}`,
        "DELETE",
      );
      assert.equal(snoozeDel.status, 200);

      // Flip flag OFF again: live remove emitted and snapshot omits systemNotifications.
      setSystemNotificationsFlag(false);
      assert.equal(h.events.filter((e) => e.type === "system_notification_remove").length, 1);
      assert.equal("systemNotifications" in h.registry.snapshot(), false);
    } finally {
      h.cleanup();
    }
  });

  test("single-flight retry returns 409 while in flight, 400 when unregistered, 404 when unknown, and 403 for agent callers", async () => {
    const h = createHarness({ enabled: true });
    try {
      let releaseRetry!: () => void;
      const retryBarrier = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      let retryCalls = 0;

      h.service.registerSource({
        id: "retryable",
        label: "Retryable source",
        retry: async () => {
          retryCalls++;
          await retryBarrier;
          h.service.resolve("retryable", "job");
          return { ok: true, message: "Recovered" };
        },
      });

      const alert = h.service.raise({
        source: "retryable",
        key: "job",
        fingerprint: "FAIL",
        title: "Job failed",
        summary: "Click retry.",
      });
      assert.equal(alert.canRetry, true);

      // Unregistered source exposes canRetry = false and returns 400.
      const unregistered = h.service.raise({
        source: "unregistered-src",
        key: "k1",
        fingerprint: "FAIL",
        title: "Unknown source",
        summary: "No retry callback.",
      });
      assert.equal(unregistered.canRetry, false);
      const req = (path: string, body = "{}", extraHeaders: Record<string, string> = {}) =>
        h.app.request(path, {
          method: "POST",
          headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...extraHeaders },
          body,
        });

      const unregRes = await req("/api/system-notifications/unregistered-src:k1/retry");
      assert.equal(unregRes.status, 400);

      // Unknown notification returns 404.
      const missingRes = await req("/api/system-notifications/retryable:missing/retry");
      assert.equal(missingRes.status, 404);

      // Agent caller rejected with 403.
      const agentRes = await req("/api/system-notifications/retryable:job/acknowledge", "{}", {
        "x-harness-token": "agent-token",
      });
      assert.equal(agentRes.status, 403);

      // Cross-site Origin and non-JSON Content-Type are rejected with 403 before body parsing.
      for (const action of ["acknowledge", "fix", "retry"]) {
        const crossOrigin = await h.app.request(`/api/system-notifications/retryable:job/${action}`, {
          method: "POST",
          headers: {
            host: "127.0.0.1:7317",
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: "{}",
        });
        assert.equal(crossOrigin.status, 403);

        const textPlain = await h.app.request(`/api/system-notifications/retryable:job/${action}`, {
          method: "POST",
          headers: {
            host: "127.0.0.1:7317",
            "content-type": "text/plain",
          },
          body: "{}",
        });
        assert.equal(textPlain.status, 403);
      }

      // Unexpected body field rejected with 400 by strict parseBody.
      const badBody = await req(
        "/api/system-notifications/retryable:job/acknowledge",
        JSON.stringify({ prompt: "injected" }),
      );
      assert.equal(badBody.status, 400);

      // Concurrent retry calls: second returns 409 while first is in flight.
      const firstPromise = req("/api/system-notifications/retryable:job/retry");
      // Wait a microtask so the first request enters the retry handler.
      await new Promise((r) => setImmediate(r));
      const secondRes = await req("/api/system-notifications/retryable:job/retry");
      assert.equal(secondRes.status, 409);

      releaseRetry();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 200);
      assert.deepEqual(await firstRes.json(), { ok: true, message: "Recovered" });
      assert.equal(retryCalls, 1);
      assert.equal(h.service.listOpen().find((n) => n.id === "retryable:job"), undefined);
    } finally {
      h.cleanup();
    }
  });

  test("HTTP routes cover acknowledge 200, fix 200 + dedupe, and retry failure/throw outcomes releasing in-flight lock", async () => {
    const h = createHarness({ enabled: true });
    (h.tasks as unknown as { dispatcher: { dispatch: () => Promise<void> } }).dispatcher = {
      dispatch: async () => {},
    };
    try {
      let attempt = 0;
      h.service.registerSource({
        id: "flaky-src",
        label: "Flaky source",
        retry: async () => {
          attempt++;
          if (attempt === 1) {
            throw new Error(`boom: ${"E".repeat(MAX_SUMMARY + 50)}`);
          }
          if (attempt === 2) {
            return { ok: false, message: "Still failing" };
          }
          return { ok: true, message: "Succeeded on third try" };
        },
      });

      const req = (path: string, body = "{}") =>
        h.app.request(path, {
          method: "POST",
          headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
          body,
        });

      const alert = h.service.raise({
        source: "flaky-src",
        key: "k1",
        fingerprint: "ERR_FLAKY",
        title: "Flaky operation failed",
        summary: "Try again.",
      });

      // 1) Retry handler throws -> 200 with ok:false, truncated message, and lock released.
      const throwRes = await req(`/api/system-notifications/${alert.id}/retry`);
      assert.equal(throwRes.status, 200);
      const throwBody = (await throwRes.json()) as { ok: boolean; message?: string };
      assert.equal(throwBody.ok, false);
      assert.ok(throwBody.message && throwBody.message.startsWith("boom: "));
      assert.ok(throwBody.message.length <= MAX_SUMMARY);

      // 2) Following retry is allowed (not 409) and handles ok:false return cleanly.
      const falseRes = await req(`/api/system-notifications/${alert.id}/retry`);
      assert.equal(falseRes.status, 200);
      assert.deepEqual(await falseRes.json(), { ok: false, message: "Still failing" });

      // 3) Third retry is also allowed after ok:false, proving the lock released again.
      const okRes = await req(`/api/system-notifications/${alert.id}/retry`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { ok: true, message: "Succeeded on third try" });

      // 4) POST /fix succeeds over HTTP with flag on and deduplicates on a second call.
      const fixRes1 = await req(`/api/system-notifications/${alert.id}/fix`);
      assert.equal(fixRes1.status, 200);
      const fixBody1 = (await fixRes1.json()) as {
        ok: boolean;
        task: { id: string; workspaceKind: string | null };
        sessionId: string | null;
        existing: boolean;
      };
      assert.equal(fixBody1.ok, true);
      assert.equal(fixBody1.existing, false);
      assert.equal(fixBody1.sessionId, null);
      assert.equal(fixBody1.task.workspaceKind, "remediation-workspace");

      const fixRes2 = await req(`/api/system-notifications/${alert.id}/fix`);
      assert.equal(fixRes2.status, 200);
      const fixBody2 = (await fixRes2.json()) as {
        ok: boolean;
        task: { id: string };
        sessionId: string | null;
        existing: boolean;
      };
      assert.equal(fixBody2.ok, true);
      assert.equal(fixBody2.existing, true);
      assert.equal(fixBody2.sessionId, null);
      assert.equal(fixBody2.task.id, fixBody1.task.id);

      // 5) POST /acknowledge returns 200 over HTTP and removes the open alert.
      const ackRes = await req(`/api/system-notifications/${alert.id}/acknowledge`);
      assert.equal(ackRes.status, 200);
      assert.deepEqual(await ackRes.json(), { ok: true });
      assert.equal(h.service.listOpen().find((n) => n.id === alert.id), undefined);
      assert.ok(
        h.events.some((e) => e.type === "system_notification_remove" && e.id === alert.id),
      );
    } finally {
      h.cleanup();
    }
  });
});
