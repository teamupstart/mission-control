// The unstarted-workflow safety net: one answer to "is this bound session's Foreman Complete
// workflow waiting to start after finished work, and why", for the daemon's stall emission, the
// inbox's Stuck row and the console bind chip.
//
// Browser-safe: no `node:` import may reach this module. The daemon reads the live inputs (the
// registry session, the queue row, the binding and its runs, Foreman's authority) and hands them
// in; this module only decides what they mean. See
// docs/plans/foreman-unstarted-workflow-safety-net/plan.md, section 5.2.

import { z } from "zod";
import { hasBlocker, isAwaiting } from "./session.ts";
import type {
  PromptedCompletionDecision,
  PromptedRecoveryState,
  Session,
  SessionGoal,
} from "./types.ts";

/**
 * Why a bound workflow has not started. Persisted inside the auto-submit record, so the names are
 * stable: a later phase may add a cause, never rename one.
 *
 * - `artifact_only`: the completed diff held only review artifacts, so Foreman retired it.
 * - `human_ended`: a legacy chat retire that predates the binding counting as a Workflow.
 * - `stale_signal`: Foreman never judged it because the session sent no recent signal.
 * - `unresolved_intent`: the latest instruction is unresolved or unclear.
 * - `operator_hold`: the Goal reserves the handoff ("do not open a PR").
 * - `held`: Foreman's verifier held the work, and its gaps were relayed.
 * - `unknown_skip`: nothing above, but Foreman has not judged it for a whole quiet window.
 */
export const WORKFLOW_UNSTARTED_CAUSES = [
  "artifact_only",
  "human_ended",
  "stale_signal",
  "unresolved_intent",
  "operator_hold",
  "held",
  "unknown_skip",
] as const;
export type WorkflowUnstartedCause = (typeof WORKFLOW_UNSTARTED_CAUSES)[number];

/** `auto` may be submitted by Foreman after its countdown; `notice` only by the operator. */
export type WorkflowUnstartedMode = "auto" | "notice";

/** The causes Foreman never submits on its own, whatever the authority. */
const NOTICE_ONLY_CAUSES: ReadonlySet<WorkflowUnstartedCause> = new Set(["unresolved_intent", "operator_hold"]);

/**
 * The auto-mode causes whose precondition is the shepherd's `workflow_unstarted` continuation.
 * Cause `held` has its own precondition, the first held-gap relay, and is not sent a continuation.
 */
export const UNSTARTED_CONTINUATION_CAUSES: ReadonlySet<WorkflowUnstartedCause> = new Set([
  "artifact_only",
  "human_ended",
  "stale_signal",
  "unknown_skip",
]);

/** The states of the daemon's auto-submit record (`foreman_queues.workflow_auto_submit`). */
export const WORKFLOW_AUTO_SUBMIT_STATES = ["armed", "submitting", "submitted", "held", "refused"] as const;
export type WorkflowAutoSubmitState = (typeof WORKFLOW_AUTO_SUBMIT_STATES)[number];

/** A refusal is bounded text: it is persisted and drawn on the inbox row. */
export const WORKFLOW_AUTO_SUBMIT_REFUSAL_MAX = 300;
/** A refusal's code is the submit path's stable reason slug, such as `intent_proposal_open`. */
export const WORKFLOW_AUTO_SUBMIT_REFUSAL_CODE_MAX = 80;

/**
 * The daemon's record of one unstarted episode. Written only by the daemon. A submit writes
 * `submitting`, then `submitted` or `refused`, in one transaction with the completion decision it
 * settles. Delivering the precondition (the continuation, or the first held-gap relay) writes
 * `armed` with `armedAt` and `dueAt`; the operator's **Hold** writes `held` with `heldAt`, and a
 * later submit carries `heldAt` through `submitting` and `refused`, so the Hold outlives a refusal.
 */
