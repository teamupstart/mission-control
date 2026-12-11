import { hasOperatorHandoffHold } from "./goal.ts";
import type { SessionGoal } from "./types.ts";
import type { WorkflowSteeringNote } from "./workflow.ts";

// The editable intent's shared names (docs/plans/editable-intent, contract C1). The intent is a
// Goal's `objective`; this module names who may change it, how each change is logged, and what the
// session is told. Browser-safe: the dashboard reads the same names the daemon writes.

/**
 * What changed an objective. Persisted in `session_intent_changes.origin`: append a new value,
 * never rename or reorder one, or a stored row reads back as a different cause.
 */
export const INTENT_CHANGE_ORIGINS = [
  "opening",
  "amend_auto",
  "replace_auto",
  "handoff_update",
  "operator_edit",
  "proposal_accepted",
  "proposal_auto_approved",
  "relayed_amendment",
  "carry_over",
  "revert",
  "stop_asking_granted",
  "stop_asking_revoked",
] as const;
export type IntentChangeOrigin = (typeof INTENT_CHANGE_ORIGINS)[number];

/** Where a proposal came from. Persisted beside the origin; append-only. */
export const INTENT_PROPOSAL_SOURCES = ["classifier", "session", "foreman", "relayed"] as const;
export type IntentProposalSource = (typeof INTENT_PROPOSAL_SOURCES)[number];

/** Who made a change: the operator, `mctl`, the classifier, a session, or the daemon itself. */
export type IntentActor = "human" | "mctl" | "classifier" | "daemon" | `session:${string}`;

/** Where a clicked change was made. Null on an unclicked change. Append-only. */
export const INTENT_SURFACES = ["desktop", "browser", "mctl"] as const;
export type IntentSurface = (typeof INTENT_SURFACES)[number];

/** The outcome of an intent notice, recorded once after the attempt. Append-only. */
export const INTENT_NOTICE_STATUSES = ["sent", "skipped"] as const;
export type IntentNoticeStatus = (typeof INTENT_NOTICE_STATUSES)[number];

/** Rows that change no text: a stop-asking grant or revoke, written from phase 2. */
const NO_TEXT_ORIGINS: ReadonlySet<IntentChangeOrigin> = new Set(["stop_asking_granted", "stop_asking_revoked"]);

/** One row of the change log, as the daemon stores and serves it. */
export interface SessionIntentChange {
  id: number;
  noteKey: string;
  sessionId: string | null;
  taskId: string | null;
  objectiveVersion: number;
  previousVersion: number;
  objective: string;
  /** Null for a conversation's first row: an `opening` or `carry_over` seed. */
  previousObjective: string | null;
  origin: IntentChangeOrigin;
  source: IntentProposalSource | null;
  actor: IntentActor;
  surface: IntentSurface | null;
  /** The operator's own edit, revert or card answer. */
  clicked: boolean;
  instruction: string | null;
  reviewId: string | null;
  revertedChangeId: number | null;
  notice: IntentNoticeStatus | null;
  createdAt: number;
}

/** The most rows a conversation's History returns, newest first. */
export const INTENT_HISTORY_LIMIT = 100;

/** `GET /api/sessions/:id/intent` (contract C6). Later phases only add fields. */
export interface SessionIntentRead {
  goal: SessionGoal;
  /** The conversation's change log, newest first, at most `INTENT_HISTORY_LIMIT` rows. */
  history: SessionIntentChange[];
  /** The conversation's first accepted instruction, verbatim. */
  opening: string | null;
  /** Instructions recorded as steering rather than as a change to the intent. */
  steering: WorkflowSteeringNote[];
}

export function isIntentActor(value: unknown): value is IntentActor {
  return typeof value === "string" && (
    value === "human" || value === "mctl" || value === "classifier" || value === "daemon" ||
    (value.startsWith("session:") && value.length > "session:".length)
  );
}

/** Whether a row changed the intent's text, as opposed to a stop-asking grant or revoke. */
export function changesIntentText(change: Pick<SessionIntentChange, "origin">): boolean {
  return !NO_TEXT_ORIGINS.has(change.origin);
}

