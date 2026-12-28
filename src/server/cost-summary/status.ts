import type { DatabaseSync } from "node:sqlite";
import type { CostSummaryStatus } from "@shared/cost-query.ts";
import { costState, historyDone } from "./state.ts";
import { prepared } from "./statements.ts";

/** How complete the summary is. Takes a connection, so a read-only worker can ask too. */
export function costSummaryStatus(db: DatabaseSync): CostSummaryStatus {
  const state = costState(db);
  const count = prepared(db, `SELECT (SELECT COUNT(*) FROM cost_dirty) AS waiting, (SELECT MIN(day) FROM cost_daily) AS firstDay,
    (SELECT COUNT(*) FROM cost_prs WHERE state <> 'open' AND sized_at IS NOT NULL) AS known,
    (SELECT COUNT(*) FROM cost_prs WHERE state <> 'open' AND sized_at IS NULL) AS unsized`)
    .get() as unknown as { waiting: number; firstDay: string | null; known: number; unsized: number };
  return {
    generation: state.generation,
    waiting: count.waiting,
    firstDay: count.firstDay,
    sealedBefore: state.sealedBefore || null,
    history: {
      done: historyDone(state),
      progress: state.historyThrough === 0 ? 1 : (state.ledgerCursor + state.sharesCursor) / (2 * state.historyThrough),
    },
    sizes: { known: count.known, waiting: count.unsized },
  };
}
