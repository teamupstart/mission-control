import {
  dropsOperatorHandoffHold,
  revertableIntentChange,
  type IntentChangesRead,
  type IntentLedgerEntry,
  type SessionIntentChange,
} from "@shared/intent.ts";
import { loadSessionIntentChanges, recentUnclickedIntentChanges } from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";

/**
 * The fleet-wide **Intent changes** list (docs/plans/editable-intent, phase 5, decision D22): the
 * newest changes applied without the operator's click, other than `opening` seeds, across every
 * session. A plain dashboard read (contract C9): it writes nothing.
 *
 * Each row says which live session still holds its conversation, so the list can reveal that
 * session's Intent tab, and whether Revert is offered. Revert follows the Intent tab's rule
 * (contract C11) and the edit route's refusals: the row is its conversation's newest
 * text-changing row, unclicked, with a previous text, and reverting it would not lift the
 * operator's hold on automatic handoff. A row whose conversation no live session holds is never
 * revertable, since the edit route addresses a live session.
 */
export function readIntentChangesLedger(registry: Registry): IntentChangesRead {
  const rows = recentUnclickedIntentChanges();
  // A conversation is read once however many of its rows are listed.
  const revertableByKey = new Map<string, number | null>();
  const revertableIn = (noteKey: string, objective: string | null): number | null => {
    if (!revertableByKey.has(noteKey)) {
      const candidate = revertableIntentChange(loadSessionIntentChanges(noteKey));
      const liftsHold = !!candidate?.previousObjective && dropsOperatorHandoffHold(objective, candidate.previousObjective);
      revertableByKey.set(noteKey, candidate && !liftsHold ? candidate.id : null);
    }
    return revertableByKey.get(noteKey) ?? null;
  };
  const changes = rows.map((row): IntentLedgerEntry => {
    const live = liveSessionFor(registry, row);
    const goal = live ? registry.getGoal(live.id) : null;
    return {
      ...row,
      sessionName: live?.name ?? null,
      taskTitle: row.taskId ? registry.getTask(row.taskId)?.title ?? null : null,
      liveSessionId: live?.id ?? null,
      revertable: !!live && !!goal?.objective && revertableIn(row.noteKey, goal.objective) === row.id,
    };
  });
  return { changes };
}

/** The live session that still holds the row's conversation, or null. */
function liveSessionFor(registry: Registry, row: SessionIntentChange): { id: string; name: string } | null {
  if (!row.sessionId) return null;
  const session = registry.getSession(row.sessionId);
  if (!session || session.state === "exited" || noteKeyFor(session) !== row.noteKey) return null;
  return { id: session.id, name: session.name };
}
