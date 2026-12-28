import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATABASE_STARTUP_FAILURE_FILE,
  databaseStartupFailureCopy,
  DatabaseStartupFailureSchema,
} from "../shared/database-startup-failure.ts";
import type { StartupProblem } from "./window-startup.ts";

/**
 * What the daemon last said about its database, if it said it after `since`.
 *
 * An older report belongs to a run that has ended: the space may have been freed since, and the
 * daemon this window waits for reports again within seconds if it has not.
 */
export function readDatabaseStartupProblem(directory: string, since: number): StartupProblem | null {
  try {
    const path = join(directory, DATABASE_STARTUP_FAILURE_FILE);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024) return null;
    const failure = DatabaseStartupFailureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return failure.at >= since ? databaseStartupFailureCopy(failure) : null;
  } catch {
    return null;
  }
}