/**
 * The one row History may offer to revert (contract C11), or null. `history` is newest first.
 * It is the conversation's newest text-changing row, when that row is unclicked and has a previous
 * text. A conversation's first row has none, so a seed is never offered.
 */
export function revertableIntentChange(history: readonly SessionIntentChange[]): SessionIntentChange | null {
  const newest = history.find(changesIntentText);
  return newest && !newest.clicked && newest.previousObjective !== null ? newest : null;
}

/** How History names each origin. */
export const INTENT_ORIGIN_LABEL: Record<IntentChangeOrigin, string> = {
  opening: "Opening request",
  amend_auto: "Amended by the classifier",
  replace_auto: "Replaced by the classifier",
  handoff_update: "Handoff restriction",
  operator_edit: "Your edit",
  proposal_accepted: "Proposal accepted",
  proposal_auto_approved: "Proposal approved automatically",
  relayed_amendment: "Relayed amendment",
  carry_over: "Carried over",
  revert: "Reverted",
  stop_asking_granted: "Stop asking turned on",
  stop_asking_revoked: "Stop asking turned off",
};

/** The rationale prefix an operator's edit writes on the Goal. */
export const INTENT_EDITED_RATIONALE = "Edited by you:";
/** The rationale prefix of an instruction still waiting to be classified when an edit lands. */
export const INTENT_SUPERSEDED_RATIONALE = "Superseded by your edit:";
/** The rationale prefix a revert writes on the Goal. */
export const INTENT_REVERTED_RATIONALE = "Reverted by you:";
/**
 * The rationale prefix of a carried-over conversation's first instruction when it is the task's
 * own dispatched prompt (phase 5): recorded as steering, because the carried intent is newer.
 */
export const INTENT_CARRIED_OVER_RATIONALE = "Carried over:";

/** The most rows `GET /api/intent-changes` returns, newest first (plan section 1). */
export const INTENT_LEDGER_LIMIT = 100;

/**
 * One row of the fleet-wide **Intent changes** list (phase 5): a change applied without the
 * operator's click, with what the list needs to name its session and to offer Revert.
 */
export interface IntentLedgerEntry extends SessionIntentChange {
  /** The live session's name, or null when no live session holds this conversation now. */
  sessionName: string | null;
  /** The task's title when the row names a task that still exists. */
  taskTitle: string | null;
  /** The session id to reveal the Intent tab of, when a live session still holds this conversation. */
  liveSessionId: string | null;
  /** Its session is live and contract C11 holds: the newest text-changing, unclicked row with a previous text. */
  revertable: boolean;
}

/** `GET /api/intent-changes`: unclicked rows other than `opening` seeds, newest first. */
export interface IntentChangesRead {
  changes: IntentLedgerEntry[];
}

/** The id prefix of a queued intent notice: the outbox's mark that the daemon wrote it. */
export const INTENT_NOTICE_TURN_PREFIX = "intent-notice:";

/** The fixed first line of every intent notice, so a session and a reader both know its author. */
export const INTENT_NOTICE_LEAD = "Intent notice from Mission Control.";

/**
 * The notice a session is sent when its intent changes (contract C4): the fixed lead, the
 * version, and the whole intent. Neutral about who changed it, because the carry-over seed
 * (phase 5) sends the same text.
 */
export function intentChangedNotice(objectiveVersion: number, objective: string): string {
  return `${INTENT_NOTICE_LEAD} This session's intent changed. Version ${objectiveVersion} is now the intent your work is judged against; follow it from here.\n\n${objective}`;
}

/**
 * Whether saving `next` would lift the operator's handoff hold that `current` carries: the line
 * `Automatic handoff: operator only`. The editor warns before that happens (phase 2's card reuses it).
 */
export function dropsOperatorHandoffHold(current: string | null, next: string): boolean {
  return hasOperatorHandoffHold(current) && !hasOperatorHandoffHold(next);
}
