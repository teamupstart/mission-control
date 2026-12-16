import { opendir } from "node:fs/promises";
import { workflowErrorCode, workflowLog } from "./log.ts";

/** Isolate open and iteration failures to one directory. Errors in the
 * caller's ledger checks still propagate. Never log a storage path. */
export async function* cleanupEntries(path: string) {
  try {
    yield* await opendir(path);
  } catch (error) {
    const code = workflowErrorCode(error);
    if (code !== "ENOENT") workflowLog("warn", { event: "cleanup_directory_unreadable", error: code });
  }
}
