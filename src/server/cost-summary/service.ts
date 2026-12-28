import { openDb } from "../db.ts";
import { exportPrCosts } from "./pr-export.ts";
import { CostReader } from "./reader.ts";
import { drainCostSummaries, hasCostWork } from "./refresher.ts";

const WAKE_MS = 2_000;
const RETRY_MS = 60_000;
const EXPORT_MS = 60_000;

/** The daemon's one reader of the summary. */
export const costReader = new CostReader(openDb);

/** Telemetry is never a reason to stop keeping the summary current. */
function exportSettled(db: ReturnType<typeof openDb>): void {
  try {
    exportPrCosts(db);
  } catch (error) {
    console.warn("[cost] could not export what pull requests cost:", error);
  }
}

/** Keep the cost summary current until the returned function is called, which also stops its reader. */
export function startCostSummaries(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let exportAt = 0;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    timer.unref();
  };
  const tick = async (): Promise<void> => {
    try {
      const db = openDb();
      if (hasCostWork(db)) await drainCostSummaries(db, () => stopped);
      if (stopped) return;
      if (Date.now() >= exportAt) {
        exportAt = Date.now() + EXPORT_MS;
        exportSettled(db);
      }
      schedule(WAKE_MS);
    } catch (error) {
      // The failed slice rolled back, so its marks are still there for the next try.
      console.error("[cost] could not update the cost summary:", error);
      schedule(RETRY_MS);
    }
  };
  schedule(WAKE_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
    costReader.close();
  };
}
