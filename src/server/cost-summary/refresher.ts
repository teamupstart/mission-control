import type { DatabaseSync } from "node:sqlite";
import { copyPr, copyTask } from "./copies.ts";
import { refreshDay } from "./daily.ts";
import { historyStep } from "./history.ts";
import { bumpGeneration, costState, historyDone } from "./state.ts";
import { atomically, prepared } from "./statements.ts";
import { costSummaryStatus } from "./status.ts";

// Works through what the triggers marked, a few milliseconds at a time. The daemon has one
// SQLite connection and one thread, so a long transaction here would hold up everything else.

const SLICE_MS = 5;

interface Mark {
  kind: "task" | "pr" | "day";
  day: string;
  key: string;
}

/**
 * The next mark. Copies come first, because a day is worked out from them. Today is next, so it
 * stays right while the past fills in. History goes before the other days, because it marks them
 * many times over, and those are then taken newest first.
 */
// Each reads one row by the primary key. In any other order SQLite sorts everything that is
// waiting to find it, for every mark, and a first run can have tens of thousands waiting.
const NEXT_TASK = "SELECT kind, day, key FROM cost_dirty WHERE kind = 'task' ORDER BY day, key LIMIT 1";
const NEXT_PR = "SELECT kind, day, key FROM cost_dirty WHERE kind = 'pr' ORDER BY day, key LIMIT 1";
const NEXT_TODAY = `SELECT kind, day, key FROM cost_dirty WHERE kind = 'day' AND day >= date('now', 'localtime')
  ORDER BY day DESC, key DESC LIMIT 1`;
const NEXT_DAY = "SELECT kind, day, key FROM cost_dirty WHERE kind = 'day' ORDER BY day DESC, key DESC LIMIT 1";

function step(db: DatabaseSync): boolean {
  const urgent = (prepared(db, NEXT_TASK).get() ?? prepared(db, NEXT_PR).get()
    ?? prepared(db, NEXT_TODAY).get()) as unknown as Mark | undefined;
  if (!urgent && historyStep(db)) return true;
  const mark = urgent ?? prepared(db, NEXT_DAY).get() as unknown as Mark | undefined;
  if (!mark) return false;
  // Cleared first, so a change made while recalculating is marked again.
  prepared(db, "DELETE FROM cost_dirty WHERE kind = ? AND day = ? AND key = ?").run(mark.kind, mark.day, mark.key);
  if (mark.kind === "task") copyTask(db, mark.key);
  else if (mark.kind === "pr") copyPr(db, mark.key);
  else refreshDay(db, mark.key, mark.day);
  return true;
}

/** Whether anything is waiting, without starting a transaction to find out. */
export function hasCostWork(db: DatabaseSync): boolean {
  return prepared(db, "SELECT 1 FROM cost_dirty LIMIT 1").get() !== undefined
    || prepared(db, `SELECT 1 FROM cost_state WHERE copies_marked = 0 OR ledger_cursor < history_through
      OR shares_cursor < history_through`).get() !== undefined;
}

/** One transaction's worth of work. False when there is nothing left to do. */
export function refreshSlice(db: DatabaseSync, budgetMs = SLICE_MS): boolean {
  if (!hasCostWork(db)) return false;
  return atomically(db, () => {
    const end = performance.now() + budgetMs;
    let more = true;
    do more = step(db); while (more && performance.now() < end);
    bumpGeneration(db);
    return more;
  });
}

const running = new WeakMap<DatabaseSync, Promise<void>>();

/**
 * Work until nothing is marked, yielding between transactions. Callers share one run, so the
 * ledger prune can wait for the same work the timer started.
 */
export function drainCostSummaries(db: DatabaseSync, stopped: () => boolean = () => false): Promise<void> {
  const current = running.get(db);
  if (current) return current;
  const run = (async () => {
    const before = costState(db);
    while (!stopped() && db.isOpen && refreshSlice(db)) await new Promise<void>((resolve) => setImmediate(resolve));
    if (db.isOpen && before.historyThrough > 0 && !historyDone(before) && historyDone(costState(db))) {
      console.log("[cost] past charges are summarized:", JSON.stringify(costSummaryStatus(db)));
    }
  })().finally(() => running.delete(db));
  running.set(db, run);
  return run;
}
