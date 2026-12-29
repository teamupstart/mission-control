import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { databaseSpaceSentence, type DatabaseSpaceShortage } from "@shared/database-space.ts";
import { formatBytes } from "@shared/format-bytes.ts";
import {
  systemNotificationId,
  type SystemNotificationSettingsLink,
} from "@shared/system-notifications.ts";
import { BOOT_NOTIFICATIONS_PATH, DATABASE_BACKUPS_DIR, DB_PATH } from "../config.ts";
import {
  recordBootSystemNotificationFile,
  type RaiseSystemNotificationInput,
} from "../system-notifications/boot-handoff.ts";
import type {
  StoredSystemNotification,
  SystemNotificationRetryResult,
} from "../system-notifications/registry.ts";
import type { SystemNotificationService } from "../system-notifications/service.ts";
import type { DatabaseBackupService } from "./service.ts";
import { backupSpaceShortage, storageFailure } from "./space.ts";

/** Registered system-notification source id for full-database backups. */
export const DATABASE_BACKUP_NOTIFICATION_SOURCE = "database-backup" as const;
export const DATABASE_BACKUP_NOTIFICATION_LABEL = "Database backup" as const;
export const DATABASE_BACKUP_SCHEDULED_KEY = "scheduled" as const;
export const DATABASE_BACKUP_PRE_MIGRATION_KEY = "pre-migration" as const;

export const DATABASE_BACKUP_SETTINGS_LINK: SystemNotificationSettingsLink = {
  category: "storage",
  anchor: "storage/backups",
  label: "Open backup settings",
};

export type DatabaseBackupNotificationKind = "scheduled" | "preMigration";
export type DatabaseBackupNotificationStage = "scheduled" | "prepare-upgrade" | "startup-migration";

export type DatabaseBackupNotificationContext = {
  kind: DatabaseBackupNotificationKind;
  reasonCode: string;
  backupDir: string;
  dbPath: string;
  neededBytes?: number;
  availableBytes?: number;
  backupFolderBytes?: number;
  consecutiveFailures?: number;
  stage?: DatabaseBackupNotificationStage;
};

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const SQLITE_PERM = 3;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

const SPACE_MESSAGE_RE =
  /Insufficient backup workspace for [^:]+: need (\d+) bytes, (\d+) available(?:\. Backup folder holds (\d+) bytes)?/;

function formatSpaceFigure(bytes: number, round: (value: number) => number): string {
  const [unit, name] = bytes >= GIB ? [GIB, "GiB"] : [MIB, "MiB"];
  return `${(round((Math.max(0, bytes) / unit) * 10) / 10).toFixed(1)} ${name}`;
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    if (current instanceof Error && "cause" in current) {
      current = current.cause;
    } else {
      break;
    }
  }
  return chain;
}

function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function collectErrorMessages(error: unknown): string[] {
  const messages: string[] = [];
  for (const item of errorChain(error)) {
    const msg = rawErrorMessage(item).trim();
    if (msg && !messages.includes(msg)) messages.push(msg);
  }
  return messages;
}

function findErrnoCode(error: unknown): string | null {
  for (const item of errorChain(error)) {
    if (item && typeof item === "object" && "code" in item && typeof item.code === "string" && item.code) {
      return item.code;
    }
  }
  return null;
}

function findSqlitePrimaryCode(error: unknown): number | null {
  for (const item of errorChain(error)) {
    if (item && typeof item === "object" && "errcode" in item && typeof item.errcode === "number") {
      return item.errcode & 0xff;
    }
  }
  return null;
}

interface ParsedSpaceShortage {
  shortage: DatabaseSpaceShortage | null;
  backupFolderBytes?: number;
}

function extractSpaceDetails(error: unknown, combinedMessages: string): ParsedSpaceShortage {
  const structured = backupSpaceShortage(error);
  const match = SPACE_MESSAGE_RE.exec(combinedMessages);
  const backupFolderBytes = match?.[3] ? Number(match[3]) : undefined;
  if (structured) {
    return {
      shortage: structured,
      ...(backupFolderBytes !== undefined && Number.isFinite(backupFolderBytes) ? { backupFolderBytes } : {}),
    };
  }
  if (match) {
    const neededBytes = Number(match[1]);
    const availableBytes = Number(match[2]);
    if (Number.isFinite(neededBytes) && Number.isFinite(availableBytes)) {
      return {
        shortage: { neededBytes, availableBytes },
        ...(backupFolderBytes !== undefined && Number.isFinite(backupFolderBytes) ? { backupFolderBytes } : {}),
      };
    }
  }
  return { shortage: null };
}

