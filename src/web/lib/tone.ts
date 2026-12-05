// The tone order and grouping live in `@shared/inbox/tone.ts`, so the daemon can group a fleet as
// the Board does. Re-exported here so web imports do not churn.
export { groupByTone, TONE_GROUPS, TONE_ORDER, type ToneGroup } from "@shared/inbox/tone.ts";

/** What the board does with one tone column, given how full it is. */
export type ColumnMode =
  /** Has a card in it: an ordinary column. */
  | "sessions"
  /** Empty: the board doesn't render it at all. */
  | "hidden";

/**
 * How each column is treated, given what's in it.
 *
 * Pulled out of BoardView because it's the one genuinely rule-bound part of the
 * board's shape, and the rules are the sort that read as obviously right while being
 * wrong in exactly one state (a dispatch whose session does not exist yet). Pure, so
 * those states can be asserted without a dashboard.
 *
 * Every tone follows the same rule, "needs you", "unconfirmed" and "gone" included: a
 * column exists for every tone, and it is drawn only while it has a card in it. An empty
 * column leaves no placeholder, chip, or slim rail behind - horizontal room on the board is
 * scarce, and anything drawn for an empty column spends it on nothing.
 *
 * That holds during a drill-in too. An empty column was not on the board before the session
 * opened, so there is no width to animate it away from; and when the open session's own
 * column is empty (a drawer resident, or a session a filter hides), no rail is drawn and
 * the detail takes the board, carrying its own way back. See BoardView.
 */
export function boardColumnModes<Id extends string>(
  /**
   * The Board's columns by id, each with every session it draws: a tone column, or the Blocked
   * column (`FleetColumn`). A Needs you column holding a Blocked lane counts the lane's sessions
   * too, so it is drawn while either lane has a card and hidden only when both are empty.
   */
  columns: readonly { id: Id; sessions: readonly unknown[] }[],
  /** Provisioning tasks whose placeholders live in the Working column. */
  pending = 0,
): Map<Id, ColumnMode> {
  const out = new Map<Id, ColumnMode>();
  for (const c of columns) {
    if (c.sessions.length > 0) out.set(c.id, "sessions");
    else if (c.id === "working" && pending > 0) out.set(c.id, "sessions");
    else out.set(c.id, "hidden");
  }
  return out;
}

/**
 * The Backlog column's treatment, by the same rule as the tone columns: drawn while it has
 * cards, and not rendered at all when it has none.
 *
 * Hiding it costs no drop target. A Backlog card can only be dragged out of the Backlog
 * itself, so an empty Backlog has nothing that could be dropped into it, and a new task
 * arrives through the dispatch dialog, which brings the column straight back.
 */
export function backlogColumnMode(count: number): ColumnMode {
  return count > 0 ? "sessions" : "hidden";
}
