// The new build's half of an update's database step, run by the update helper BEFORE it replaces
// the installed app (`runDatabasePreparation` in `scripts/migration-runtime.mjs`).
//
//   --check    read-only: is there room for the backup this build's migration would need?
//              Safe while another daemon has the database open.
//   --prepare  take that backup, holding the state lock. Never migrates: until the update
//              commits, the previous build must still be able to open this database.
//
// It is the new build's own code because only that build knows its schema version. It answers with
// one JSON line; anything else is a crash, and the caller decides what that means.
import { databaseSpaceSentence } from "@shared/database-space.ts";
import { recordPreMigrationBackupFailureNotification } from "./database-backups/notifications.ts";
import { backupSpaceShortage } from "./database-backups/space.ts";
import { checkDatabaseUpgrade, prepareDatabaseUpgrade } from "./database-upgrade.ts";
import { holdStateLock } from "./state-ownership.ts";

function answer(value: { result: "ready" | "refused"; message?: string }): void {
  process.stdout.write(`${JSON.stringify({ missionDatabasePreparation: 1, ...value })}\n`);
}

const isPrepare = process.argv.includes("--prepare");
try {
  if (isPrepare) {
    const release = holdStateLock();
    try {
      prepareDatabaseUpgrade();
    } catch (error) {
      // `--check` is strictly read-only while the current daemon is still open, and a failure
      // acquiring the state lock is a lock conflict rather than a backup failure. Record only
      // errors from the backup work itself so the rolled-back daemon notifies the inbox on boot.
      recordPreMigrationBackupFailureNotification(error, { stage: "prepare-upgrade" });
      throw error;
    } finally {
      release();
    }
  } else {
    checkDatabaseUpgrade();
  }
  answer({ result: "ready" });
} catch (error) {
  console.error(error);
  const shortage = backupSpaceShortage(error);
  answer({ result: "refused", message: shortage ? databaseSpaceSentence(shortage)
    : `The database could not be backed up before upgrading. ${error instanceof Error ? error.message : String(error)}` });
}
