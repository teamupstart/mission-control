import { createContext, useContext } from "react";
import type { Session } from "@shared/types.ts";
import type { WorkflowBindingSummary, WorkflowRunSummary } from "@shared/workflow.ts";
import { workflowRunIsOpen } from "@shared/workflow.ts";
import { workflowUnstartedCauseText } from "@shared/workflow-unstarted.ts";
import {
  UNSTARTED_HELD_TEXT,
  unstartedCountdownText,
  unstartedCountingDown,
  type UnstartedStallFacts,
} from "./workflow-unstarted.ts";
import type { Tone } from "./format.ts";

/**
 * The sessions a still-open workflow run owns the next turn of.
 *
 * A session bound to a live run sits at `idle` for most of that run's life: it finished its
 * turn, and the workflow is off running checks, judges and reviewers before it sends the next
 * repair round. `stateDisplay` says `idle` and is RIGHT - the agent really is doing nothing.
 * What that reading cannot say is that nobody may give it anything to do, because held-ness is
 * not a property of the session at all. It is a JOIN: a `WorkflowRunSummary` whose `sessionId`
 * is this session and whose status has not reached a terminal one.
 *
 * So this is the one place the join is spelled, and every surface that cares reads it here
 * rather than re-deriving it. `workflowRunIsOpen` rather than a status list of our own, because
 * `WORKFLOW_RUN_STATUSES` is append-only: a fourth terminal status added there has to reach
 * this predicate at the same moment it reaches every other reader.
 *
 * Takes the map App already folds for the tile (`workflowRunsBySession`) rather than the raw
 * summaries, so a session's runs are resolved once per fleet change instead of once per consumer.
 *
 * ANY open run holds the session, which is what makes this read the list rather than one run.
 * A multi-repo task's session carries one run per repository it changed; reading only the
 * newest would report a session as free to take work while another repository's review was
 * still mid-repair on the very same pane.
 */
export function heldSessionIds(
  runsBySession: ReadonlyMap<string, readonly WorkflowRunSummary[]> | null | undefined,
): ReadonlySet<string> {
  const held = new Set<string>();
  if (!runsBySession) return held;
  for (const [sessionId, runs] of runsBySession) {
    if (runs.some((run) => workflowRunIsOpen(run.status))) held.add(sessionId);
  }
  return held;
}

// Declared beside the fleet ordering that defaults to it (`@shared/inbox/columns.ts`).
export { NO_HELD_SESSIONS } from "@shared/inbox/columns.ts";

/**
 * The one of a session's runs that a one-run surface should speak about.
 *
 * Three surfaces genuinely want one: the board tile's ladder, the console's Workflows tab and
 * the retro offer each render or reason about a single review, and for a multi-repo task's
 * session the most recently updated one is the review something is happening in.
 *
 * Derived here rather than folded into a second App-level map, so the list and the single run
 * cannot disagree about a session - the failure mode a parallel map invites is a card drawing
 * two chips while the tag beside them reads off a third run nobody can see.
 */
export function newestSessionRun(
  runs: readonly WorkflowRunSummary[] | null | undefined,
): WorkflowRunSummary | null {
  if (!runs || runs.length === 0) return null;
  return runs.reduce((best, run) => (run.updatedAt > best.updatedAt ? run : best));
}

/**
 * The run actually holding this session's next turn, or null when nothing is.
 *
 * This is what a fleet surface (Board tile or rail row) uses to draw its held
 * mark AND to name it, and it is the SAME sentence `heldSessionIds` spells over the map -
 * stated once here so the two cannot drift, which is also why both read every run rather than
 * one. Scoped to the `idle` tone to match `orderSessions`: a held session that has stopped to
 * ask a question belongs to "needs you", and a held mark there would argue with the column it
 * sits in.
 *
 * An OPEN run, and never merely the newest. On a multi-repo session those come apart: a run
 * queued behind a sibling's turn stops advancing its `updatedAt` by design, so a sibling that
 * COMPLETED afterwards is the newer row - and a tooltip reading the newest would name a
 * finished review as the thing holding the session, while the review that really holds it went
 * unnamed. The mark and its sentence have to come from the same run or the card is arguing
 * with itself.
 *
 * List order decides between several open runs, which is repository order with the session's
 * own first. Stable, so the sentence does not flip between renders as sibling runs update.
 */
export function heldByRun(
  runs: readonly WorkflowRunSummary[] | null | undefined,
  tone: Tone,
): WorkflowRunSummary | null {
  if (runs == null || tone !== "idle") return null;
  return runs.find((run) => workflowRunIsOpen(run.status)) ?? null;
}

