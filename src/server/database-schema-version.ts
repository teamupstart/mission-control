import type { DatabaseSync } from "node:sqlite";

/**
 * The schema this build migrates to. Increment it with every schema or data migration, and add
 * what the new version means to the history above `upgradeDatabaseToCurrentSchema` in `db.ts`,
 * which re-exports it.
 *
 * Its own module so the update's database step (`prepare-database.ts`), which must know whether a
 * migration is pending and nothing else, does not bundle everything `db.ts` reaches.
 */
export const CURRENT_DATABASE_SCHEMA_VERSION = 195;

export function databaseSchemaVersion(d: DatabaseSync): number {
  const row = d.prepare("PRAGMA user_version").get() as { user_version: number };
  const version = Number(row.user_version);
  if (!Number.isSafeInteger(version)) {
    throw new TypeError(`Database user_version is not an integer: ${String(row.user_version)}`);
  }
  return version;
}

export function databaseHasPendingMigration(d: DatabaseSync): boolean {
  return databaseSchemaVersion(d) < CURRENT_DATABASE_SCHEMA_VERSION;
}
