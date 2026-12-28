import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATABASE_STARTUP_FAILURE_FILE } from "@shared/database-startup-failure.ts";
import { backupSpaceShortage } from "./database-backups/space.ts";

const pathFor = (databasePath: string) => join(dirname(databasePath), DATABASE_STARTUP_FAILURE_FILE);

/** Never throws: reporting a failure must not replace the failure. */
export function recordDatabaseStartupFailure(databasePath: string, error: unknown): void {
  const path = pathFor(databasePath);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify({
      schema: 1, at: Date.now(), space: backupSpaceShortage(error),
      message: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
    })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* A full disk may refuse even this. */ }
  }
}

export function clearDatabaseStartupFailure(databasePath: string): void {
  try { rmSync(pathFor(databasePath), { force: true }); } catch { /* The shell ignores old reports. */ }
}
