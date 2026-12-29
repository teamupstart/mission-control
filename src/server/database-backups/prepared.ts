// The recovery point an update takes before it commits, handed to the daemon that migrates.
//
// The updater runs the new build's backup while the old app is still installed, so a backup that
// fails can still be rolled back. The daemon then starts minutes later and must not spend the same
// time and space again. It may reuse that copy only if nothing has written to the database since,
// so the record pins the exact file: a single write, by any build, changes it and the daemon takes
// its own backup as it always did. An unreadable or stale record is therefore never an error.
import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { DatabaseBackupRecord } from "./service.ts";

const PreparedSchema = z.object({
  schema: z.literal(1),
  schemaVersion: z.number().int(),
  database: z.string(),
  createdAt: z.string(),
  backup: z.object({ filename: z.string().regex(/^pre-migration-[0-9TZ]+-[a-f0-9]{32}\.sqlite3$/), bytes: z.number().int().positive() }),
});

export function preparedBackupPath(databasePath: string): string {
  return join(dirname(databasePath), "database-prepared.json");
}

/** Identity of a database at rest, or null while its write-ahead log still holds changes. */
function databaseFingerprint(databasePath: string): string | null {
  const wal = statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
  if (wal && wal.size > 0) return null;
  const stat = statSync(databasePath, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":") : null;
}

/** Call once the writing connection is closed. Returns false when the copy cannot be handed on. */
export function recordPreparedBackup(databasePath: string, schemaVersion: number, record: DatabaseBackupRecord): boolean {
  const database = databaseFingerprint(databasePath);
  if (database === null) return false;
  const path = preparedBackupPath(databasePath);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({
      schema: 1, schemaVersion, database, createdAt: record.createdAt,
      backup: { filename: record.filename, bytes: statSync(record.path).size },
    })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The prepared copy, only while the database is byte-for-byte the one it was taken from. */
export function readPreparedBackup(databasePath: string, root: string, schemaVersion: number): DatabaseBackupRecord | null {
  try {
    const parsed = PreparedSchema.parse(JSON.parse(readFileSync(preparedBackupPath(databasePath), "utf8")));
    if (parsed.schemaVersion !== schemaVersion || parsed.database !== databaseFingerprint(databasePath)) return null;
    const path = join(root, basename(parsed.backup.filename));
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== parsed.backup.bytes) return null;
    return { kind: "preMigration", filename: parsed.backup.filename, path, createdAt: parsed.createdAt };
  } catch {
    return null;
  }
}

export function clearPreparedBackup(databasePath: string): void {
  try { rmSync(preparedBackupPath(databasePath), { force: true }); } catch { /* A stale record is ignored. */ }
}