function scheduledSpaceSummary(shortage: DatabaseSpaceShortage | null, backupFolderBytes?: number): string {
  const held = backupFolderBytes !== undefined ? ` The backup folder currently holds ${formatBytes(backupFolderBytes)}.` : "";
  if (!shortage) {
    return `Not enough free disk space to capture a scheduled database backup.${held} Free up disk space on the volume holding Mission Control's state directory.`;
  }
  const needed = formatSpaceFigure(shortage.neededBytes, Math.ceil);
  const available = formatSpaceFigure(shortage.availableBytes, Math.floor);
  if (shortage.availableBytes >= shortage.neededBytes) {
    return `The disk filled up while Mission Control was capturing a scheduled database backup. It needs ${needed} of free disk space; ${available} is available now.${held}`;
  }
  const freeAtLeast = formatSpaceFigure(shortage.neededBytes - shortage.availableBytes, Math.ceil);
  return `Not enough free disk space to capture a scheduled database backup. Mission Control needs ${needed} free, but only ${available} is available. Free up at least ${freeAtLeast}.${held}`;
}

function normalizeFallbackFingerprint(message: string): string {
  const normalized = message
    .toLowerCase()
    .replace(/\.database-backup-[a-f0-9]+\.tmp(?:\.vacuum)?(?:-wal|-shm|-journal)?/g, "<backup-tmp>")
    .replace(/(?:scheduled|pre-migration|manual)-\d{8}t\d{9}z-[a-f0-9]+\.sqlite3/g, "<backup-file>")
    .replace(/[0-9a-f]{16,}/g, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  return normalized ? `error:${normalized.slice(0, 180)}` : "error:unknown";
}

export interface ClassifiedDatabaseBackupFailure {
  reasonCode: string;
  fingerprint: string;
  summary: string;
  shortage: DatabaseSpaceShortage | null;
  backupFolderBytes?: number;
}

/**
 * Classify a database backup failure into a stable deduplication fingerprint and a plain-language
 * explanation of what failed and why. Volatile figures such as changing free byte counts or
 * temporary filenames map to the same fingerprint so repeating failures collapse cleanly and
 * acknowledging suppresses identical repeats.
 */
export function classifyDatabaseBackupFailure(
  kind: DatabaseBackupNotificationKind,
  error: unknown,
): ClassifiedDatabaseBackupFailure {
  const messages = collectErrorMessages(error);
  const combined = messages.join(" | ");
  const errno = findErrnoCode(error);
  const sqliteCode = findSqlitePrimaryCode(error);
  const storageKind = storageFailure(error);
  const { shortage, backupFolderBytes } = extractSpaceDetails(error, combined);
  const subject = kind === "preMigration" ? "pre-migration database backup" : "scheduled database backup";

  // 1. Insufficient disk space / disk full
  if (
    shortage !== null ||
    storageKind === "full" ||
    /ENOSPC|no space left on device|database or disk is full|insufficient backup workspace/i.test(combined)
  ) {
    const summary =
      kind === "preMigration"
        ? shortage
          ? databaseSpaceSentence(shortage)
          : "Not enough free disk space to back up the database before upgrading. Free up disk space on the volume holding Mission Control's state directory, then try upgrading again."
        : scheduledSpaceSummary(shortage, backupFolderBytes);
    return {
      reasonCode: "insufficient-space",
      fingerprint: "insufficient-space",
      summary,
      shortage,
      ...(backupFolderBytes !== undefined ? { backupFolderBytes } : {}),
    };
  }

  // 2. Read-only filesystem
  if (errno === "EROFS" || sqliteCode === SQLITE_READONLY || /EROFS|read-only file system|readonly database/i.test(combined)) {
    return {
      reasonCode: "read-only-filesystem",
      fingerprint: "read-only-filesystem",
      summary: `Mission Control could not write the ${subject} because the backup volume is read-only.`,
      shortage: null,
    };
  }

  // 3. Permission denied
  if (errno === "EACCES" || errno === "EPERM" || sqliteCode === SQLITE_PERM || /EACCES|EPERM|permission denied/i.test(combined)) {
    return {
      reasonCode: "permission-denied",
      fingerprint: "permission-denied",
      summary: `Mission Control does not have permission to write to the database backup folder, so the ${subject} could not be saved.`,
      shortage: null,
    };
  }

  // 4. Database locked / busy / another process holding WAL
  if (
    sqliteCode === SQLITE_BUSY ||
    sqliteCode === SQLITE_LOCKED ||
    /another program is still using the database|database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(combined)
  ) {
    const summary =
      kind === "preMigration"
        ? "Another program is still using the database, so Mission Control could not hand off the pre-migration backup before upgrading. Quit any other process using the database and try again."
        : "The database was locked or busy while Mission Control tried to capture a scheduled backup.";
    return {
      reasonCode: "database-busy",
      fingerprint: "database-busy",
      summary,
      shortage: null,
    };
  }

  // 5. Invalid backup directory (symlink, non-directory, missing path)
  if (
    errno === "ENOTDIR" ||
    errno === "ENOENT" ||
    /Database backup (?:root|parent) must be a real directory|Database backup path escaped its root/i.test(combined)
  ) {
    return {
      reasonCode: "invalid-backup-path",
      fingerprint: "invalid-backup-path",
      summary: `The database backup folder is not a valid writable directory, so the ${subject} could not be saved.`,
      shortage: null,
    };
  }

  // 6. Database or backup corruption / integrity validation failure
  if (
    sqliteCode === SQLITE_CORRUPT ||
    sqliteCode === SQLITE_NOTADB ||
    /integrity_check|quick_check|malformed|not a database|corrupt/i.test(combined)
  ) {
    return {
      reasonCode: "database-corrupt",
      fingerprint: "database-corrupt",
      summary: `The ${subject} failed validation because the database or backup copy appears corrupted.`,
      shortage: null,
    };
  }

  // 7. Disk I/O error
  if (storageKind === "io" || errno === "EIO" || /disk I\/O error|SQLITE_IOERR|\bEIO\b/i.test(combined)) {
    return {
      reasonCode: "disk-io-error",
      fingerprint: "disk-io-error",
      summary: `A disk I/O error interrupted the ${subject}. Check disk health and available space on the backup volume.`,
      shortage: null,
    };
  }

  // 8. Fallback: preserve error code or normalized message
  const primary = messages[0] || "Unknown error";
  const reasonCode = errno ? `errno:${errno}` : "unexpected-error";
  const fingerprint = errno ? `errno:${errno}` : normalizeFallbackFingerprint(primary);
  const summary =
    kind === "preMigration"
      ? `The pre-migration database backup failed during an upgrade: ${primary}`
      : `The scheduled database backup failed: ${primary}`;
  return {
    reasonCode,
    fingerprint,
    summary,
    shortage: null,
  };
}

function formatTechnicalDetails(
  error: unknown,
  options: { backupDir: string; dbPath: string; stage?: DatabaseBackupNotificationStage },
): string {
  const lines: string[] = [];
  const messages = collectErrorMessages(error);
  if (messages.length > 0) {
    lines.push(`Error: ${messages[0]}`);
    for (const cause of messages.slice(1)) {
      lines.push(`Cause: ${cause}`);
    }
  }
  const errno = findErrnoCode(error);
  if (errno) lines.push(`System code: ${errno}`);
  const sqliteCode = findSqlitePrimaryCode(error);
  if (sqliteCode !== null) lines.push(`SQLite error code: ${sqliteCode}`);
  if (options.stage) lines.push(`Stage: ${options.stage}`);
  lines.push(`Backup directory: ${options.backupDir}`);
  lines.push(`Database path: ${options.dbPath}`);
  return lines.join("\n");
}

export interface BuildDatabaseBackupNotificationOptions {
  kind: DatabaseBackupNotificationKind;
  error: unknown;
  backupDir?: string;
  dbPath?: string;
  observedAt?: number;
  consecutiveFailures?: number;
  stage?: DatabaseBackupNotificationStage;
}

/**
 * Build a generic `RaiseSystemNotificationInput` for a scheduled or pre-migration database backup
 * failure so both the live daemon and pre-DB upgrade helpers raise the exact same shape.
 */
export function buildDatabaseBackupFailureNotification(
  options: BuildDatabaseBackupNotificationOptions,
): RaiseSystemNotificationInput<DatabaseBackupNotificationContext> {
  const backupDir = options.backupDir ?? DATABASE_BACKUPS_DIR;
  const dbPath = options.dbPath ?? DB_PATH;
  const stage: DatabaseBackupNotificationStage =
    options.stage ?? (options.kind === "preMigration" ? "prepare-upgrade" : "scheduled");
  const classified = classifyDatabaseBackupFailure(options.kind, options.error);
  const key = options.kind === "preMigration" ? DATABASE_BACKUP_PRE_MIGRATION_KEY : DATABASE_BACKUP_SCHEDULED_KEY;
  const title =
    options.kind === "preMigration"
      ? "Pre-migration database backup failed"
      : "Scheduled database backup failed";

  const context: DatabaseBackupNotificationContext = {
    kind: options.kind,
    reasonCode: classified.reasonCode,
    backupDir,
    dbPath,
    stage,
    ...(classified.shortage
      ? { neededBytes: classified.shortage.neededBytes, availableBytes: classified.shortage.availableBytes }
      : {}),
    ...(classified.backupFolderBytes !== undefined ? { backupFolderBytes: classified.backupFolderBytes } : {}),
    ...(options.consecutiveFailures !== undefined ? { consecutiveFailures: options.consecutiveFailures } : {}),
  };

  return {
    source: DATABASE_BACKUP_NOTIFICATION_SOURCE,
    key,
    sourceLabel: DATABASE_BACKUP_NOTIFICATION_LABEL,
    fingerprint: classified.fingerprint,
    title,
    summary: classified.summary,
    details: formatTechnicalDetails(options.error, { backupDir, dbPath, stage }),
    context,
    settingsLink: DATABASE_BACKUP_SETTINGS_LINK,
    canFix: true,
    ...(options.observedAt !== undefined ? { observedAt: options.observedAt } : {}),
  };
}

/**
 * Persist a pre-migration backup failure into the generic early-boot handoff file so the next
 * daemon that starts (such as the previous version after an update rolls back) surfaces it in
 * the Attention Inbox automatically. Never throws: reporting a failure must not mask it.
 */
export function recordPreMigrationBackupFailureNotification(
  error: unknown,
  options: {
    backupDir?: string;
    dbPath?: string;
    stage?: Extract<DatabaseBackupNotificationStage, "prepare-upgrade" | "startup-migration">;
    bootHandoffPath?: string;
    observedAt?: number;
  } = {},
): void {
  try {
    recordBootSystemNotificationFile(
      buildDatabaseBackupFailureNotification({
        kind: "preMigration",
        error,
        backupDir: options.backupDir,
        dbPath: options.dbPath,
        stage: options.stage ?? "prepare-upgrade",
        observedAt: options.observedAt,
      }),
      options.bootHandoffPath ?? BOOT_NOTIFICATIONS_PATH,
    );
  } catch (handoffError) {
    // A completely full disk or unwritable state directory may refuse the handoff file too.
    console.warn(
      `[mission-control] database backup boot-handoff notification was not written: ${rawErrorMessage(handoffError)}`,
    );
  }
}

/** Single-quote a filesystem path for POSIX shells so `$var`, backticks, and `$(...)` stay literal. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Server-authored troubleshooting guidance for the repo-less remediation agent launched from a
 * database backup alert.
 */
export function buildDatabaseBackupFixBrief(
  record: StoredSystemNotification<DatabaseBackupNotificationContext>,
  defaults: { backupDir?: string; dbPath?: string } = {},
): string {
  const ctx = record.context;
  const backupDir = ctx?.backupDir ?? defaults.backupDir ?? DATABASE_BACKUPS_DIR;
  const dbPath = ctx?.dbPath ?? defaults.dbPath ?? DB_PATH;
  const isPreMigration = ctx?.kind === "preMigration" || record.key === DATABASE_BACKUP_PRE_MIGRATION_KEY;

  const lines = [
    isPreMigration
      ? "A pre-migration database backup failed during a Mission Control upgrade. Mission Control refuses to migrate the SQLite database without a verified pre-migration recovery point."
      : "A scheduled full-database backup failed. Mission Control keeps taking periodic backups and will auto-clear this alert once a backup succeeds.",
    "",
    "### Backup Paths and Context",
    `- **Backup kind:** ${isPreMigration ? "pre-migration (upgrade)" : "scheduled"}`,
    `- **Backup directory:** \`${backupDir}\``,
    `- **Live database:** \`${dbPath}\``,
  ];

  if (ctx?.reasonCode) {
    lines.push(`- **Classified reason:** \`${ctx.reasonCode}\``);
  }
  if (typeof ctx?.neededBytes === "number" && typeof ctx?.availableBytes === "number") {
    lines.push(
      `- **Workspace needed:** ${formatSpaceFigure(ctx.neededBytes, Math.ceil)} (${ctx.neededBytes} bytes)`,
      `- **Available free space at failure:** ${formatSpaceFigure(ctx.availableBytes, Math.floor)} (${ctx.availableBytes} bytes)`,
    );
  }
  if (typeof ctx?.backupFolderBytes === "number") {
    lines.push(`- **Backup folder size at failure:** ${formatBytes(ctx.backupFolderBytes)} (${ctx.backupFolderBytes} bytes)`);
  }

  lines.push(
    "",
    "### Suggested Read-Only Checks First",
    `- Check available disk space on the backup volume: \`df -h ${shellQuote(dirname(backupDir))}\`.`,
    `- Inspect backup directory permissions, type (confirm it is a real directory, not a symlink), and kept copies: \`ls -ld ${shellQuote(dirname(backupDir))} ${shellQuote(backupDir)} && ls -lh ${shellQuote(backupDir)}\`.`,
    `- Check the live database and WAL file sizes: \`ls -lh ${shellQuote(dbPath)} ${shellQuote(`${dbPath}-wal`)} ${shellQuote(`${dbPath}-shm`)} 2>/dev/null || true\`.`,
    `- Check what is using space under the Mission Control state directory (worktree pools, old backups, archives, logs) and review recent backup entries in \`daemon.log\`.`,
  );

  if (isPreMigration) {
    lines.push(
      "- Check whether another process holds an open handle on `harness.db` (`lsof` on the database path) if the error reports the database is busy.",
      "- Once the underlying issue is fixed, explain how the operator can re-run the Mission Control update (or click **Retry** on the alert to verify disk space and folder readiness first).",
    );
  } else {
    lines.push(
      "- Review retention settings in **Settings > Storage > Backups** if older backups or storage limits are contributing to disk pressure.",
      "- Once the underlying issue is fixed, the operator can click **Retry** on the alert or **Back up now** in **Settings > Storage > Backups**.",
    );
  }

  lines.push(
    "",
    "### Important Guardrails",
    "- **Never delete `harness.db`, `harness.db-wal`, `harness.db-shm`, or the newest verified recovery copies.**",
    "- **Never delete files, change permissions, or modify configuration without explicit operator confirmation.**",
  );

  return lines.join("\n");
}

/** Verify the backup directory (or nearest existing ancestor) is a real writable directory without writing files. */
function checkBackupDirectoryWritable(backupDir: string): void {
  const parent = dirname(backupDir);
  const parentStat = lstatSync(parent, { throwIfNoEntry: false });
  if (parentStat && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
    throw new TypeError("Database backup parent must be a real directory");
  }
  const rootStat = lstatSync(backupDir, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new TypeError("Database backup root must be a real directory");
    }
    accessSync(backupDir, constants.W_OK);
    return;
  }
  let ancestor = parent;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) {
    ancestor = dirname(ancestor);
  }
  const ancestorStat = lstatSync(ancestor);
  if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
    throw new TypeError("Database backup parent must be a real directory");
  }
  accessSync(ancestor, constants.W_OK);
}

