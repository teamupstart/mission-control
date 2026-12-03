import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { readFleetLedger } from "./fleet-usage-totals.ts";

const { path, dayStart, hourStart } = workerData;
const db = new DatabaseSync(path, { readOnly: true });
try {
  const figures = readFleetLedger(db, dayStart, hourStart);
  parentPort.postMessage(figures);
} finally {
  db.close();
}
