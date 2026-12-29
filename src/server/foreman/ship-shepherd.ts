import { isActiveTask } from "@shared/task-status.ts";
import { isPaused } from "@shared/pause.ts";
import { heldGapRecoveryApplies } from "@shared/plan-publication.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { awaitsOperator, hasBlocker, isAwaiting, settledIdle, sha1Hex } from "@shared/session.ts";
import { noteAwaitsYou } from "@shared/foreman.ts";
import { shipRecoveryMarker } from "@shared/ship-recovery.ts";
import { workflowEvidenceRegistrationRequired, workflowEvidenceRequirement } from "@shared/task-completion.ts";
import {
  UNSTARTED_CHAT_RECOVERY_REASONS,
  UNSTARTED_CONTINUATION_CAUSES,
  unstartedAdmitsChat,
  type WorkflowUnstartedView,
} from "@shared/workflow-unstarted.ts";
import type {
  PromptedCompletionDecision,
  PromptedRecoveryReason,
  PromptedRecoveryState,
  Session,
  SessionQueue,
} from "@shared/types.ts";
import { followupPrs } from "./review-followup.ts";
import { hasPane } from "./queue-machine.ts";

/** Fixed safety policy approved for the pre-PR shepherd. */
export const SHIP_RECOVERY_ATTEMPT_LIMIT = 3;
export const SHIP_RECOVERY_LATER_DELAYS_MS = [40 * 60_000, 80 * 60_000] as const;

export interface ShipShepherdInput {
  session: Session;
  queue: SessionQueue | null;
  /** Current daemon-resolved intent episode, or null when intent is unavailable. */
  episodeKey: string | null;
  /** Full-fleet report/input ownership, already resolved by the caller. */
  humanOwnsSession: boolean;
  workflowOwnsSession: boolean;
  workflowEvidenceEligible: boolean;
  artifactAggregateBlocked?: boolean;
  /** Advisory context for a held delivery. Never arms recovery or changes its budget. */
  earlierContinuationEvidence?: boolean;
  /**
   * A plan task whose `foreman_complete` workflow is started only by Foreman's claim
   * (`planStartsWorkflowOnCompletion`). Read live by the caller; false for every other kind.
   */
  planStartsWorkflowOnCompletion: boolean;
  /** A daemon/worker read of the current complete checkout diff. */
  diffHasChanges: boolean;
  /** Feature-level and global/repository authorization, kept separate for useful skips. */
  featureEnabled: boolean;
  mayActLive: boolean;
  recoveryMinutes: number;
  /**
   * The daemon's unstarted-workflow view of this session (`foreman-workflow-auto-submit`), or
   * null when the net is off or the session has no active Foreman Complete binding. It adds the
   * `workflow_unstarted` continuation, admits a bound chat session for that and its held-gap
   * relay, and stops held-gap relays while auto-submit is armed.
   */
  unstarted?: WorkflowUnstartedView | null;
  now: number;
}

export type ShipShepherdDecision =
  | { kind: "skip"; why: string }
  | {
      kind: "recover";
      postPr?: PromptedRecoveryState["postPr"];
      reason: Exclude<PromptedRecoveryReason, "verification_failed">;
      generation: number;
      episodeKey: string | null;
      attempt: number;
      marker: string;
      payload: string | null;
      needsReview: boolean;
      decision: PromptedCompletionDecision | null;
    }
  | {
      kind: "escalate";
      reason: PromptedRecoveryReason;
      generation: number;
      episodeKey: string | null;
      attempt: 4;
      marker: string;
      summary: string;
      decision: PromptedCompletionDecision | null;
    };

interface RecoveryCause {
  reason: PromptedRecoveryReason;
  decision: PromptedCompletionDecision | null;
}

type ShipRecoveryTiming = "quiet-window" | "immediate-held";

/** Server-time wait after a successfully claimed delivery attempt. */
export function nextShipRecoveryAt(attempt: number, now: number): number | null {
  if (attempt === 1) return now + SHIP_RECOVERY_LATER_DELAYS_MS[0];
  if (attempt === 2) return now + SHIP_RECOVERY_LATER_DELAYS_MS[1];
  // Attempt three exhausts the delivery budget. The next pass records attention without
  // another instruction; there is no hidden fourth wait or fourth send.
  if (attempt === 3) return now;
  return null;
}