/** Whether an open run owns this session's next turn. The predicate half of `heldByRun`. */
export function sessionIsHeld(
  runs: readonly WorkflowRunSummary[] | null | undefined,
  tone: Tone,
): boolean {
  return heldByRun(runs, tone) !== null;
}

/**
 * Whether a session surface may still offer to bind a workflow to it.
 *
 * The run half of the same join, read the other way round. A session is bindable when no run
 * OWNS it right now - which is not the same question as "has this session ever had a run", and
 * the difference was a dead end: the `＋ workflow` chip asked the second question, so a session
 * whose review had finished hid the chip forever and could never be reviewed again from the
 * Board tile or Console detail header.
 *
 * The run it was bound to is still worth drawing after it ends - `WorkflowChip` says "Approved"
 * or "Preview cancelled" off the very same summary - so a terminal run shows BOTH: the outcome
 * chip as history, this chip as the next move. That pairing is why the fix lives here and not in
 * `workflowRunBySession`, which deliberately keeps the newest run per session, terminal ones
 * included, and which several display surfaces read for exactly that reason: the outcome chip,
 * the board tile's ladder, and the console's Workflows tab. Narrowing that map would delete the
 * history to fix the affordance. Narrowing it here fixes the affordance and keeps the history.
 *
 * `workflowRunIsOpen` rather than a terminal-status list of our own, for the reason
 * `heldSessionIds` gives: `WORKFLOW_RUN_STATUSES` is append-only.
 *
 * Every run, not the newest: a multi-repo task's session is not bindable while ANY of its
 * repositories is still under review, and the newest run finishing first is the ordinary case
 * rather than an unusual one.
 */
export function sessionCanBindWorkflow(
  runs: readonly WorkflowRunSummary[] | null | undefined,
): boolean {
  return runs == null || !runs.some((run) => workflowRunIsOpen(run.status));
}

/**
 * The active binding each session is ARMED with: its own repository's, never a sibling's.
 *
 * A multi-repo task's session owns one active binding per repository it is reviewing, and
 * only one of them answers the question this chip asks. The chip names what the conversation
 * is armed with and its click opens the dialog ON that binding, so handing it an attached
 * repository's would name a repository the session is not standing in, and would open a
 * binding the dialog then refuses to reattach - it compares the session's own cwd and root.
 *
 * "Own" is `repoRoot` matching the session's, or absent - the shape every binding written
 * before per-repo runs has, and every single-repo binding still. Newest-wins stays the
 * tiebreak within the session's own repository, which is the whole of the old rule.
 */
export function ownBindingBySession(
  bindings: readonly WorkflowBindingSummary[],
  sessionRepoRoots: ReadonlyMap<string, string | null>,
): ReadonlyMap<string, WorkflowBindingSummary> {
  const own = (binding: WorkflowBindingSummary): boolean =>
    !binding.repoRoot || binding.repoRoot === sessionRepoRoots.get(binding.sessionId ?? "");
  const bySession = new Map<string, WorkflowBindingSummary>();
  for (const binding of bindings) {
    if (!binding.sessionId || binding.state !== "active") continue;
    const current = bySession.get(binding.sessionId);
    if (current && own(current) && !own(binding)) continue;
    if (!current || (own(binding) && !own(current)) || binding.updatedAt > current.updatedAt) {
      bySession.set(binding.sessionId, binding);
    }
  }
  return bySession;
}

/**
 * What the bind chip's tooltip says, for the binding a session is armed with or for none.
 *
 * Here rather than in the two components that draw the chip, because it was written twice and
 * both copies said the same wrong thing: that the workflow "runs when this session's work is
 * complete" whatever the binding's trigger. That is only true of `foreman_complete`. A `manual`
 * binding - the dialog's own default, and an option every operator can pick - runs nothing at
 * completion and waits for an explicit submit, so the sentence promised an automatic review
 * that was never coming. One copy is the only way two surfaces cannot drift apart again.
 *
 * Switched on the trigger rather than defaulted, so a third member of the append-only
 * `WORKFLOW_TRIGGER_MODES` has to be given words here instead of silently inheriting a claim
 * that may not hold for it.
 */
export function workflowBindChipTitle(
  binding: Pick<WorkflowBindingSummary, "workflowName" | "workflowVersion" | "triggerMode" | "waiting"> | null | undefined,
): string {
  if (!binding) return "Bind a published workflow version";
  const armed = `${binding.workflowName} v${binding.workflowVersion}`;
  // A V2 binding says itself what it waits for.
  if (binding.waiting) return `${armed}. ${binding.waiting.text} Click to change it`;
  switch (binding.triggerMode) {
    case "foreman_complete":
      return `${armed} runs when this session's work is complete - click to change it`;
    case "manual":
      return `${armed} is armed and waits for you to submit it - click to change it`;
  }
}