export interface WireDatabaseBackupNotificationsOptions {
  backups: Pick<DatabaseBackupService, "root" | "status" | "captureScheduled" | "checkPreMigrationSpace" | "onOutcome">;
  systemNotifications: Pick<SystemNotificationService, "registerSource" | "raise" | "resolve" | "getStored">;
  dbPath?: string;
}

/**
 * Register `"database-backup"` with the generic `SystemNotificationService` and subscribe to
 * `DatabaseBackupService` capture outcomes so scheduled backup failures automatically notify the
 * operator and auto-clear on recovery.
 */
export function wireDatabaseBackupNotifications(
  options: WireDatabaseBackupNotificationsOptions,
): () => void {
  const { backups, systemNotifications } = options;
  const dbPath = options.dbPath ?? DB_PATH;

  systemNotifications.registerSource<DatabaseBackupNotificationContext>({
    id: DATABASE_BACKUP_NOTIFICATION_SOURCE,
    label: DATABASE_BACKUP_NOTIFICATION_LABEL,
    buildFixBrief: (record) => buildDatabaseBackupFixBrief(record, { backupDir: backups.root, dbPath }),
    retry: async (record): Promise<SystemNotificationRetryResult> => {
      if (record.key === DATABASE_BACKUP_PRE_MIGRATION_KEY) {
        try {
          checkBackupDirectoryWritable(backups.root);
          backups.checkPreMigrationSpace();
        } catch (error) {
          const input = buildDatabaseBackupFailureNotification({
            kind: "preMigration",
            error,
            backupDir: backups.root,
            dbPath,
            stage: "prepare-upgrade",
          });
          systemNotifications.raise(input);
          return { ok: false, message: input.summary };
        }
        systemNotifications.resolve(DATABASE_BACKUP_NOTIFICATION_SOURCE, DATABASE_BACKUP_PRE_MIGRATION_KEY);
        return {
          ok: true,
          message: "The backup folder is writable and has enough free space. Re-run the update to finish upgrading.",
        };
      }

      try {
        await backups.captureScheduled();
        return { ok: true, message: "Scheduled database backup succeeded." };
      } catch (error) {
        const classified = classifyDatabaseBackupFailure("scheduled", error);
        return { ok: false, message: classified.summary };
      }
    },
  });

  return backups.onOutcome((outcome) => {
    if (outcome.ok) {
      // Scheduled and manual captures share the same capture path and both clear the scheduled
      // failure streak in `backups.status`, so either recovery auto-clears the alert.
      systemNotifications.resolve(DATABASE_BACKUP_NOTIFICATION_SOURCE, DATABASE_BACKUP_SCHEDULED_KEY);
      return;
    }
    if (outcome.kind !== "scheduled") return;
    systemNotifications.raise(
      buildDatabaseBackupFailureNotification({
        kind: "scheduled",
        error: outcome.error,
        backupDir: backups.root,
        dbPath,
        observedAt: outcome.at,
        consecutiveFailures: backups.status().scheduled.consecutiveFailures,
        stage: "scheduled",
      }),
    );
  });
}