/** Does the persisted current projection still describe this exact candidate? */
export function recoveryStateMatches(
  state: PromptedRecoveryState,
  input: {
    taskId: string;
    logicalKey: string;
    generation: number;
    episodeKey: string | null;
    reason: PromptedRecoveryReason;
    decision: PromptedCompletionDecision | null;
  },
): boolean {
  const sameEpisode = typeof state.episodeKey === "string"
    && state.episodeKey === input.episodeKey;
  const sameLegacyIdentity = typeof state.episodeKey !== "string"
    && state.generation === input.generation
    && state.decisionGeneration === (input.decision?.generation ?? null)
    && state.decisionOutcome === (input.decision?.outcome ?? null);
  return state.taskId === input.taskId
    && state.logicalKey === input.logicalKey
    && state.reason === input.reason
    && (sameEpisode || sameLegacyIdentity);
}

/**
 * `ShipShepherdInput.humanOwnsSession`, said once for the worker's selection, its fresh recheck
 * before delivery, and the daemon's claim route: the session needs you, its agent is stopped on a
 * plan form the operator snoozed (`awaitsOperator`), or Foreman's note escalated to you. Pass the
 * freshest session you hold; a snooze landing between selection and delivery is caught there.
 */
export function shipRecoveryHumanOwnsSession(session: Session, sessions: Session[] = [session]): boolean {
  return awaitsOperator(session, sessions) || Boolean(session.note && noteAwaitsYou(session.note.disposition));
}

/** The same primary-first, task-owned open set as PR follow-through. A retracted
 * observation is not evidence that this task is still before its first PR. */
export function recoveryPr(session: Session): { url?: string; refusal?: string } {
  const repos = session.task?.repoPrs ?? [];
  const open = followupPrs(session).find(pr => !repos.some(repo =>
    repo.prUrl === pr.url && (repo.mergedAt != null || repo.prState === "merged" || repo.prState === "closed")));
  if (open) return { url: open.url };
  if (session.prState || session.prUrl || repos.some(repo => repo.prUrl || repo.prState || repo.mergedAt != null)) {
    return { refusal: `task pull request is ${session.prState === "merged" || session.prState === "closed" ? session.prState : "not confirmed open"}` };
  }
  return {};
}

/** Tracked gap IDs survive rewording. Order, strike counts and review prose do not identify a new gap. */
export function holdFingerprint(held: PromptedCompletionDecision): string {
  const ids = held.gaps.map(gap => JSON.stringify([gap.id, gap.path])).sort();
  return sha1Hex(JSON.stringify(ids.length ? ids : [held.summary.trim()]));
}

/**
 * Pure pre-PR shepherd policy. Gate order is policy: cheap authority and ownership
 * refusals precede quiet/diff reasoning, and every actionable branch names one owner.
 */
export function decideShipShepherd(input: ShipShepherdInput): ShipShepherdDecision {
  return decideShipRecovery(input, "quiet-window");
}

/**
 * Immediate counterpart to the quiet-window shepherd. It shares every authority and
 * ownership gate, but only a current held verdict may waive elapsed quiet time.
 */
export function decideImmediateHeldGapDelivery(input: ShipShepherdInput): ShipShepherdDecision {
  const decision = decideShipRecovery(input, "immediate-held");
  if (decision.kind !== "skip" && decision.reason !== "held_gaps") {
    return skip("there is no current held completion to deliver immediately");
  }
  return decision;
}

