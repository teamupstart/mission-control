import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DATABASE_BACKUPS_DIR, DB_PATH } from "./config.ts";
import { databaseHasPendingMigration, databaseSchemaVersion } from "./database-schema-version.ts";
import { readPreparedBackup, recordPreparedBackup } from "./database-backups/prepared.ts";
import { DatabaseBackupService, type DatabaseBackupRecord } from "./database-backups/service.ts";
import { assertTestStateIsolation } from "./state/isolation.ts";

export function existingDatabaseFile(): boolean {
  try {
    return statSync(DB_PATH).size > 0;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return false;
  }
}

/**
 * Whether this build could take the backup its migration needs, without writing anything.
 * Read-only, so the previous build's daemon may still have the database open.
 */
export function checkDatabaseUpgrade(): void {
  assertTestStateIsolation(DB_PATH);
  if (!existingDatabaseFile()) return;
  const opened = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    if (!databaseHasPendingMigration(opened)) return;
    if (readPreparedBackup(DB_PATH, DATABASE_BACKUPS_DIR, databaseSchemaVersion(opened))) return;
    new DatabaseBackupService(opened).checkPreMigrationSpace();
  } finally {
    opened.close();
  }
}

/**
 * Take this build's pre-migration backup and stop there, for an update that has not committed.
 * The schema is untouched, so the previous build can still open the database after a rollback.
 * The caller holds the state lock.
 */
export function prepareDatabaseUpgrade(): void {
  assertTestStateIsolation(DB_PATH);
  if (!existingDatabaseFile()) return;
  const opened = new DatabaseSync(DB_PATH);
  let version: number;
  let record: DatabaseBackupRecord;
  try {
    if (!databaseHasPendingMigration(opened)) return;
    version = databaseSchemaVersion(opened);
    if (readPreparedBackup(DB_PATH, DATABASE_BACKUPS_DIR, version)) return;
    record = new DatabaseBackupService(opened).capturePreMigration();
    opened.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    opened.close();
  }
  // Without the record the daemon would back up again after the commit, when a shortage can no
  // longer be rolled back. The state lock is held, so this is another program inside the database.
  if (!recordPreparedBackup(DB_PATH, version, record)) {
    throw new Error("Another program is still using the database. Quit it, then install the update again.");
  }
}
