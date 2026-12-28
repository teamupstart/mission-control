import type { DatabaseSync } from "node:sqlite";
import { costState, historyDone } from "./state.ts";
import { prepared } from "./statements.ts";

export interface CostSummaryStatus {
  /** Goes up with every change, so an answer computed at one generation can be kept until the next. */
  generation: number;
  /** Tasks, pull requests and days still to recalculate. */
  waiting: number;
  /** The first day with any cost, or null for none. */
  firstDay: string | null;
  /** Days before this are final and their raw charges may be gone. Null when none are. */
  sealedBefore: string | null;
  history: { done: boolean; /** Past charges read so far, from 0 to 1. */ progress: number };
  /** Merged and closed pull requests whose size GitHub has, and has not yet, given. */
  sizes: { known: number; waiting: number };
}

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