function decideShipRecovery(
  input: ShipShepherdInput,
  timing: ShipRecoveryTiming,
): ShipShepherdDecision {
  const { session: s, queue, now } = input;
  const task = s.task;
  if (!input.featureEnabled) return skip("pre-PR ship recovery is off");
  const unstarted = input.unstarted ?? null;
  // The unstarted-workflow net admits one more kind of session, for its own two sends only: an
  // invited chat session whose active Foreman Complete binding may be auto-submitted.
  const ordinary = Boolean(task) && heldGapRecoveryApplies(task!.kind, input.planStartsWorkflowOnCompletion);
  const boundChatOnly = !ordinary && Boolean(task) && unstartedAdmitsChat(task!.kind, unstarted?.autoBound ?? false);
  if (!task || !(ordinary || boundChatOnly) || !isActiveTask(task.status)) {
    return skip("no running managed task is bound");
  }
  if (s.foremanInvite === null) return skip("Foreman is not invited into this session");
  if (!capabilitiesFor(s.agent).workQueue || s.state === "exited" || s.state === "stopping") {
    return skip("the session is not drivable");
  }
  if (!s.hooksSeen) return skip("the session is not hook-instrumented");
  if (!hasPane(s)) return skip("no delivery channel");
  if (input.humanOwnsSession || s.state === "awaiting_input" || s.state === "awaiting_review") {
    return skip("the session needs a human");
  }
  if (hasBlocker(s)) return skip("the session is blocked");
  if (isAwaiting(s, now)) return skip("the session is awaiting a background process");
  if (isPaused(s)) return skip("the session is paused");
  if ((queue?.items.length ?? 0) > 0 || s.pendingTurns.length > 0) {
    return skip("a queue item or pending turn owns the session");
  }
  if (input.workflowOwnsSession) return skip("an active workflow owns the session");
  const pr = recoveryPr(s);
  if (pr.refusal) return skip(pr.refusal);
  if (pr.url && timing !== "immediate-held") return skip("a task-owned pull request already exists");
  if (pr.url && s.state !== "idle") return skip("the session is busy");
  const cycle = s.workCycle;
  if (
    !cycle
    || cycle.logicalKey !== queue?.noteKey
    || cycle.generation < 1
    || cycle.active
    || cycle.completedAt === null
  ) {
    return skip("there is no exact settled work cycle");
  }
  const settleMs = timing === "immediate-held" ? 0 : input.recoveryMinutes * 60_000;
  if (!settledIdle(s, now, settleMs)) return skip("the quiet window is not due");
  if (!input.mayActLive) return skip("Foreman is not live in a trusted repository");

  const cause = recoveryCause(queue, cycle.generation, input.diffHasChanges, input.episodeKey, unstarted);
  if (!cause) return skip("prompted completion or another owner still owns this state");
  if (boundChatOnly && !UNSTARTED_CHAT_RECOVERY_REASONS.has(cause.reason)) {
    return skip("a bound chat session is only sent its unstarted-workflow continuation or held gaps");
  }
  // A plan joins this path for one reason: a held verdict, or a verifier that kept failing,
  // spends the cycle that alone would have started its workflow - or, with the net on, a bound
  // workflow that did not start. The other causes are implementation-shaped - resume an empty
  // checkout, review an ambiguous diff, finish a direct PR - and a workflow-owned plan has no
  // such turn to take.
  if (
    task.kind === "plan"
    && cause.reason !== "held_gaps"
    && cause.reason !== "verification_failed"
    && cause.reason !== "workflow_unstarted"
  ) {
    return skip("a plan task is only sent its held completion gaps");
  }
  // While auto-submit is armed for this held completion, the countdown is the next step: no
  // second or third relay of the same gaps.
  if (
    cause.reason === "held_gaps"
    && unstarted?.result?.cause === "held"
    && unstarted.result.armed
    && unstarted.result.generation === cycle.generation
  ) {
    return skip("auto-submit is armed for this held completion");
  }
  const heldPr = cause.decision?.heldPrUrl;
  if (heldPr !== undefined && heldPr !== pr.url) return skip("the held pull request is no longer open on this task");
  const postPr = pr.url && cause.reason === "held_gaps" && cause.decision
    ? { url: pr.url, fingerprint: holdFingerprint(cause.decision) }
    : undefined;
  if (pr.url && !postPr) return skip("only a current hold can relay on an open pull request");
  // The daemon enforces the full PR history. Never inherit the pre-PR retry schedule.
  const current = queue.promptedRecovery;
  if (postPr && current?.postPr?.url === postPr.url && current.postPr.fingerprint === postPr.fingerprint) {
    return skip("duplicate held gaps for this PR");
  }
  const terminalMarker = shipRecoveryMarker({
    taskId: task.id,
    logicalKey: queue.noteKey,
    generation: cycle.generation,
    reason: cause.reason,
    attempt: SHIP_RECOVERY_ATTEMPT_LIMIT + 1,
  });
  // A bounded ambiguous-diff reviewer may escalate before a delivery attempt exists. Its
  // exact marker is persisted in the Foreman note/episode audit rather than accepted from
  // the recovery-claim request. Consult that durable terminal fact here so a later fleet
  // pass cannot spend the reviewer again or turn its refusal into a recovery send.
  if (s.note?.disposition === "escalated" && s.note.handledMarker === terminalMarker) {
    return skip("ship recovery is already escalated");
  }

  let attempt = 1;
  if (!postPr && current && !current.postPr && recoveryStateMatches(current, {
    taskId: task.id,
    logicalKey: queue.noteKey,
    generation: cycle.generation,
    episodeKey: input.episodeKey,
    reason: cause.reason,
    decision: cause.decision,
  })) {
    if (current.lastDelivery === "escalated") return skip("ship recovery is already escalated");
    // The continuation is sent once per intent episode. A later generation of the same episode -
    // the continuation's own turn - is carried by the armed countdown, never sent another one.
    if (cause.reason === "workflow_unstarted" && current.lastDelivery !== "confirmed_undelivered") {
      return skip("the unstarted-workflow continuation was already sent for this instruction");
    }
    if (current.nextEligibleAt !== null && now < current.nextEligibleAt) {
      return skip("the next recovery attempt is not due");
    }
    // A positive non-delivery retries the SAME identity. Every other outcome, including
    // unknown, is spent and advances. That is what prevents a lost response double-send.
    attempt = current.lastDelivery === "confirmed_undelivered"
      ? current.attempt
      : current.attempt + 1;
  }

  const marker = shipRecoveryMarker({
    taskId: task.id,
    logicalKey: queue.noteKey,
    generation: cycle.generation,
    reason: cause.reason,
    attempt,
    postPr,
  });
  if (cause.reason === "verification_failed") {
    return {
      kind: "escalate",
      reason: cause.reason,
      generation: cycle.generation,
      episodeKey: input.episodeKey,
      attempt: 4,
      marker: shipRecoveryMarker({
        taskId: task.id,
        logicalKey: queue.noteKey,
        generation: cycle.generation,
        reason: cause.reason,
        attempt: 4,
      }),
      summary: cause.decision?.summary || "Foreman's completion verifier failed repeatedly.",
      decision: cause.decision,
    };
  }
  if (attempt > SHIP_RECOVERY_ATTEMPT_LIMIT) {
    return {
      kind: "escalate",
      reason: cause.reason,
      generation: cycle.generation,
      episodeKey: input.episodeKey,
      attempt: 4,
      marker,
      summary: escalationSummary(cause),
      decision: cause.decision,
    };
  }

  return {
    kind: "recover",
    ...(postPr ? { postPr } : {}),
    reason: cause.reason,
    generation: cycle.generation,
    episodeKey: input.episodeKey,
    attempt,
    marker,
    payload: cause.reason === "workflow_unstarted" && unstarted?.result
      ? unstartedContinuation(unstarted.result, input.workflowEvidenceEligible, task.kind === "plan", input.artifactAggregateBlocked)
      : structuralPayload(cause, input.workflowEvidenceEligible, task.kind === "plan", input.artifactAggregateBlocked,
        input.earlierContinuationEvidence && cause.decision?.episodeKey === input.episodeKey),
    needsReview: cause.reason === "idle_ambiguous",
    decision: cause.decision,
  };
}

