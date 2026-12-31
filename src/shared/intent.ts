import { hasOperatorHandoffHold, mapUnfencedGoalLines } from "./goal.ts";
import type { SessionGoal } from "./types.ts";
import {
  workflowRunIsOpen,
  type WorkflowEngine,
  type WorkflowHumanDecision,
  type WorkflowRun,
  type WorkflowRunIntentCurrency,
  type WorkflowRunIntentState,
  type WorkflowRunStatus,
  type WorkflowSteeringNote,
} from "./workflow.ts";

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

/**
 * Where a clicked change was made. Null on an unclicked change. Append-only. `remote`: an intent
 * card answered from a turn the operator typed through Remote Control (`remote_inbox_answer`).
 */
export const INTENT_SURFACES = ["desktop", "browser", "mctl", "remote"] as const;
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
  /** The conversation's open intent card, if any (phase 2). */
  proposal: SessionIntentProposalSummary | null;
  /** The task's stop-asking grant (phase 2). */
  stopAsking: IntentStopAsking;
  /** Each live workflow run of the conversation and the intent version it reviews (phase 3). */
  runs: SessionIntentRun[];
}

/** A live workflow run as the Intent tab shows it (contract C6, phase 3). */
export interface SessionIntentRun extends WorkflowRunIntentCurrency {
  runId: string;
  /** A V2 run reads the intent when a round starts, so there is never one to apply. Missing means `v1`. */
  engine?: WorkflowEngine;
  workflowName: string;
  status: WorkflowRunStatus;
  /** The repository the run reviews, for a conversation with more than one. */
  repoRoot: string | null;
  /** False for a run created before intents were frozen: it reads the live intent and never adopts. */
  frozen: boolean;
  /**
   * The run's intent state: `never_frozen` for a run created before intents were frozen, and
   * `unreadable` for one whose frozen intent cannot be read, which reviews nothing and adopts nothing.
   */
  intentState: WorkflowRunIntentState;
  /** How many later intents the operator applied to this run. */
  adoptions: number;
  /** The decisions on record in the run's intent snapshot, newest last, read-only. */
  decisions: WorkflowHumanDecision[];
}

/**
 * Whether a run reviews its conversation's current intent (phase 3). A run is behind when its
 * conversation has an intent and the run reviews an older version, or one with no version. Apply is
 * offered on a behind run that is live and froze its intent; the caller adds the preview flag.
 */
export function runIntentCurrency(
  run: Pick<WorkflowRun, "status" | "intent" | "intentState">,
  goal: Pick<SessionGoal, "objective" | "objectiveVersion"> | null,
): WorkflowRunIntentCurrency {
  const reviewingVersion = run.intent?.intentSource?.objectiveVersion ?? null;
  const liveVersion = goal?.objective?.trim() ? goal.objectiveVersion : null;
  const frozen = run.intentState === "frozen" && !!run.intent;
  const behind = frozen && liveVersion !== null && (reviewingVersion === null || reviewingVersion < liveVersion);
  return { reviewingVersion, liveVersion, behind, canApply: behind && workflowRunIsOpen(run.status) };
}

/** Why **Apply to this run** was refused (`POST /api/workflow-runs/:id/adopt-intent`). */
export const INTENT_ADOPT_ERRORS = {
  noRun: "no such workflow run",
  finished: "This run has finished, so it cannot adopt a new intent.",
  notFrozen: "This run was created before intents were frozen, so it reads the live intent and adopts nothing.",
  unreadable: "This run's frozen intent cannot be read, so it cannot adopt a new intent. Start a new run.",
  noConversation: "This run's conversation cannot be read right now, so its intent was not applied.",
  stale: "The intent changed since you opened it. Review the current version and try again.",
  current: "This run already reviews the current intent.",
  v2: "This session's workflow is a V2 workflow. It reads the intent when a round starts, so the change applies from the next round by itself.",
} as const;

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

/**
 * An intent's wording with its layout stripped: line endings unified, and spaces and tabs collapsed
 * and trimmed on every line outside a Markdown code example, with runs of blank lines folded to
 * none. The words, their order and the line they sit on are kept, so the handoff hold line
 * `Automatic handoff: operator only` still counts. Code examples keep their indentation.
 */
export function intentWording(text: string): string {
  const unfenced = mapUnfencedGoalLines(text.normalize("NFC").replace(/\r\n?/g, "\n"), (line) => line.replace(/[ \t]+/g, " ").trim());
  return unfenced.join("\n").replace(/\n{2,}/g, "\n").trim();
}

/**
 * Whether two intents say the same thing: a proposal that is this against the current intent changes
 * nothing, so it never needs an operator's decision (the no-op rule of the intent cards).
 */
