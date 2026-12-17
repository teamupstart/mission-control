import type {
  WorkflowBindingState,
  WorkflowDelivery,
  WorkflowRunDetail,
} from "@shared/workflow.ts";
import {
  workflowRunIsOpen,
} from "@shared/workflow.ts";
import { blockedPhaseClause } from "@shared/workflow-lifecycle.ts";
import {
  captureAlternativeMove,
  inspectorGateActions,
  liveInspectorRepair,
  runNextMove,
  type GateAction,
  type RunActionDescriptor,
  type RunActionId,
  type RunNextMove,
} from "@shared/workflow-recovery-moves.ts";
// One-directional: this module reads `run-model`'s derivations at runtime, and `run-model` takes
// only a TYPE from here, so there is no cycle to resolve at load.
import {
  cancelGateSentence,
  cancelReleasesGate,
  gateWaitSentence,
  inspectorGateSentence,
  spentInspectorGateCondition,
} from "./run-model.ts";
import type { WorkflowConfirmRequest } from "./WorkflowConfirmModal.tsx";

/**
 * The move vocabulary is owned by `src/shared/workflow-recovery-moves.ts`, which the session path
 * reads too. Re-exported so every dashboard import keeps its path.
 */
export {
  captureAlternativeMove,
  inspectorGateActions,
  runNextMove,
  type GateAction,
  type RunActionDescriptor,
  type RunActionId,
  type RunNextMove,
};
export type WorkflowDeliveryResolution =
  | "mark_delivered"
  | "discard_and_new_round";

export type WorkflowConfirmDescriptor = Omit<WorkflowConfirmRequest, "onConfirm">;

export interface CopyFeedbackAction extends RunActionDescriptor {
  kind: "copy-feedback";
}

export interface DeliveryAction extends RunActionDescriptor {
  kind: "resolve-delivery";
  deliveryId: WorkflowDelivery["id"];
  resolution: WorkflowDeliveryResolution;
  confirm: WorkflowConfirmDescriptor;
}

export function copyFeedbackAction(
  detail: WorkflowRunDetail,
  copied = false,
): CopyFeedbackAction {
  const available = detail.deliveries.some((delivery) => delivery.payload.length > 0)
    || detail.attempts.some((attempt) => attempt.verdict);
  return {
    id: "copy-feedback",
    kind: "copy-feedback",
    label: copied ? "Copied" : "Copy feedback",
    tooltip: available
      ? "Copy every reviewer verdict to the clipboard"
      : detail.deliveries.some((delivery) => delivery.payloadPrunedAt != null)
        ? "Raw delivery feedback was pruned and no Persona verdict remains"
        : "No workflow feedback has been recorded yet",
    disabled: !available,
  };
}

/**
 * Recovery copy and guards for an uncertain delivery.
 *
 * `sessionBound` must be `detail.binding.sessionId !== null`. A rendered session is not proof
 * that the delivery's own binding still points at a live conversation.
 */
export function deliveryResolutionActions(
  delivery: WorkflowDelivery,
  sessionBound: boolean,
): DeliveryAction[] {
  return [
    {
      id: `delivery:${delivery.id}:mark_delivered`,
      kind: "resolve-delivery",
      deliveryId: delivery.id,
      resolution: "mark_delivered",
      label: "Mark delivered",
      tooltip: "Confirm the exact packet already reached the inspected pane",
      disabled: false,
      confirm: {
        title: "Mark this packet delivered",
        body: "Confirm you inspected the session's pane and this exact repair prompt is in it."
          + " Marking it delivered ends the recovery.",
        confirmLabel: "Mark delivered",
        confirmHint: "Records the packet as delivered without sending it again",
      },
    },
    {
      id: `delivery:${delivery.id}:discard_and_new_round`,
      kind: "resolve-delivery",
      deliveryId: delivery.id,
      resolution: "discard_and_new_round",
      label: "Discard and send new round",
      tooltip: sessionBound
        ? "Discard this ambiguous packet and create a replacement repair round"
        : "The bound session is gone, so no replacement round can be prepared",
      disabled: !sessionBound,
      confirm: {
        title: "Discard and send a new repair round",
        body: "The pane may already hold this packet. Discarding it prepares a fresh repair"
          + " round, which the session could receive twice.",
        confirmLabel: "Discard and send new round",
        confirmHint: "Discards the ambiguous packet and prepares a new repair round",
        danger: true,
        requirePhrase: "DISCARD AND SEND A NEW REPAIR ROUND",
      },
    },
  ];
}