function recoveryCause(
  queue: SessionQueue,
  generation: number,
  diffHasChanges: boolean,
  episodeKey: string | null,
  unstarted: WorkflowUnstartedView | null,
): RecoveryCause | null {
  const decision = queue.promptedDecision;
  // The unstarted-workflow continuation, first: the daemon's classifier already checked this
  // generation, episode and binding, and its retired or older decision is not the shepherd's to
  // reinterpret. Causes 4 and 5 are notice only and never reach here (`mode: "notice"`); cause 6
  // keeps its held-gap relay below. Armed or held, the countdown or the operator owns it.
  const net = unstarted?.result ?? null;
  if (
    net
    && net.mode === "auto"
    && UNSTARTED_CONTINUATION_CAUSES.has(net.cause)
    && net.generation === generation
    && net.episodeKey === episodeKey
  ) {
    if (net.armed || net.heldAt !== null) return null;
    return { reason: "workflow_unstarted", decision: decision ?? null };
  }
  // A new accepted human prompt owns the session now. New-shape decisions prove which
  // earlier episode they judged; legacy decisions retain their historical behavior.
  if (typeof decision?.episodeKey === "string" && decision.episodeKey !== episodeKey) return null;
  if (decision?.outcome === "verification_failed") return { reason: "verification_failed", decision };
  if (decision?.outcome === "held" && decision.generation === generation) {
    return { reason: "held_gaps", decision };
  }
  // A direct handoff's instruction creates the later settled cycle we are now looking at,
  // so its decision generation may be older. The current task/key/cycle and PR-absence
  // checks above are what keep it scoped to this handoff.
  if (decision?.outcome === "direct_handoff") {
    return { reason: "direct_handoff_missing_pr", decision };
  }
  if (decision) return null;
  // No decision is actionable only for a legacy generation already consumed. A fresh or
  // retryable completion belongs to ordinary prompted completion and must never be typed over.
  if (queue.promptedConsumedGeneration !== generation) return null;
  return { reason: diffHasChanges ? "idle_ambiguous" : "idle_empty", decision: null };
}

