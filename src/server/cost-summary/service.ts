import { openDb } from "../db.ts";
import { drainCostSummaries, hasCostWork } from "./refresher.ts";

const WAKE_MS = 2_000;
const RETRY_MS = 60_000;

/** Keep the cost summary current until the returned function is called. */
export function startCostSummaries(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    timer.unref();
  };
  const tick = async (): Promise<void> => {
    try {
      const db = openDb();
      if (hasCostWork(db)) await drainCostSummaries(db, () => stopped);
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
  };
}
