// Workflows V2's closed lists (docs/plans/workflows-v2/phased-plan.md, section 5.2).
//
// `test/workflow-v2-lists.test.ts` holds every one of them, so adding an entry is a deliberate
// change. All are stored in SQLite: append only, and never rename an entry.

export const V2_RUN_STATES = ["working", "judging", "step", "asking", "finished", "stopped"] as const;
export type V2RunState = (typeof V2_RUN_STATES)[number];

export const V2_RUN_RESULTS = ["passed", "passed_with_notes", "accepted", "not_reviewed"] as const;
export type V2RunResult = (typeof V2_RUN_RESULTS)[number];

export const V2_CARD_KINDS = [
  "rounds_used_up", "judge_limit", "no_judge", "command_cant_run", "no_pull_request",
] as const;
export type V2CardKind = (typeof V2_CARD_KINDS)[number];

export const V2_MESSAGE_KINDS = [
  "findings", "reminder", "continue", "instructions", "step", "step_reminder",
] as const;
export type V2MessageKind = (typeof V2_MESSAGE_KINDS)[number];

/** One entry for each row of the plan's section 5. */
export const V2_TIMED_WAITS = [
  "session_work",
  "session_question",
  "session_wait",
  "session_blocker",
  "failed_turn",
  "conversation_too_long",
  "copy",
  "command",
  "judge",
  "message",
  "step",
  "github",
  "no_session",
  "card",
] as const;

/** The plan's four waits that no timer ends. */
export const V2_UNTIMED_WAITS = [
  "manual_start",
  "preview_delivery",
  "session_paused",
  "session_unseen",
] as const;

export const V2_WAITS = [...V2_TIMED_WAITS, ...V2_UNTIMED_WAITS] as const;
export type V2Wait = (typeof V2_WAITS)[number];

/** Who started a round. */
export const V2_ROUND_STARTERS = ["session", "operator", "mission_control"] as const;
export type V2RoundStarter = (typeof V2_ROUND_STARTERS)[number];
export const isRoundStarter = (by: string): by is V2RoundStarter => (V2_ROUND_STARTERS as readonly string[]).includes(by);

/** The kinds of member a stage holds, and what a member's row can say. */
export const V2_MEMBER_KINDS = ["judge", "command", "step"] as const;
export type V2MemberKind = (typeof V2_MEMBER_KINDS)[number];

export const V2_RESULT_STATES = ["running", "retry", "asking", "done"] as const;
export type V2ResultState = (typeof V2_RESULT_STATES)[number];

export const V2_RESULT_OUTCOMES = ["passed", "failed", "skipped"] as const;
export type V2ResultOutcome = (typeof V2_RESULT_OUTCOMES)[number];

/**
 * Where a message stands. `sending` is written before anything is typed, so a restart in the middle
 * finds it and calls it `unsure`: it may or may not have arrived.
 */
export const V2_MESSAGE_STATES = ["waiting", "sending", "sent", "unsure", "preview"] as const;
export type V2MessageState = (typeof V2_MESSAGE_STATES)[number];

export const V2_EVIDENCE_KINDS = ["image", "text", "command"] as const;
export type V2EvidenceKind = (typeof V2_EVIDENCE_KINDS)[number];

export function v2RunIsOpen(state: V2RunState): boolean {
  return state !== "finished" && state !== "stopped";
}

/** You asked a finished run's session for its pull request again. The run stays finished. */
export function askedAfterEnd(run: { state: V2RunState; endedAt: number | null }, message: { kind: V2MessageKind; createdAt: number }): boolean {
  return message.kind === "step" && run.state === "finished" && run.endedAt !== null && message.createdAt >= run.endedAt;
}

/** V2 binding and run ids carry their engine, so a link alone says which page it opens. */
export const V2_ID_PREFIX = "v2-";

export function isWorkflowV2Id(id: string): boolean {
  return id.startsWith(V2_ID_PREFIX);
}