function structuralPayload(
  cause: RecoveryCause,
  workflowEvidenceEligible: boolean,
  planning: boolean,
  artifactAggregateBlocked?: boolean,
  earlierContinuationEvidence?: boolean,
): string | null {
  switch (cause.reason) {
    case "held_gaps": {
      const storedGaps = cause.decision?.gaps ?? [];
      const registrationRequired = workflowEvidenceRegistrationRequired(workflowEvidenceEligible, artifactAggregateBlocked);
      const gaps = registrationRequired ? storedGaps : storedGaps.filter((gap) =>
        (gap.kind !== undefined && gap.kind !== "unverified" && gap.kind !== "incomplete")
          || !workflowRegistrationOnly(gap.detail));
      const summary = cause.decision?.summary ?? "";
      const obsoleteHold = !registrationRequired && gaps.length === 0
        && (storedGaps.length > 0 || workflowRegistrationOnly(summary));
      const detail = gaps.length > 0
        ? gaps.map((gap, i) => `${i + 1}. ${gap.path ? `${gap.path}: ` : ""}${gap.detail}`).join("\n")
        : obsoleteHold
          ? "Recheck the requested implementation, documentation, and focused verification against the task objective."
          : summary || "The completion review found unfinished implementation work.";
      const heading = obsoleteHold
        ? "Foreman's previous evidence-registration hold no longer applies:"
        : planning
          ? "Foreman's completion review held this plan's handoff, so its bound workflow has not started. It found:"
          : "Foreman's completion review found blocking work that still belongs in this implementation turn:";
      const registration = workflowEvidenceRequirement(workflowEvidenceEligible, artifactAggregateBlocked);
      const evidence = registrationRequired && earlierContinuationEvidence
        ? registration + " Evidence was registered before the continuation. Inspect the original packet and current checkout. "
          + "If current-contract proof is still required, register verified items and criterion links under their existing ids. "
          + "Address every outstanding verification and standards finding."
        : registration;
      // A plan keeps its own handoff rules: it commits and pushes the artifacts its phase tasks
      // reference, and its workflow - not this turn - owns the pull request and the verdict.
      return planning
        ? `${heading}\n\n${detail}\n\n${evidence}\n\nAddress only these applicable plan, phase, scheduling, verification, or evidence gaps, keeping the planning handoff's commit-and-push rule for artifacts phase tasks reference. A gap that asks for the bound workflow's own validation or review result is not yours to close: that workflow starts only after this handoff, so say so rather than waiting for it. Do not create a pull request, merge, or expand repository scope. When the gaps are addressed, report completion and end the turn so Mission Control can re-run the handoff.`
        : `${heading}\n\n${detail}\n\n${evidence}\n\nAddress only these applicable implementation, documentation, test, or evidence gaps. Do not commit, push, create a pull request, merge, or expand repository scope. When the requested work is verified, report completion and end the turn so Mission Control can re-run the normal handoff.`;
    }
    case "idle_empty":
      return `This invited task is still open, but its checkout has no changes and the session has been quiet. Re-read the durable task objective and begin or resume the requested implementation. Complete the required documentation and focused verification, then report completion and end the turn. ${workflowEvidenceRequirement(workflowEvidenceEligible, artifactAggregateBlocked)} Do not commit, push, create a pull request, merge, delete work, or expand repository scope.`;
    case "direct_handoff_missing_pr":
      return "Continue the task's existing Straight-to-PR handoff on this same branch. First check whether this task already has an open pull request in any attached repository; if one exists, do not create another. If none exists, finish the already-authorized commit, push, and pull-request creation for the task-owned changes only, then follow its CI on the same branch. Do not merge, delete work, create another task, or expand repository scope.";
    case "idle_ambiguous":
      return null;
    case "verification_failed":
      return null;
    // Built from the daemon's view, which names the workflow (`unstartedContinuation`).
    case "workflow_unstarted":
      return null;
  }
}