/**
 * Why a Foreman-complete binding is stuck, or null when it is not.
 *
 * A `foreman_complete` binding gets its run only from Foreman's claim, and Foreman claims only
 * against a resolved intent (`resolvedSessionIntent`, `decidePromptedWrapup` step 8). So a
 * session whose work cycle has finished while its latest instruction is still unresolved is a
 * dead end nobody could see: the chip kept promising a review at completion, completion had
 * happened, and no review was coming. This names that state, for the bind chip and the bind
 * dialog to read from one place.
 *
 * Every conjunct is read off fields every card already carries, so nothing is added to the
 * wire. A completed, inactive cycle with an unresolved goal means Foreman skipped that
 * generation: consuming one needs a resolved intent at the same tick, and any later prompt
 * opens a new active cycle before it can be captured. The unresolved reading is the one
 * `GoalLine` draws its paused state from, so the chip and the Goal line cannot disagree.
 *
 * A missing `workCycle` is "no lifecycle activity persisted", which per its contract fails
 * closed: no stall is claimed for a cycle nobody has seen complete.
 *
 * This is the dialog's sentence. The chip's tooltip is `workflowCompletionStall`, which adds the
 * click it invites; inside the dialog that click has already happened.
 */
export function workflowCompletionStallReason(
  session: Pick<Session, "goal" | "workCycle">,
  binding:
    | (Pick<WorkflowBindingSummary, "workflowName" | "workflowVersion" | "triggerMode" | "state" | "waiting"> & { id?: string })
    | null
    | undefined,
  runs: readonly WorkflowRunSummary[] | null | undefined,
  /**
   * The daemon's unstarted-workflow facts for this session (`foreman-workflow-auto-submit`), or
   * null. When present they name the cause, for every cause the net covers; without them only the
   * unresolved-goal case below can be read off the card.
   */
  unstarted:
    | (Pick<UnstartedStallFacts, "bindingId" | "workflowName" | "workflowVersion" | "cause">
      & Partial<Pick<UnstartedStallFacts, "mode" | "dueAt" | "heldAt">>)
    | null = null,
  /** The clock the countdown sentence reads. */
  now: number = Date.now(),
): string | null {
  if (!binding || binding.triggerMode !== "foreman_complete" || binding.state !== "active") return null;
  // Foreman doesn't start V2's reviews, so nothing it is held up by holds this one up.
  if (binding.waiting !== undefined) return null;
  if (runs?.some((run) => workflowRunIsOpen(run.status))) return null;
  if (unstarted && (binding.id === undefined || binding.id === unstarted.bindingId)) {
    const reason = `${unstarted.workflowName} v${unstarted.workflowVersion} has not started: `
      + `${workflowUnstartedCauseText(unstarted.cause)}.`;
    // The same sentence the inbox row draws: the countdown to Foreman's own start, or the Hold.
    const timing = { mode: unstarted.mode ?? "notice", dueAt: unstarted.dueAt ?? null, heldAt: unstarted.heldAt ?? null };
    if (timing.heldAt !== null) return `${reason} ${UNSTARTED_HELD_TEXT}.`;
    if (unstartedCountingDown(timing) && timing.dueAt !== null) return `${reason} ${unstartedCountdownText(timing.dueAt, now)}.`;
    return reason;
  }
  const goal = session.goal;
  if (!goal) return null;
  const unresolved = (goal.resolvedPromptRevision ?? 0) < (goal.promptRevision ?? 0)
    || goal.relationship === "unclear";
  if (!unresolved) return null;
  const cycle = session.workCycle;
  if (!cycle || cycle.generation < 1 || cycle.active || cycle.completedAt === null) return null;
  return `${binding.workflowName} v${binding.workflowVersion} is waiting on this session's goal: `
    + "Foreman cannot call the work complete while the latest instruction is unresolved.";
}

/** The bind chip's tooltip for a stalled binding, or null when it is not stalled. */
export function workflowCompletionStall(
  ...args: Parameters<typeof workflowCompletionStallReason>
): string | null {
  const reason = workflowCompletionStallReason(...args);
  return reason && `${reason} Click for ways to proceed.`;
}

/**
 * `heldSessionIds` as App folds it, for a control deep in a session placement that needs to
 * know without every placement threading it down: the Pause menu's Hibernate row, which the
 * route refuses while a run is open (`HIBERNATE_OPEN_RUN_REFUSAL`).
 */
export const HeldSessionsContext = createContext<ReadonlySet<string>>(new Set());

export function useHeldSessions(): ReadonlySet<string> {
  return useContext(HeldSessionsContext);
}