export const WorkflowAutoSubmitRecordSchema = z.object({
  bindingId: z.string().min(1).max(200),
  workflowVersionId: z.string().min(1).max(200),
  episodeKey: z.string().min(1).max(200),
  generation: z.number().int().positive(),
  cause: z.enum(WORKFLOW_UNSTARTED_CAUSES),
  armedAt: z.number().nullable(),
  dueAt: z.number().nullable(),
  heldAt: z.number().nullable(),
  state: z.enum(WORKFLOW_AUTO_SUBMIT_STATES),
  runId: z.string().max(200).nullable(),
  /** The refusal's message, drawn as written on the row. */
  refusal: z.string().max(WORKFLOW_AUTO_SUBMIT_REFUSAL_MAX).nullable(),
  /** The refusal's stable code, kept apart from its message. A record written before it reads null. */
  refusalCode: z.string().max(WORKFLOW_AUTO_SUBMIT_REFUSAL_CODE_MAX).nullable().default(null),
});
export type WorkflowAutoSubmitRecord = z.infer<typeof WorkflowAutoSubmitRecordSchema>;

/**
 * Read a stored record leniently: anything this build cannot read is no record at all. The
 * record only ever adds a reason to show or skip a row; it never authorizes an action on its own,
 * because every submit re-classifies from live state first.
 */
