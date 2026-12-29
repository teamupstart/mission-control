import { parentPort, workerData } from "node:worker_threads";
import { publishDatabaseBackup, validateDatabaseBackupForRestore } from "./publication.ts";

if (workerData.candidates) {
  // Reading every SQLite page can take minutes. Keep this off the daemon thread too.
  const verified = workerData.candidates.find(path => {
    try {
      validateDatabaseBackupForRestore(path);
      return true;
    } catch {
      return false;
    }
  });
  parentPort.postMessage(verified ?? null);
} else {
  publishDatabaseBackup(workerData.temporary, workerData.destination);
  parentPort.postMessage("published");
}
