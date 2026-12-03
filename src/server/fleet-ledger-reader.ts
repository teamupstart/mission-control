import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { pendingFleetAttributions, readFleetLedger } from "./fleet-usage-totals.ts";

export type FleetLedgerFigures = ReturnType<typeof readFleetLedger>;

/** The writer can correct one session's bounded suffix inline. Multiple
 * outstanding sessions share a read-only WAL snapshot on another thread. */
export function refreshFleetLedger(db: DatabaseSync, dayStart: number, hourStart: number): FleetLedgerFigures | Promise<FleetLedgerFigures> {
  const pending = pendingFleetAttributions(db);
  if (pending < 2) return readFleetLedger(db, dayStart, hourStart);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fleet-ledger-worker.mjs", import.meta.url), {
      execArgv: [], workerData: { path: db.location(), dayStart, hourStart },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Fleet ledger reader exited before returning totals (code ${code})`)));
  });
}