export function sameIntentWording(a: string, b: string): boolean {
  return intentWording(a) === intentWording(b);
}

// ---- Proposals (phase 2: docs/plans/editable-intent/phase-2-proposal-cards.md) ----

/**
 * The one decision an intent card asks. Persisted in a review's decisions: never rename it, or an
 * open card reads back as an ordinary question.
 */
export const INTENT_PROPOSAL_DECISION = "decide-intent-proposal";
/** The card's two answers, as option ids. Persisted with the answer; append-only. */
export const INTENT_PROPOSAL_ACCEPT = "accept";
export const INTENT_PROPOSAL_KEEP = "keep";

/** How a card ended. Null while it is open. Persisted in `intent_proposals.outcome`; append-only. */
export const INTENT_PROPOSAL_OUTCOMES = ["accepted", "kept", "superseded"] as const;
export type IntentProposalOutcome = (typeof INTENT_PROPOSAL_OUTCOMES)[number];

/** The most alternative wordings one card carries, beside its own proposed text. */
export const INTENT_PROPOSAL_ALTERNATIVES_MAX = 3;

/** A later proposal that joined an open card: its wording, who proposed it and why. */
export interface IntentProposalAlternative {
  source: IntentProposalSource;
  text: string;
  instruction: string | null;
}

/**
 * The most entries a card stores in `alternatives`: the distinct wordings, plus at most one entry
 * that only records a session joining with wording the card already offers, so Keep still tells
 * the session (`distinctIntentAlternatives` hides it from the card).
 */
export const INTENT_PROPOSAL_STORED_ALTERNATIVES_MAX = INTENT_PROPOSAL_ALTERNATIVES_MAX + 1;

