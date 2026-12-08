import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Remove a disposable daemon home, including directories the daemon left without a search bit.
 *
 * Retried, because the daemon is not the only writer under `home`. A dispatch leaves `git`
 * processes of its own working inside the leased pool, and they do not die with the daemon that
 * spawned them: a recursive delete can walk a directory a grandchild is still creating files in
 * and fail with `ENOTEMPTY` after every assertion passed. `maxRetries` is what Node documents for
 * that: it backs off on `ENOTEMPTY`, `EBUSY` and `EPERM`.
 *
 * It does not retry `EACCES`, and the daemon can leave a directory that needs it. A repository
 * snapshot's removal-slot guard is set to 0600 while a slot is in transit (`openRemovalSlots` in
 * `native/state-lock/state_lock.cc`) and stays so on purpose when the slot is still in transit,
 * which a daemon stopped mid-capture leaves behind. Nothing under such a guard can be listed or
 * unlinked, so the delete fails: `EACCES` on Linux, `ENOTEMPTY` on macOS. The home is disposable,
 * so the owner gets access back to every directory and the delete runs again. A home that still
 * cannot be removed after that is a real leak worth failing on.
 */
export function removeDaemonHome(home: string): void {
  try {
    rmSync(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 300 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Linux reports the guard as `EACCES`; macOS, once the retries are spent, as `ENOTEMPTY`.
    if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
    restoreOwnerAccess(home);
    rmSync(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 300 });
  }
}

/** Give the owner read, write and search on `dir` and every directory below it. Links are not followed. */
function restoreOwnerAccess(dir: string): void {
  let stat;
  try { stat = lstatSync(dir); } catch { return; }
  if (!stat.isDirectory()) return;
  // Search must be restored before the directory can be listed.
  chmodSync(dir, (stat.mode & 0o777) | 0o700);
  for (const name of readdirSync(dir)) restoreOwnerAccess(join(dir, name));
}