/**
 * Whether this run can take a resubmission, and why not when it cannot.
 *
 * `refusal` carries the reason so a disabled control can say it; `null` means the header's own
 * per-button copy applies, because a live resubmission invites two different things - fresh
 * evidence or the snapshot already taken - and that wording belongs beside the buttons.
 */
export interface ResubmitAvailability {
  /**
   * Whether the run has STOPPED, so a resubmission is what restarts it.
   *
   * It used to be documented as "a blocked run resumes the round it stalled in", and that was
   * never true of the daemon. `manager.resubmit` opens `latest.round + 1` for a blocked run
   * and a waiting one identically, and the two differ only in whether anything would have
   * happened without the click. The old reading leaked into the button's own copy and told
   * operators a round was being resumed while a fresh one was being spent.
   */
  resuming: boolean;
  refusal: string | null;
}

/** Read the daemon's resubmission explanation without interpreting lifecycle fields. */
export function resubmitAvailability(
  detail: WorkflowRunDetail,
  _liveInspectorRepair: boolean,
): ResubmitAvailability | null {
  return detail.summary.recovery?.resubmit ?? null;
}

/** Takes anything that carries a tooltip, so the derived next move reads it too. */
export function runActionTooltip(
  descriptor: { tooltip: string },
  pending: boolean,
): string {
  return pending ? "This action is already running" : descriptor.tooltip;
}

/**
 * The tooltip a next move carries while the run's posture is `auto` (`runPosture`).
 *
 * The move stays clickable - overriding is legitimate - but its ordinary tooltip describes a
 * click the page is recommending, and under an `auto` posture that is exactly the reading
 * being corrected. The resubmission family gets the cost spelled out because that is the
 * click the confusion produced: it interrupts a session mid-repair and spends the round the
 * observer was about to open for free.
 */
export function overriddenNextMoveTooltip(move: RunNextMove): string {
  switch (move.kind) {
    case "resubmit":
    case "resubmit-unchanged":
      return "Not required - this review resumes on its own. Starting a round now interrupts"
        + " the session's repair and spends one.";
    default:
      return `Not required - this run advances on its own. ${move.tooltip}`;
  }
}

/** The daemon supplies the exact idempotency key for a refused snapshot replay. */
export function refusedUnchangedRequestId(detail: WorkflowRunDetail): string | null {
  return detail.summary.recovery?.resubmit?.requestId ?? null;
}

/**
 * Why a stopped run has no move, as prose for the person reading the page.
 *
 * Two fields rather than one string because the sentence does two different jobs, and the
 * reviewed mockup draws that distinction typographically: `cause` is the fact, emphasised, and
 * `consequence` names where the decision that settles it actually lives. That closing move is
 * `runRemedy`'s own - "the row still says why; it just does not pretend one button settles it".
 */
export interface RunNoMoveReason {
  cause: string;
  consequence: string;
}

/**
 * The phases whose own sentence beats anything composed from a clause.
 *
 * `blockedPhaseClause` is three or four words for a 240px triage column; this page has a whole
 * paragraph's width and a reader who has arrived here specifically to find out what happened.
 * So the mapped phases get real prose, and `blockedPhaseClause` stays the FALLBACK for a phase
 * code nobody wrote an entry for - which is the job it already does for unmapped codes.
 */