/**
 * Reconcile persisted backup status and migration completion against `system_notifications` once
 * at daemon startup (after `ingestBootHandoff()`).
 *
 * - If this boot ran a forward schema migration, its pre-migration recovery backup succeeded, so
 *   any standing `database-backup:pre-migration` alert is auto-cleared.
 * - If `backups.status` already records a scheduled failure streak with no active/acknowledged
 *   notification yet (e.g. upgraded from a build before this wiring), seed it once without
 *   inflating `occurrenceCount` on subsequent restarts.
 */
export function reconcileDatabaseBackupNotifications(options: {
  backups: Pick<DatabaseBackupService, "root" | "status">;
  systemNotifications: Pick<SystemNotificationService, "raise" | "resolve" | "getStored">;
  dbPath?: string;
  ranMigrationOnOpen: boolean;
}): void {
  const { backups, systemNotifications, ranMigrationOnOpen } = options;
  const dbPath = options.dbPath ?? DB_PATH;

  if (ranMigrationOnOpen) {
    systemNotifications.resolve(DATABASE_BACKUP_NOTIFICATION_SOURCE, DATABASE_BACKUP_PRE_MIGRATION_KEY);
  }

  const status = backups.status();
  const scheduled = status.scheduled;
  const scheduledId = systemNotificationId(DATABASE_BACKUP_NOTIFICATION_SOURCE, DATABASE_BACKUP_SCHEDULED_KEY);
  const stored = systemNotifications.getStored(scheduledId);

  if (scheduled.failingSince !== null && scheduled.lastFailure) {
    const needsSeed =
      !stored ||
      (stored.status === "resolved" && (stored.resolvedAt ?? 0) < scheduled.lastFailure.at);
    if (needsSeed) {
      systemNotifications.raise(
        buildDatabaseBackupFailureNotification({
          kind: "scheduled",
          error: new Error(scheduled.lastFailure.message),
          backupDir: backups.root,
          dbPath,
          observedAt: scheduled.lastFailure.at,
          consecutiveFailures: scheduled.consecutiveFailures,
          stage: "scheduled",
        }),
      );
    }
  } else if (stored && stored.status !== "resolved") {
    const latestSuccessAt = Math.max(scheduled.lastSuccessAt ?? 0, status.manual.lastSuccessAt ?? 0);
    if (latestSuccessAt > 0 && stored.lastSeenAt <= latestSuccessAt) {
      systemNotifications.resolve(DATABASE_BACKUP_NOTIFICATION_SOURCE, DATABASE_BACKUP_SCHEDULED_KEY);
    }
  }
}
