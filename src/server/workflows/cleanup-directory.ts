import { opendir, rm } from "node:fs/promises";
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

/** Untracked entries remain on disk for the next pass. The durable image
 * trash queue handles its own failures and must see a rejected removal. */
export async function removeCleanupEntry(path: string, options: { recursive?: boolean } = {}) {
  try {
    await rm(path, { ...options, force: true });
  } catch (error) {
    workflowLog("warn", { event: "cleanup_entry_removal_failed", error: workflowErrorCode(error) });
  }
}