export function parseWorkflowAutoSubmitRecord(raw: string | null | undefined): WorkflowAutoSubmitRecord | null {
  if (!raw) return null;
  try {
    const parsed = WorkflowAutoSubmitRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What a submit names, so a stale click cannot start a run for a different episode. */
export const WorkflowUnstartedExpectedSchema = z.object({
  bindingId: z.string().min(1).max(200),
  workflowVersionId: z.string().min(1).max(200),
  episodeKey: z.string().min(1).max(200),
  generation: z.number().int().positive(),
}).strict();
export type WorkflowUnstartedExpected = z.infer<typeof WorkflowUnstartedExpectedSchema>;

const EXPECTED_FIELDS = Object.keys(WorkflowUnstartedExpectedSchema.shape) as (keyof WorkflowUnstartedExpected)[];

/**
 * Whether a classification or a stored record names exactly the binding, version, intent episode
 * and work generation a request expected. The one owner of that rule: it compares every field of
 * `WorkflowUnstartedExpectedSchema`, so a field added there is compared everywhere at once, and a
 * stale click can never start a run for another episode.
 */
export function matchesUnstartedExpected(
  subject: WorkflowUnstartedExpected,
  expected: WorkflowUnstartedExpected,
): boolean {
  return EXPECTED_FIELDS.every((field) => subject[field] === expected[field]);
}

/**
 * The stored record when it is about exactly this binding, version, intent episode and work
 * generation, or null. A record a replaced binding left on the conversation is no record for the
 * binding that replaced it, so it can neither hide nor arm that binding's row.
 */
export function recordFor(
  record: WorkflowAutoSubmitRecord | null,
  identity: WorkflowUnstartedExpected,
): WorkflowAutoSubmitRecord | null {
  return record && matchesUnstartedExpected(record, identity) ? record : null;
}

/** The part of a record that places it in an episode: its identity and its state. */
type EpisodeSubject = Pick<WorkflowAutoSubmitRecord, "bindingId" | "workflowVersionId" | "episodeKey" | "generation" | "state">;

/**
 * Whether a stored record belongs to this binding, version and intent episode at this work
 * generation or an earlier one. Arming and Hold are about the episode, not one generation: the
 * continuation's own turn completes a later generation of the same episode, and a Hold lasts until
 * a new accepted human prompt opens a new episode.
 */
function sameEpisode(
  record: EpisodeSubject,
  identity: WorkflowUnstartedExpected,
): boolean {
  return record.bindingId === identity.bindingId
    && record.workflowVersionId === identity.workflowVersionId
    && record.episodeKey === identity.episodeKey
    && record.generation <= identity.generation;
}

/**
 * The armed record that covers this identity: armed for this generation, or for an earlier
 * generation of the same episode. Null when the episode is not armed.
 */
export function armedRecordFor<R extends EpisodeSubject>(
  record: R | null,
  identity: WorkflowUnstartedExpected,
): R | null {
  return record && record.state === "armed" && sameEpisode(record, identity) ? record : null;
}

/**
 * When the operator held auto-submit for this identity's episode, or null when it is not held.
 *
 * The Hold is `heldAt`, not the `held` state: an operator's Submit now over a held record carries
 * `heldAt` through `submitting` into `refused`, so a refused start does not lift the Hold, and a
 * later generation of the same episode still reads as held.
 */
export function episodeHeldAt(
  record: WorkflowAutoSubmitRecord | null,
  identity: WorkflowUnstartedExpected,
): number | null {
  return record && record.heldAt !== null && sameEpisode(record, identity) ? record.heldAt : null;
}

/** The body of both operator routes. */
export const WorkflowUnstartedSubmitSchema = z.object({ expected: WorkflowUnstartedExpectedSchema }).strict();

/**
 * The deterministic request id of an unstarted submit. The manual submit path keys its
 * idempotency on it, so a replay of the same episode and generation never starts a second run.
 */
export function unstartedRequestId(expected: Pick<WorkflowUnstartedExpected, "bindingId" | "episodeKey" | "generation">): string {
  return `unstarted:${expected.bindingId}:${expected.episodeKey}:${expected.generation}`;
}

/**
 * The intent episode a session is in, resolved or not: the same key `resolvedSessionIntent`
 * produces once the intent resolves. Accepting the objective resolves it without moving either
 * number, so an episode keeps its key across **Accept intent and start workflow**.
 */
export function intentEpisodeKey(goal: Pick<SessionGoal, "objectiveVersion" | "promptRevision"> | null): string | null {
  if (!goal || goal.objectiveVersion < 1 || goal.promptRevision < 1) return null;
  return `intent:${goal.objectiveVersion}:${goal.promptRevision}`;
}

/** Whether the latest instruction is still waiting to be reconciled into the objective. */
export function intentUnresolved(
  goal: Pick<SessionGoal, "objective" | "resolvedPromptRevision" | "promptRevision" | "relationship"> | null,
): boolean {
  if (!goal) return false;
  return (goal.resolvedPromptRevision ?? 0) < (goal.promptRevision ?? 0)
    || goal.relationship === "unclear"
    || !goal.objective?.trim();
}

export interface WorkflowUnstartedInput {
  session: Session;
  /** The session's active binding for its conversation, or null. */
  binding: {
    id: string;
    workflowVersionId: string;
    triggerMode: string;
    state: string;
  } | null;
  /** Whether any run of that binding is open (`workflowRunIsOpen`). */
  runOpen: boolean;
  /** When the binding's newest run started, or null when it has none. */
  latestRunStartedAt: number | null;
  /** The prompted completion state of the session's queue row. */
  queue: {
    consumedGeneration: number | null;
    decision: PromptedCompletionDecision | null;
    recovery: PromptedRecoveryState | null;
  } | null;
  /** The session's intent record, or null when it has none. */
  goal: SessionGoal | null;
  /** Whether the Goal carries an operator handoff hold ("do not open a PR"). */
  operatorHold: boolean;
  /** Whether the session's task already has an open pull request it owns. */
  hasTaskOwnedOpenPr: boolean;
  /** Foreman is enabled, Live, and the repository is trusted (`foremanMayActLive`). */
  foremanLive: boolean;
  /**
   * Whether Foreman may submit on its own: the `foreman-workflow-auto-submit` preview flag and the
   * `autoSubmitUnstartedWorkflows` setting. False forces every row to a notice.
   */
  autoSubmitEnabled: boolean;
  /** The quiet window, `shipRecoveryMinutes`, in ms. */
  quietMs: number;
  /** The daemon's stored record for this conversation, or null. */
  record: WorkflowAutoSubmitRecord | null;
  /**
   * Set only inside Accept intent and start workflow, after the operator accepted this episode's
   * intent in the same request: an unconsumed generation keeps its `unresolved_intent` cause, so
   * the submit that follows the acceptance is still about the row the operator clicked.
   */
  acceptedIntent?: boolean;
  now: number;
}

export interface WorkflowUnstarted {
  cause: WorkflowUnstartedCause;
  mode: WorkflowUnstartedMode;
  /** When Foreman submits on its own; null in notice mode, before the record is armed, or while held. */
  dueAt: number | null;
  /** When the operator held auto-submit for this episode, or null. A held row never counts down. */
  heldAt: number | null;
  bindingId: string;
  workflowVersionId: string;
  episodeKey: string;
  generation: number;
}

/** A completed retire that names the missing explicit Workflow (`human_ended`, before R1). */
const HUMAN_ENDED_SUMMARY = /has no explicit Workflow/;

/**
 * Whether this bound session's `foreman_complete` workflow is waiting to start after finished
 * work, and why. Non-null only when every conjunct holds:
 *
 * - an active `foreman_complete` binding with no open run, and no run started since the cycle
 *   completed (a run already reviewed this work);
 * - a completed work cycle (`generation >= 1`, not active, `completedAt` set);
 * - the session is idle, not paused, has no blocker, no in-deadline wait, no pending turn, no
 *   queue items and no task-owned open pull request;
 * - not a local-storage plan, whose completion waits for its publication receipt;
 * - an intent episode exists, and the record has not already submitted this generation;
 * - one of the causes below applies.
 */
export function workflowUnstarted(input: WorkflowUnstartedInput): WorkflowUnstarted | null {
  const { session, binding, goal, record, now } = input;
  if (!binding || binding.triggerMode !== "foreman_complete" || binding.state !== "active") return null;
  if (input.runOpen) return null;
  const cycle = session.workCycle;
  if (!cycle || cycle.generation < 1 || cycle.active || cycle.completedAt === null) return null;
  if (input.latestRunStartedAt !== null && input.latestRunStartedAt >= cycle.completedAt) return null;
  if (session.state !== "idle" || session.pause || hasBlocker(session) || isAwaiting(session, now)) return null;
  if (session.pendingTurns.length > 0 || (session.queue?.totalCount ?? 0) > 0) return null;
  if (input.hasTaskOwnedOpenPr) return null;
  const task = session.task ?? null;
  if (task?.kind === "plan" && task.planPolicy?.storage === "local") return null;
  const episodeKey = intentEpisodeKey(goal);
  if (!episodeKey) return null;
  const generation = cycle.generation;
  const current = recordFor(record, {
    bindingId: binding.id,
    workflowVersionId: binding.workflowVersionId,
    episodeKey,
    generation,
  });
  if (current?.state === "submitting" || current?.state === "submitted") return null;

  // A refused, held or armed record for this generation keeps its row even after its own submit
  // consumed the generation: the refusal is the news, and Submit now must stay reachable.
  const recorded = current?.state === "refused" || current?.state === "held" || current?.state === "armed"
    ? current.cause
    : null;
  const cause = unstartedCause(input, generation, episodeKey, cycle.completedAt) ?? recorded;
  if (!cause) return null;
  // Unresolved intent and an operator hold never auto-submit, whatever cause a consumed
  // completion reached first: a retired `artifact_only` generation can carry either.
  const notice = NOTICE_ONLY_CAUSES.has(cause)
    || input.acceptedIntent === true
    || intentUnresolved(goal)
    || input.operatorHold
    || task === null
    || task.kind === "resident"
    || session.foremanInvite === null
    || !input.foremanLive
    || !input.autoSubmitEnabled;
  const mode: WorkflowUnstartedMode = notice ? "notice" : "auto";
  const identity = { bindingId: binding.id, workflowVersionId: binding.workflowVersionId, episodeKey, generation };
  const heldAt = episodeHeldAt(record, identity);
  return {
    cause,
    mode,
    dueAt: mode === "auto" && heldAt === null ? armedDueAt(record, identity, cycle.completedAt, input.quietMs) : null,
    heldAt,
    bindingId: binding.id,
    workflowVersionId: binding.workflowVersionId,
    episodeKey,
    generation,
  };
}

/**
 * When an armed episode submits this generation. Armed for this generation, it is the record's own
 * `dueAt`. Armed for an earlier generation of the same episode - the continuation's own turn
 * completed this one, and Foreman's pass still did not start the workflow - it is one quiet window
 * after this completion, and never sooner than the record's own due time: the continuation is sent
 * once per episode, and the agent's answer gets the same grace the first completion did.
 */
function armedDueAt(
  record: WorkflowAutoSubmitRecord | null,
  identity: WorkflowUnstartedExpected,
  completedAt: number,
  quietMs: number,
): number | null {
  const armed = armedRecordFor(record, identity);
  if (!armed || armed.dueAt === null) return null;
  return armed.generation === identity.generation ? armed.dueAt : Math.max(armed.dueAt, completedAt + quietMs);
}

function unstartedCause(
  input: WorkflowUnstartedInput,
  generation: number,
  episodeKey: string,
  completedAt: number,
): WorkflowUnstartedCause | null {
  const queue = input.queue;
  const consumed = queue?.consumedGeneration !== null
    && queue?.consumedGeneration !== undefined
    && queue.consumedGeneration >= generation;
  if (consumed) {
    const decision = queue?.decision ?? null;
    if (!decision || decision.generation !== generation) return null;
    if (typeof decision.episodeKey === "string" && decision.episodeKey !== episodeKey) return null;
    if (decision.outcome === "retired") {
      if (decision.bindingPending) return "artifact_only";
      return HUMAN_ENDED_SUMMARY.test(decision.summary) ? "human_ended" : null;
    }
    if (decision.outcome === "held") return heldGapsRelayed(queue?.recovery ?? null, generation) ? "held" : null;
    return null;
  }
  if (input.acceptedIntent || intentUnresolved(input.goal)) return "unresolved_intent";
  if (input.operatorHold) return "operator_hold";
  if (input.now - completedAt < input.quietMs) return null;
  return !input.session.instrumented && !input.session.stateConfirmed ? "stale_signal" : "unknown_skip";
}

/** A held generation counts once at least one gap relay was delivered, or may have been. */
function heldGapsRelayed(recovery: PromptedRecoveryState | null, generation: number): boolean {
  return recovery !== null
    && !recovery.postPr
    && recovery.reason === "held_gaps"
    && recovery.decisionGeneration === generation
    && recovery.lastDelivery !== "confirmed_undelivered";
}

/**
 * Whether the shepherd admits this session for the unstarted-workflow net although its ordinary
 * gate (`heldGapRecoveryApplies`) does not: an invited chat session whose active Foreman Complete
 * binding may be auto-submitted. That covers a Dispatch-selected Workflow and a chip-bound one.
 * Resident sessions never qualify: they get the notice only.
 */
export function unstartedAdmitsChat(kind: string | null | undefined, autoBound: boolean): boolean {
  return kind === "chat" && autoBound;
}

/**
 * The recovery reasons a session admitted only by `unstartedAdmitsChat` may be sent: the
 * continuation, and the held-gap relay that is cause `held`'s precondition. Every other reason
 * keeps the ordinary gate.
 */
export const UNSTARTED_CHAT_RECOVERY_REASONS: ReadonlySet<string> = new Set(["workflow_unstarted", "held_gaps"]);

/**
 * The daemon's answer to the Foreman worker about one session (`GET /api/workflow-unstarted`):
 * whether its active Foreman Complete binding may be auto-submitted at all, and the classifier's
 * answer with the names the continuation quotes. Advisory only: every claim recomputes it.
 */
export const WorkflowUnstartedViewSchema = z.object({
  sessionId: z.string().min(1).max(200),
  /** The session has an active Foreman Complete binding, and the preview flag and setting are on. */
  autoBound: z.boolean(),
  result: z.object({
    cause: z.enum(WORKFLOW_UNSTARTED_CAUSES),
    mode: z.enum(["auto", "notice"]),
    dueAt: z.number().nullable(),
    heldAt: z.number().nullable(),
    /** The episode is armed, whether or not its countdown has run out. */
    armed: z.boolean(),
    bindingId: z.string().min(1).max(200),
    workflowVersionId: z.string().min(1).max(200),
    episodeKey: z.string().min(1).max(200),
    generation: z.number().int().positive(),
    workflowName: z.string().max(500),
    workflowVersion: z.number().int(),
  }).nullable(),
});
export type WorkflowUnstartedView = z.infer<typeof WorkflowUnstartedViewSchema>;
export const WorkflowUnstartedViewsSchema = z.object({ items: z.array(WorkflowUnstartedViewSchema) });

/**
 * The cause in plain words, for the inbox row, the bind chip and the away alert. Each reads as
 * the reason after "has not started:".
 */
export function workflowUnstartedCauseText(cause: WorkflowUnstartedCause): string {
  switch (cause) {
    case "artifact_only":
      return "its diff holds only plan or review files, so Foreman did not claim it";
    case "human_ended":
      return "Foreman retired this chat's completion before the binding counted as its Workflow";
    case "stale_signal":
      return "Foreman has had no recent signal from this session, so it never judged the work";
    case "unresolved_intent":
      return "the latest instruction is unresolved, so Foreman cannot call the work complete";
    case "operator_hold":
      return "your 'do not open a PR' instruction is holding it";
    case "held":
      return "Foreman's completion review held the work, and the gaps it relayed are still open";
    case "unknown_skip":
      return "Foreman has not judged the finished work for a whole quiet window";
  }
}