/**
 * The one continuation the unstarted-workflow net sends before Foreman may start the bound
 * workflow itself (plan section 5.3). It names the workflow, asks for the finished work to be
 * verified and reported, and keeps publication with the workflow. A plan keeps its own handoff
 * rule: it still commits and pushes the artifacts its phase tasks reference.
 */
export function unstartedContinuation(
  result: Pick<NonNullable<WorkflowUnstartedView["result"]>, "workflowName" | "workflowVersion">,
  workflowEvidenceEligible: boolean,
  planning: boolean,
  artifactAggregateBlocked?: boolean,
): string {
  const evidence = workflowEvidenceRequirement(workflowEvidenceEligible, artifactAggregateBlocked);
  const boundary = planning
    ? "Keep the planning handoff's commit-and-push rule for artifacts phase tasks reference. Do not create a pull request or merge; the workflow owns publication."
    : "Do not commit, push, create a pull request or merge; the workflow owns publication.";
  return `This task's bound workflow, ${result.workflowName} v${result.workflowVersion}, has not started. `
    + "Re-read the task objective. If the requested work is complete, verify it, register any required workflow evidence, "
    + "report completion and end the turn. If it is not complete, finish it first. "
    + `${evidence} ${boundary}`;
}

/** Only discard complete, standalone registration statements; arbitrary legacy prose stays. */
function workflowRegistrationOnly(detail: string): boolean {
  const text = detail.trim().replace(/\s+/g, " ").replace(/[.!?]$/, "");
  return /^(?:register|submit|attach|upload) workflow evidence(?: before handoff)?$/i.test(text)
    || /^(?:register|submit|attach|upload) (?:workflow evidence|evidence|(?:focused )?test output) (?:via|through|using) submit_workflow_evidence$/i.test(text)
    || /^(?:Mission Control reports that )?(?:no (?:workflow )?evidence is registered|(?:required )?workflow evidence(?: registration)? is (?:missing|required|absent|incomplete))$/i.test(text);
}

function escalationSummary(cause: RecoveryCause): string {
  if (cause.decision?.summary) return cause.decision.summary;
  switch (cause.reason) {
    case "held_gaps": return "The implementation remained stalled after three targeted gap recoveries.";
    case "idle_empty": return "The task remained unchanged after three requests to resume implementation.";
    case "idle_ambiguous": return "The implementation remained stalled after three bounded recovery turns.";
    case "direct_handoff_missing_pr": return "No task-owned pull request appeared after three shipping continuations.";
    case "verification_failed": return "Foreman's completion verifier failed repeatedly.";
    case "workflow_unstarted": return "The bound workflow did not start after the session's work finished.";
  }
}

/**
 * What happens to a pre-PR held-gap recovery or escalation while the editable-intent preview is on
 * (docs/plans/editable-intent, plan section 4c). Foreman asks the operator about the intent once per
 * episode before it escalates: with no Foreman card for the episode it files one in place of the
 * escalation, and while any intent card is open it waits. After the operator's answer (`kept` or
 * `closed`) both go ahead as today, except that a held verdict the answer already covered (decided at
 * or before it) waits out one quiet window from the answer. A Keep notice that reaches the session
 * starts a new work cycle inside that window, which retires the covered verdict (`recoveryCause`), so
 * the Keep is followed by a new verification rather than a repeat of its gaps or an escalation. A
 * notice that failed starts nothing, and after the window the covered verdict recovers or escalates
 * as today, so the gaps are never stranded. Every other decision, and the preview off, proceeds
 * unchanged. The attempt limit is not consulted here: `decideShipShepherd` alone spends the budget.
 */
export type IntentMismatchGate = "proceed" | "file" | "wait";

