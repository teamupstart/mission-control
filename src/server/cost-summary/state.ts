import type { DatabaseSync } from "node:sqlite";
import { prepared } from "./statements.ts";

export interface CostState {
  generation: number;
  sealedBefore: string;
  historyThrough: number;
  copiesMarked: number;
  ledgerCursor: number;
  sharesCursor: number;
}

export function costState(db: DatabaseSync): CostState {
  return prepared(db, `SELECT generation, sealed_before AS sealedBefore, history_through AS historyThrough,
    copies_marked AS copiesMarked, ledger_cursor AS ledgerCursor, shares_cursor AS sharesCursor
    FROM cost_state WHERE id = 1`).get() as unknown as CostState;
}

/** Tell readers their cached answers are old. Belongs in the transaction that made them old. */
export function bumpGeneration(db: DatabaseSync): void {
  prepared(db, "UPDATE cost_state SET generation = generation + 1 WHERE id = 1").run();
}

/** Whether every charge recorded before the summary existed has been filled in. */
export function historyDone(state: CostState): boolean {
  return state.copiesMarked === 1 && state.ledgerCursor >= state.historyThrough && state.sharesCursor >= state.historyThrough;
}