const NO_MOVE_SENTENCES: Record<string, RunNoMoveReason> = {
  session_disappeared: {
    cause: "The session this run was reviewing is gone,",
    consequence: "so it cannot take another round here. To resume it, open Bind workflow on a live"
      + " session in the same checkout and choose Reattach only; the run then offers its next round."
      + " Cancelling clears it from your queue; its evidence and verdicts stay in history.",
  },
  /*
   * Reached only when something ELSE also refuses - an inactive binding, an external
   * source - because a run that is merely out of rounds now gets the grant as its move.
   *
   * Neither sentence sends the reader to the binding any more, and that is a correction
   * rather than a rewording: a run snapshots `maxRepairRounds` when its row is inserted and
   * every guard compares against that snapshot, so raising the binding's budget changes
   * what the NEXT run may spend and cannot reach this one. The old copy named the one
   * remedy guaranteed not to work.
   */
  round_limit: {
    cause: "This run has used every repair round it was given,",
    consequence: "and the rest of its state means nothing here can open another one."
      + " Cancelling clears the run and keeps its history.",
  },
  inspector_round_limit: {
    cause: "This run has used every GitHub Inspector round it was given,",
    consequence: "and the rest of its state means nothing here can open another one."
      + " Cancelling clears the run and keeps its history.",
  },
  inspector_findings: {
    cause: "GitHub Inspector left findings that have to be resolved.",
    consequence: "Fix them in the session and push - they are listed in the run record's"
      + " Completion tab, and no button up here can settle them.",
  },
  inspector_pr_closed: {
    cause: "The adopted pull request was closed or switched.",
    consequence: "Reopen it or adopt the replacement; the run record's Completion tab carries"
      + " the pull request this run was pinned to.",
  },
  inspector_disabled: {
    cause: "GitHub Inspector is switched off, so the gate cannot be evaluated.",
    consequence: "Turn it back on from Open GitHub Inspector settings, in the run record's Completion tab.",
  },
  delivery_uncertain: {
    cause: "A repair packet may or may not have reached the session.",
    consequence: "Confirm or discard it in the run record's Deliveries tab - the choice needs"
      + " your eyes on the pane, so no button up here can settle it.",
  },
  delivery_refused: {
    cause: "The session refused this run's repair packet.",
    consequence: "Retry or resolve it in the run record's Deliveries tab, which carries the"
      + " packet and the refusal.",
  },
  delivery_blocked: {
    cause: "This run's repair packet cannot be delivered.",
    consequence: "The run record's Deliveries tab carries the packet and why it is held.",
  },
};

/**
 * Why a finished run cannot be run again, per binding state.
 *
 * Exhaustive over the union minus `active` rather than one lumped sentence, because the three
 * are three different situations and only one of them is "the session is gone". A fourth binding
 * state fails to compile here, which is the point of spelling the type out.
 *
 * `resubmitAvailability` lumps all three into "the bound session is gone" for an OPEN run, and
 * that stays its wording: there the move being refused is another round of a run in progress,
 * and Cancel run is the sentence's companion. Here the run is over and there is nothing to
 * cancel, so the sentence's job is to name what would make another run possible.
 */
const NO_RERUN_SENTENCES: Record<Exclude<WorkflowBindingState, "active">, RunNoMoveReason> = {
  orphaned: {
    cause: "The session this review ran against is gone,",
    consequence: "so it cannot be run again from here. Its evidence and verdicts stay in"
      + " history.",
  },
  paused: {
    cause: "This review's binding is paused,",
    consequence: "so it cannot be run again from here. Reattaching the workflow to the session"
      + " is what starts another run.",
  },
  archived: {
    cause: "This review's binding was archived,",
    consequence: "so it cannot be run again from here. Binding the workflow to a session again"
      + " is what starts another run.",
  },
};

/**
 * The sentence a run with no move puts in front of the reader, or `null`.
 *
 * Never a disabled button standing in for an explanation, and never a sentence competing with a
 * move: this returns `null` whenever `runNextMove` returns a descriptor, so the invariant holds
 * structurally rather than by the render site remembering it.
 */