export function intentMismatchGate(
  decision: Exclude<ShipShepherdDecision, { kind: "skip" }>,
  /** The daemon's answer: `disabled` is the preview off, null an unread state. */
  read: { episodeKey: string; state: "none" | "open" | "kept" | "closed"; answeredAt: number | null } | "disabled" | null,
  previewOn: boolean,
  /** The current time and the recovery quiet window, which a covered verdict waits out after an answer. */
  timing: { now: number; quietMs: number },
): IntentMismatchGate {
  if (!previewOn || decision.reason !== "held_gaps" || read === "disabled") return "proceed";
  const settlingAfterAnswer = (answeredAt: number | null) =>
    answeredAt !== null && (decision.decision?.decidedAt ?? 0) <= answeredAt && timing.now - answeredAt < timing.quietMs;
  if (decision.kind === "recover") {
    // Only this episode's card holds the gaps; an unread state or another episode's is today's recovery.
    if (read === null || read.episodeKey !== decision.episodeKey || read.state === "none") return "proceed";
    return read.state === "open" || settlingAfterAnswer(read.answeredAt) ? "wait" : "proceed";
  }
  // Unread, or the daemon already sees another episode: decide nothing this pass.
  if (read === null || read.episodeKey !== decision.episodeKey) return "wait";
  switch (read.state) {
    case "none": return "file";
    case "open": return "wait";
    case "kept":
    case "closed":
      return settlingAfterAnswer(read.answeredAt) ? "wait" : "proceed";
  }
}

function skip(why: string): ShipShepherdDecision {
  return { kind: "skip", why };
}

/** The four outcomes a recovery attempt audits, in the words the note and episode print. */
export type ShipRecoveryDeliveryOutcome =
  | "delivered"
  | "delivery unknown"
  | "confirmed undelivered"
  | "escalated";

export interface ShipRecoveryBriefInput {
  /** The instruction Foreman chose, or - on an escalation - why it stopped instead. */
  detail: string;
  /** The completion verdict this recovery answers, when one drove it. */
  decisionSummary: string | null;
  quietMinutes: number;
  delivery: ShipRecoveryDeliveryOutcome;
  /** What happens next, already worded by `recoveryNextLabel`. */
  next: string;
  /**
   * What actually reached the session, exactly as the episode records it.
   *
   * Null on every outcome that delivered nothing, which is what lets the omission below
   * be decided from this one field rather than from the delivery word beside it.
   */
  sentText: string | null;
}

/**
 * The audit body the recovery note and its episode share.
 *
 * `detail` is left out when it is verbatim what reached the session, and that single
 * subtraction is the whole of the duplicate-post fix. A delivered instruction already has
 * two homes a reader meets before this one: the conversation, where `ForemanTerminalMessage`
 * draws it as Foreman's own turn directly beneath this card, and `ForemanEpisode.sentText`,
 * which the drawer and the decision ledger print under Resolution. Repeating it here put the
 * same paragraph on screen twice in both places, which reads as Foreman having said the same
 * thing twice rather than once - and on the transcript the two copies land in the same
 * minute, so there is nothing in the reading to tell them apart as one act.
 *
 * The omission rests on `sentText` and never on the delivery word beside it, because only
 * `sentText` is evidence that the words survive somewhere else. Every non-delivery - a
 * released claim, an inject whose outcome was never learned, an escalation that typed
 * nothing - records none, so this body stays the ONLY copy of what Foreman decided and
 * keeps it whole. An ambiguous delivery therefore keeps its copy on purpose: a possible
 * second appearance costs a reader one repeated paragraph, while dropping it on a turn that
 * never landed would lose the instruction outright.
 *
 * The trailing audit line is unconditional, so the body is never empty and the note always
 * says how long the session had been quiet, what became of the attempt, and what follows it.
 */
export function shipRecoveryBrief(input: ShipRecoveryBriefInput): string {
  const detail = input.detail.trim();
  const summary = input.decisionSummary?.trim() || null;
  const recordedElsewhere = input.sentText !== null && input.sentText.trim() === detail;
  const quiet = Math.max(0, Math.floor(input.quietMinutes));
  return [
    recordedElsewhere ? null : detail,
    // Unchanged in meaning: a summary that IS the detail is one fact, however the detail
    // above was resolved, so it is printed once or not at all.
    summary && summary !== detail ? `Completion decision: ${summary}` : null,
    `Quiet age: ${quiet} minutes. Delivery: ${input.delivery}. Next: ${input.next}.`,
  ].filter((line): line is string => Boolean(line)).join("\n\n");
}
