import { openDb, pruneUsageLedger } from "../db.ts";
import { drainCostSummaries } from "./refresher.ts";
import { costDaySql } from "./schema.ts";
import { costState, historyDone } from "./state.ts";
import { atomically, prepared } from "./statements.ts";

/**
 * Delete raw charges older than `cutoff`, once the summary holds their final figures.
 *
 * Only whole days go, so a day is never recalculated from half its charges. A day is sealed in
 * the same transaction that finds nothing left to do for it, and a sealed day is never marked
 * again. When the summary is behind, nothing is deleted and the next sweep tries again.
 */
export async function pruneSummarizedUsage(cutoff: number): Promise<number> {
  const db = openDb();
  await drainCostSummaries(db);
  if (!db.isOpen) return 0;
  const sealed = atomically(db, () => {
    const state = costState(db);
    const boundary = String(prepared(db, `SELECT ${costDaySql("?1")} AS day`).get(cutoff)!.day);
    const waiting = prepared(db, "SELECT 1 FROM cost_dirty WHERE kind <> 'day' OR day < ? LIMIT 1").get(boundary);
    if (!historyDone(state) || waiting) return null;
    if (boundary > state.sealedBefore) {
      prepared(db, "UPDATE cost_state SET sealed_before = ? WHERE id = 1").run(boundary);
      return boundary;
    }
    return state.sealedBefore;
  });
  return sealed === null ? 0 : pruneUsageLedger(cutoff, sealed);
}
