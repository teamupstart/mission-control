import { goalLine } from "@shared/goal.ts";
import {
  INTENT_EDITED_RATIONALE,
  INTENT_REVERTED_RATIONALE,
  INTENT_SUPERSEDED_RATIONALE,
  dropsOperatorHandoffHold,
  intentChangedNotice,
  revertableIntentChange,
  type IntentNoticeStatus,
  type IntentSurface,
  type SessionIntentChange,
} from "@shared/intent.ts";
import { INTENT_MAX, type IntentEdit } from "@shared/protocol.ts";
import type { SessionGoal } from "@shared/types.ts";
import type { WorkflowSteeringNote } from "@shared/workflow.ts";
import { inSessionGoalTransaction, loadOpenIntentProposal, loadSessionIntentChanges } from "../db.ts";
import { waitingHandoffChange, waitingInstructions } from "../goal/waiting.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { clampPrompt } from "../util/prompt-text.ts";
import { sendIntentNotice } from "./notice.ts";
import { intentProposalSupersession } from "./proposals.ts";

/**
 * The operator's direct edit of a session's intent, and its revert (docs/plans/editable-intent,
 * plan section 2). The one edit path: the dashboard's `PUT /api/sessions/:id/intent` and `mctl`'s
 * `POST /dispatch/tasks/:taskId/intent` both call `editIntent`, each naming its actor and surface.
 *
 * An edit is a clicked change: it writes through `Registry.prepareIntentChange` with the
 * operator-confirmed fields, then sends the session an intent notice. Instructions still waiting to
 * be classified become steering notes, superseded by the edit, through the list writer the accept
 * route uses. `promptRevision` and `openingPrompt` are left as they were.
 */

/** Who is editing: the operator from the dashboard, or `mctl` through its door. */
export interface IntentEditor {
  actor: "human" | "mctl";
  surface: IntentSurface;
}

export type IntentEditResult =
  | { ok: true; goal: SessionGoal; change: SessionIntentChange | null; notice: IntentNoticeStatus }
  | { ok: false; status: 400 | 404 | 409; error: string; goal?: SessionGoal };

export const INTENT_EDIT_ERRORS = {
  noSession: "no such session",
  noObjective: "This session has no intent to edit yet.",
  stale: "The intent changed since you opened it. Review the current version and try again.",
  handoffPending: "The operator's handoff instruction is still being reconciled.",
  empty: "The intent cannot be empty.",
  unchanged: "The intent is unchanged.",
  tooLong: `The intent can be at most ${INTENT_MAX} characters.`,
  notRevertable: "That change can no longer be reverted.",
  revertLiftsHold:
    "Reverting that change would lift the operator's hold on automatic handoff. Edit the intent instead.",
} as const;

export function editIntent(
  registry: Registry,
  sessionId: string,
  input: IntentEdit,
  by: IntentEditor,
  now = Date.now(),
): IntentEditResult {
  const session = registry.getSession(sessionId);
  if (!session) return { ok: false, status: 404, error: INTENT_EDIT_ERRORS.noSession };
  const goal = registry.getGoal(sessionId);
  if (!goal?.objective?.trim()) return { ok: false, status: 409, error: INTENT_EDIT_ERRORS.noObjective };
  if (input.expectedObjectiveVersion !== goal.objectiveVersion) {
    return { ok: false, status: 409, error: INTENT_EDIT_ERRORS.stale, goal };
  }
  const waiting = waitingInstructions(goal);
  if (waitingHandoffChange(goal, waiting)) return { ok: false, status: 409, error: INTENT_EDIT_ERRORS.handoffPending, goal };

  let objective: string;
  let reverted: SessionIntentChange | null = null;
  if ("revertChangeId" in input) {
    reverted = revertableIntentChange(loadSessionIntentChanges(noteKeyFor(session)));
    if (!reverted || reverted.id !== input.revertChangeId || reverted.previousObjective === null) {
      return { ok: false, status: 409, error: INTENT_EDIT_ERRORS.notRevertable, goal };
    }
    // Revert has no confirmation step, so it never lifts the hold the Edit box would warn about:
    // the operator's "Automatic handoff: operator only" line comes back only through an edit.
    if (dropsOperatorHandoffHold(goal.objective, reverted.previousObjective)) {
      return { ok: false, status: 409, error: INTENT_EDIT_ERRORS.revertLiftsHold, goal };
    }
    objective = reverted.previousObjective;
  } else {
    objective = input.objective.trim();
    if (!objective) return { ok: false, status: 400, error: INTENT_EDIT_ERRORS.empty };
    if (objective.length > INTENT_MAX) return { ok: false, status: 400, error: INTENT_EDIT_ERRORS.tooLong };
  }
  if (objective === goal.objective) return { ok: false, status: 400, error: INTENT_EDIT_ERRORS.unchanged };

  const version = goal.objectiveVersion + 1;
  const rationale = reverted
    ? `${INTENT_REVERTED_RATIONALE} version ${version} restores the intent from before version ${reverted.objectiveVersion}.`
    : `${INTENT_EDITED_RATIONALE} version ${version} replaces version ${goal.objectiveVersion}.`;
  const steering: WorkflowSteeringNote[] = waiting.map((p) => ({
    revision: p.revision,
    instruction: p.prompt?.trim() ? clampPrompt(p.prompt.trim()) : "(not captured)",
    relationship: "steer",
    rationale: `${INTENT_SUPERSEDED_RATIONALE} recorded as steering under version ${version}.`,
    timestamp: now,
  }));
  const prepared = registry.prepareIntentChange(sessionId, {
    patch: {
      objective,
      text: goalLine(objective),
      source: "model",
      relationship: "replace",
      rationale,
      objectiveVersion: version,
      resolvedPromptRevision: goal.promptRevision,
      pendingPrompts: [],
      // The verdict the edit supersedes was the only thing these described.
      contextPolicy: null,
      contextPending: null,
    },
    origin: reverted ? "revert" : "operator_edit",
    actor: by.actor,
    surface: by.surface,
    clicked: true,
    operatorConfirmed: true,
    ...(reverted ? { revertedChangeId: reverted.id } : {}),
    ...(steering.length ? { steering } : {}),
  }, now);
  if (!prepared) return { ok: false, status: 404, error: INTENT_EDIT_ERRORS.noSession };
  // An open intent card for this conversation is closed as superseded by the edit, in its
  // transaction (phase 2). A session whose wording had joined it is sent nothing more: the
  // intent notice below already tells it the new intent.
  const open = loadOpenIntentProposal(noteKeyFor(session));
  const closing = open ? intentProposalSupersession(registry, open) : null;
  const written: { change: SessionIntentChange | null } = { change: null };
  inSessionGoalTransaction(() => {
    written.change = prepared.persist();
    closing?.persist();
  });
  const { change } = written;
  prepared.publish();
  closing?.publish();
  // After the commit, like every daemon turn: the notice reports a change that already happened.
  // The caller gets the outcome too, so the operator learns when the session was not told.
  const notice = sendIntentNotice(sessionId, intentChangedNotice(version, objective), change?.id);
  return { ok: true, goal: prepared.goal, change, notice };
}