export function runNoMoveReason(detail: WorkflowRunDetail): RunNoMoveReason | null {
  if (runNextMove(detail) !== null) return null;
  if (!detail.summary.recovery || (!detail.summary.recovery.phaseKnown && workflowRunIsOpen(detail.run.status))) {
    return {
      cause: detail.summary.recovery ? "This daemon does not recognize the run's phase." : "Recovery actions are unavailable.",
      consequence: "Inspect the run record for details. Refresh after updating the daemon to obtain its recovery actions.",
    };
  }
  const { status, currentPhase } = detail.run;

  /*
   * A finished run explains itself only when it cannot be RUN AGAIN.
   *
   * With an active binding it always can, so this is unreachable for the healthy case: the guard
   * above has already returned `null` because `runAgainMove` produced the primary. What is left
   * is the finished run whose binding has since gone, and it earns a sentence for the same
   * reason a blocked one does - the reader is looking for the button the plan promised and it is
   * not there.
   */
  if (!workflowRunIsOpen(status)) {
    if (detail.externalSource) {
      return {
        cause: "An external orchestrator started this run,",
        consequence: "so starting another one is its call rather than this page's. Its"
          + " provenance is named just below.",
      };
    }
    return detail.binding.state === "active"
      ? null
      : NO_RERUN_SENTENCES[detail.binding.state];
  }

  // A moving run is explained by the strip below it, not by a paragraph telling you to wait.
  if (
    status === "capturing"
    || status === "running"
    || status === "waiting_for_action"
  ) return null;

  const spentCondition = spentInspectorGateCondition(detail);
  if (spentCondition) {
    const release = cancelReleasesGate(detail.summary);
    return {
      cause: inspectorGateSentence(detail),
      consequence: "This run cannot receive the audited grant from its current state."
        + " Cancelling keeps its audit history"
        + (release === null ? "." : `.${cancelGateSentence(release)}`),
    };
  }

  const mapped = NO_MOVE_SENTENCES[currentPhase];
  if (mapped) {
    /*
     * The merge-block clause is EARNED, not assumed - and the same predicate the two cancel
     * confirmations use earns it.
     *
     * `round_limit` is the generic round-exhaustion phase, shared by every workflow type. A
     * version whose completion policy is not `inspector` never populates gate state at all,
     * and a spent run reaching this sentence has already failed some other test - an
     * orphaned binding, the repair ceiling - which is exactly when `mergeGate` stops walking
     * it. Appending "cancelling releases the merge block" to a static string told those runs
     * something plainly false about a pull request they do not hold. Conditional here, and
     * naming the number rather than "the pull request", because a sentence that cannot say
     * WHICH one is a sentence that does not know there is one.
     */
    const release = cancelReleasesGate(detail.summary);
    return release === null
      ? mapped
      : { ...mapped, consequence: mapped.consequence + cancelGateSentence(release) };
  }

  // An Inspector-only repair withholds the resubmission on purpose rather than by refusal: it
  // owns `Restart full workflow`, and two competing recoveries side by side is how an operator
  // picks the wrong one. That control is in the danger group, so the sentence names it.
  if (liveInspectorRepair(detail)) {
    return {
      cause: "This round is a GitHub Inspector-only repair,",
      consequence: status === "waiting_for_new_head"
        ? "so it resumes on the next pushed head. Restart full workflow reruns every reviewer"
          + " from freshly captured evidence instead."
        : "so a fresh reviewer round is not offered here. Restart full workflow reruns every"
          + " reviewer from freshly captured evidence.",
    };
  }

  /*
   * The refusal copy `resubmitAvailability` already produces, promoted from a dead control's
   * tooltip to the page's own prose. Kept verbatim as the cause so one fact has one wording,
   * and paired with the move that IS available - Cancel run, in the danger group beside it.
   *
   * Reached only by the refusals whose phase has no mapped sentence above: a paused or archived
   * binding, an external source, and a run out of rounds that never reached `round_limit`.
   */
  const refusal = resubmitAvailability(detail, false)?.refusal;
  if (refusal) {
    return {
      cause: `${refusal}.`,
      consequence: "Cancelling clears it from your queue; its evidence and verdicts stay in"
        + " history.",
    };
  }

  if (
    status === "waiting_for_pr"
    || status === "waiting_for_inspector"
    || status === "waiting_for_new_head"
  ) {
    return {
      cause: gateWaitSentence(detail.inspectorGate?.state.waitReason ?? null),
      consequence: "The run record's Completion tab carries the heads and the review round.",
    };
  }

  return {
    cause: `This run is blocked - ${blockedPhaseClause(currentPhase)}.`,
    consequence: "Nothing up here settles it; the run record carries what happened.",
  };
}