/** The alternatives a card shows: each wording once, and none that repeats its proposed text. */
export function distinctIntentAlternatives(proposed: string, alternatives: readonly IntentProposalAlternative[]): IntentProposalAlternative[] {
  const seen = new Set([proposed.trim()]);
  return alternatives.filter((a) => {
    const text = a.text.trim();
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

/** What an intent card shows (`ReviewItem.intentProposal`), hydrated from its stored proposal. */
export interface IntentProposalDetails {
  /** The model's sentence about the original proposal, or null if it gave none. The card then uses `describeIntentChange`. */
  summary?: string | null;
  /** Only queued or running comparisons are loading. Stale comparisons have no result. */
  summaryState?: "loading" | "stale";
  source: IntentProposalSource;
  /** The task the conversation belongs to, or null for a session with no task. */
  taskId: string | null;
  /** The intent version the card was filed against. An answer is refused once it moves. */
  objectiveVersion: number;
  /** The intent as it stands, read-only on the card. */
  currentIntent: string | null;
  /** What caused the card: the operator's message, or the session's reason. */
  instruction: string | null;
  /** The text the box starts with. */
  proposed: string;
  alternatives: IntentProposalAlternative[];
  /** The card offers "Stop asking about intent changes for this task". */
  canStopAsking: boolean;
  /** A V2 workflow reviews the conversation, so a change applies from its next round. */
  appliesNextRound?: boolean;
  outcome: IntentProposalOutcome | null;
  /** A Foreman card's blocking gaps (phase 4), shown above the two intents. Null on other cards. */
  gaps: string[] | null;
  /** What made Foreman file it (phase 4). Null on other cards. */
  mismatchTrigger: IntentMismatchTrigger | null;
}

/** The open card a session's Intent tab links to (contract C6). */
export interface SessionIntentProposalSummary {
  reviewId: string;
  source: IntentProposalSource;
  objectiveVersion: number;
  proposed: string;
  createdAt: number;
}

/** A task's stop-asking grant (`intent_standing_approvals`), as the Intent tab reads it. */
export interface IntentStopAsking {
  /** Null for a session with no task: the tab shows no switch. */
  taskId: string | null;
  enabled: boolean;
  grantedAt: number | null;
}

/** Whether a review is an intent card. Keys on the decision id, which is all a review carries. */
export function isIntentProposalReview(
  review: { kind: string; decisions?: ReadonlyArray<{ id: string }> | null },
): boolean {
  return review.kind === "input" && review.decisions?.[0]?.id === INTENT_PROPOSAL_DECISION;
}

/** The rationale prefix of a card's instruction kept as steering by the operator's Keep. */
export const INTENT_KEPT_RATIONALE = "Kept by you:";
/** The rationale prefix of an `unclear` instruction kept as steering under a stop-asking grant. */
export const INTENT_KEPT_AUTOMATICALLY_RATIONALE = "Kept automatically:";
/** The rationale prefix an accepted card writes on the Goal. */
export const INTENT_ACCEPTED_RATIONALE = "Accepted by you:";
/** The rationale prefix of a session's proposal applied under a stop-asking grant. */
export const INTENT_AUTO_APPROVED_RATIONALE = "Approved automatically:";
/** The rationale prefix of an instruction the classifier read as a replace that left the intent's wording as it was. */
export const INTENT_UNCHANGED_RATIONALE = "Intent unchanged:";

/**
 * The notice a session is sent when the operator keeps the current intent over the session's own
 * proposal (contract C4): the fixed lead, the version kept, and not to propose it again.
 */
export function intentKeptNotice(objectiveVersion: number): string {
  return `${INTENT_NOTICE_LEAD} The operator kept the current intent (version ${objectiveVersion}) instead of the change you proposed. Keep working to it, and do not propose that change again.`;
}

/** The card's title, so the inbox reads it as an intent card. */
export function intentProposalTitle(source: IntentProposalSource): string {
  if (source === "foreman") return "Foreman thinks this session's intent is out of date";
  return source === "session" ? "The session proposes a new intent" : "Change this session's intent?";
}

/**
 * The launch guidance a judged session receives while the preview is on (plan section 4b): when to
 * propose a change itself, and when to leave it to the classifier.
 */
export const INTENT_PROPOSAL_GUIDANCE = `## Proposing a change to your intent

Mission Control judges this session's work against its intent. Read it with \`get_intent\`. If the work shows the intent cannot or should not be met as written, call \`propose_intent_change\` with the whole revised intent and a one-line reason; the operator decides. Do not use it to restate the operator's own steering, which Mission Control already reconciles. Keep working while a proposal waits.`;

// ---- Foreman's mismatch card (phase 4: docs/plans/editable-intent/phase-4-foreman-mismatch.md) ----

/**
 * Why Foreman filed a mismatch card: its verifier judged the intent itself out of date (`stale`), or
 * its pre-PR repair attempts for the episode ran out and it would escalate (`budget_spent`).
 * Persisted in `intent_proposals.mismatch_trigger`; append-only.
 */
export const INTENT_MISMATCH_TRIGGERS = ["stale", "budget_spent"] as const;
export type IntentMismatchTrigger = (typeof INTENT_MISMATCH_TRIGGERS)[number];

/**
 * An intent episode's mismatch state, as `GET /api/sessions/:id/intent/mismatch` answers it.
 * `open`: an intent card of any source is open for the conversation. Otherwise `kept` when the
 * episode's Foreman card was answered Keep (or dismissed), `closed` when it ended another way, and
 * `none` when the episode has no Foreman card.
 */
export const INTENT_MISMATCH_STATES = ["none", "open", "kept", "closed"] as const;
export type IntentMismatchState = (typeof INTENT_MISMATCH_STATES)[number];

/** `GET /api/sessions/:id/intent/mismatch`: the Goal's current episode and its mismatch state. */
export interface IntentMismatchRead {
  episodeKey: string;
  state: IntentMismatchState;
  /** When the episode's Foreman card was answered or closed; null while `none` or `open`. */
  answeredAt: number | null;
}

/** The most Foreman's reason may hold. */
export const INTENT_MISMATCH_REASON_MAX = 2000;
/** The most gaps one mismatch card carries, and the most each may hold. */
export const INTENT_MISMATCH_GAPS_MAX = 10;
export const INTENT_MISMATCH_GAP_MAX = 1200;

/** The card's second button on a Foreman card. */
export const INTENT_MISMATCH_KEEP_LABEL = "Keep intent and send the gaps to the session";

/**
 * The notice a session is sent when the operator keeps the current intent on Foreman's mismatch
 * card (contract C4): the fixed lead, the version kept, and the gaps Foreman found, once. When a
 * session's own wording had joined the card, it is also told not to propose that change again, so
 * this is the one notice for the answer.
 */
export function intentKeptWithGapsNotice(objectiveVersion: number, gaps: readonly string[], sessionProposed: boolean): string {
  const list = gaps.length > 0
    ? gaps.map((gap, i) => `${i + 1}. ${gap}`).join("\n")
    : "Foreman reported no specific gaps. Re-read the intent and finish what it asks.";
  return [
    `${INTENT_NOTICE_LEAD} Foreman asked whether this session's intent was out of date, and the operator kept the current intent (version ${objectiveVersion}). Keep working to it.`
      + (sessionProposed ? " Do not propose the change you suggested again." : ""),
    `Foreman found these gaps between the work and the intent:\n${list}`,
    "Address them, then report completion and end the turn.",
  ].join("\n\n");
}
