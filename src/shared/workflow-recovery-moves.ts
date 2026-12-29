/**
 * The recovery moves of a stopped workflow run, as pure functions of run detail.
 *
 * ONE source of truth for the recovery moves and the clean-head verdict.
 * The dashboard (`src/web/workflows/run-actions.ts`) and the session path
 * (`recoveryChoicesFor` below, read through `get_workflow_run`) both consume it, so the two
 * cannot offer different choices for the same run. Browser-safe: no `node:` imports.
 */
import { stageExceptionOffer, stageExceptionReplay } from "./workflow-stage-exceptions.ts";
import type { SkipWorkflowStage } from "./protocol.ts";
import { inspectorRetryTarget } from "./inspector.ts";
import { verdictAuthor } from "./workflow.ts";
import type { InboxMessageKind } from "./inbox.ts";
import type { WorkflowDelivery, WorkflowRecoveryOperation, WorkflowRunDetail } from "./workflow.ts";
import { workflowRunGaveUp } from "./workflow.ts";
import { workflowInspectorOnlyRepair, BLOCKED_PHASE_SETTINGS, workflowRunPhaseRecognized, WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE, blockedPhaseClause, isRetryableRepositoryCaptureCode, workflowCaptureFailure, workflowInfrastructureFailure, workflowPreparationRecovery, workflowJudgeRepairBlock, workflowResubmitRerunsWithheldChecks } from "./workflow-lifecycle.ts";
import { orderedSubmissions } from "./workflow-stage-status.ts";

export type RunActionId = string;

/** The confirmation a move shows before it runs. A structural subset of the dashboard's modal request. */
export interface RecoveryConfirm {
  title: string;
  body: string;
  confirmLabel: string;
  confirmHint: string;
  danger?: boolean;
  requirePhrase?: string;
  /** Fresh capture moves share the dashboard's image-evidence composer. Exact replays do not. */
  captureEvidence?: boolean;
}

export interface RunActionDescriptor {
  id: RunActionId;
  label: string;
  tooltip: string;
  disabled: boolean;
}

export type GateAction =
  | (RunActionDescriptor & { kind: "prepare-pr" })
  | (RunActionDescriptor & { kind: "recheck-inspector" })
  | (RunActionDescriptor & {
      kind: "open-pr";
      /**
       * NON-nullable, and that is the type doing the work rather than a comment.
       *
       * `inspectorGateActions` pushes this arm only when there is a pull request to open, so
       * the compiler now rejects a reintroduction of the destination-less entry - a better
       * guard than a test, because it fails at the point somebody writes it.
       */
      href: string;
    });

/** The daemon's `retry` re-sends a refused session action packet rather than re-checking one. */
export function sessionActionRedeliveryOffered(detail: WorkflowRunDetail): boolean {
  return detail.run.status === "blocked" && detail.summary.recovery?.redeliversSessionAction === true
    && detail.summary.recovery.operations.includes("retry");
}

/** Why a spent Inspector-only gate cannot treat the current ledger as clean proof. */
export type SpentInspectorEvidenceProblem =
  | "missing_inspection"
  | "pull_request_mismatch"
  | "pull_request_closed"
  | "missing_observation"
  | "head_mismatch"
  | "review_not_live"
  | "review_error"
  | "finding_ledger_inconsistent";

/**
 * The current Inspector condition beside a spent gate's immutable historical observation.
 *
 * This is presentation only. In particular, `clean_exact_head` does not pass the gate: it
 * merely earns the contextual label on the existing grant route. The daemon still re-enters
 * the gate, observes the head again and owns the immutable Inspector-only submission.
 */
export type SpentInspectorGateCondition =
  | {
      kind: "historical_findings_open";
      currentOpenFindings: number;
      historicalOpenFindings: number;
    }
  | { kind: "current_findings_open"; currentOpenFindings: number }
  | { kind: "awaiting_current_review"; observedHeadSha: string }
  | { kind: "clean_exact_head"; headSha: string }
  | { kind: "evidence_unavailable"; problem: SpentInspectorEvidenceProblem };

/**
 * Reconcile one spent Inspector-only gate with the CURRENT Inspector ledger.
 *
 * Every clean prerequisite is positive: an open observed PR, identical observed and reviewed
 * heads, a live review under a currently live Inspector posture, no review error, zero open
 * findings, tally agreement, and a resolved row for every historical fingerprint. A missing
 * or contradictory fact fails closed instead of promoting historical state into current truth.
 */
export function spentInspectorGateCondition(
  detail: WorkflowRunDetail,
): SpentInspectorGateCondition | null {
  const gate = detail.inspectorGate;
  const latest = orderedSubmissions(detail).at(-1);
  if (
    !gate
    || latest?.mode !== "inspector_only"
    || !workflowRunGaveUp({
      status: detail.run.status,
      phase: detail.run.currentPhase,
      round: detail.summary.round,
      maxRepairRounds: detail.summary.maxRepairRounds,
    })
  ) return null;

  const inspection = gate.inspection;
  if (!inspection) return { kind: "evidence_unavailable", problem: "missing_inspection" };
  if (!gate.state.prKey || inspection.key !== gate.state.prKey) {
    return { kind: "evidence_unavailable", problem: "pull_request_mismatch" };
  }
  if (inspection.state !== "open" || inspection.observedState !== "OPEN") {
    return { kind: "evidence_unavailable", problem: "pull_request_closed" };
  }
  if (!inspection.observedHeadSha) {
    return { kind: "evidence_unavailable", problem: "missing_observation" };
  }

  const openRows = gate.findings.filter((finding) => finding.status !== "resolved");
  const resolvedRows = gate.findings.filter((finding) => finding.status === "resolved");
  const findingsByFingerprint = new Map(
    gate.findings.map((finding) => [finding.fingerprint, finding]),
  );
  const historicalRows = gate.state.findingFingerprints.map((fingerprint) =>
    findingsByFingerprint.get(fingerprint));
  if (
    openRows.length !== inspection.openFindings
    || resolvedRows.length !== inspection.resolvedFindings
    || historicalRows.some((finding) => !finding)
  ) {
    return { kind: "evidence_unavailable", problem: "finding_ledger_inconsistent" };
  }

  const historicalOpenFindings = historicalRows.filter((finding) =>
    finding?.status !== "resolved").length;
  if (historicalOpenFindings > 0) {
    return {
      kind: "historical_findings_open",
      currentOpenFindings: openRows.length,
      historicalOpenFindings,
    };
  }
  if (openRows.length > 0) {
    return { kind: "current_findings_open", currentOpenFindings: openRows.length };
  }
  if (inspection.lastError !== null) {
    return { kind: "evidence_unavailable", problem: "review_error" };
  }
  if (inspection.headSha === null) {
    return {
      kind: "awaiting_current_review",
      observedHeadSha: inspection.observedHeadSha,
    };
  }
  if (inspection.headSha !== inspection.observedHeadSha) {
    return { kind: "evidence_unavailable", problem: "head_mismatch" };
  }
  if (inspection.reviewPosture !== "live" || gate.inspector.posture !== "live") {
    return { kind: "evidence_unavailable", problem: "review_not_live" };
  }
  return { kind: "clean_exact_head", headSha: inspection.observedHeadSha };
}

export function inspectorRetry(detail: WorkflowRunDetail) {
  const gate = detail.inspectorGate;
  if (detail.run.currentPhase !== "inspector_review_backoff" || !gate || gate.inspection?.key !== gate.state.prKey) return null;
  return inspectorRetryTarget(gate.inspection, gate.state.targetHeadSha);
}

/**
 * The Inspector gate's complete action vocabulary.
 *
 * Filtering lives here so the Runs page and the session detail cannot disagree about whether
 * a run's own immutable completion policy offers a PR handoff.
 */
export function inspectorGateActions(detail: WorkflowRunDetail): GateAction[] {
  const gate = detail.inspectorGate;
  const actions: GateAction[] = [];
  if (detail.summary.recovery?.operations.includes("prepare-pr")) {
    actions.push({
      id: "prepare-pr",
      kind: "prepare-pr",
      label: "Prepare PR in session",
      tooltip: "Send the session an explicit commit, push, and PR handoff packet",
      disabled: false,
    });
  }
  if (detail.summary.recovery?.operations.includes("recheck-inspector")) {
    const retry = inspectorRetry(detail);
    actions.push({
      id: "recheck-inspector",
      kind: "recheck-inspector",
      label: retry ? "Retry now" : "Recheck GitHub Inspector",
      tooltip: retry ? "Clear the wait so the next Inspector poll can retry this head"
        : "Evaluate the gate again from GitHub Inspector's current durable ledger",
      disabled: false,
    });
  }
  /*
   * Only when there is a pull request to open.
   *
   * Pushed unconditionally, this rendered a permanently disabled `Open PR` on every run with no
   * adopted pull request - both on runs with no pull-request concept at all and, more often, on
   * an `inspector`-policy run parked in `waiting_for_pr`, which is parked precisely BECAUSE no
   * pull request is adopted yet. So the condition is the URL and NOT the completion policy:
   * policy alone leaves the destination-less button standing on exactly the runs this is meant
   * to clear, while requiring the URL covers both cases at once.
   *
   * Nothing is lost by its absence. A `waiting_for_pr` run's gate section already says no pull
   * request is adopted and offers `Prepare PR in session`, so a greyed-out header button only
   * repeated a fact the page states properly a few sections down.
   */
  const href = gate?.state.prUrl ?? null;
  if (href !== null) {
    actions.push({
      id: "open-pr",
      kind: "open-pr",
      label: "Open PR",
      tooltip: "Open this run's adopted pull request in a new tab",
      disabled: false,
      href,
    });
  }
  return actions;
}

/**
 * The ONE move a run's own state actually takes, or `null`.
 *
 * The detail-level sibling of `runRemedy` (`run-model.ts`), and a separate function rather than
 * a widening of it: `runRemedy` answers from a fleet-wide SUMMARY under a stricter contract, so
 * it has to punt exactly the states only run detail can decide - the gate actions, the targeted
 * retry, the unchanged-evidence recovery. This one reads detail and resolves them. They stay
 * siblings that agree on vocabulary: ONE `RunActionId` per intent, never one per surface
 * (`run-model.ts`).
 *
 * It is POST-ONLY, and that is load-bearing. Every descriptor is a mutation the shared action
 * store can dispatch, which keeps that dispatch total over the type with no kind the render
 * site special-cases. Navigation is deliberately not modelled - which is why
 * `blocked`/`inspector_disabled` resolves to NO move rather than to a "Turn Inspector on"
 * primary: Inspector settings open through a callback prop, so a `path` would have nothing to
 * point at, and the Inspector gate section further down the same page already renders
 * `Open Inspector settings`. If a navigation primary is ever genuinely needed it is a separate
 * union modelled on `GateAction`, which already mixes an `href` arm with two POST kinds - not a
 * widening of this one.
 */
export interface RunNextMove {
  /**
   * Stable, and doubles as the `RunActionId` the action store keys pending state and request
   * ids by. `prepare-pr` and `recheck-inspector` deliberately reuse their `GateAction` ids, so
   * the same intent dispatched from the ladder and from here is one in-flight request rather
   * than two.
   */
  id: RunActionId;
  kind:
    | "resubmit"
    | "resubmit-unchanged"
    | "prepare-pr"
    | "recheck-inspector"
    | "retry"
    | "grant-rounds"
    | "run-again";
  label: string;
  tooltip: string;
  /**
   * The POST path, its id already interpolated.
   *
   * A FULL path rather than an action name, because `run-again` is keyed by the BINDING and
   * every other arm by the run. One descriptor that can only spell one route would have made
   * the terminal arm a second derivation.
   */
  path: string;
  /** Everything the route needs beyond `requestId`. Empty for most arms. */
  body: Record<string, string | boolean | number>;
  /** `null` fires immediately; a move that spends a round warns first. */
  confirm: RecoveryConfirm | null;
}

const runPath = (detail: WorkflowRunDetail, action: string): string =>
  `/api/workflow-runs/${encodeURIComponent(detail.run.id)}/${action}`;

/**
 * Whether the newest submission is an Inspector-only repair.
 *
 * Derived here rather than taken as a parameter for the same reason `preview` is: the run page
 * computes the identical predicate for its own scrubber, and two callers who could disagree
 * about it is how a live recovery gets withdrawn by a view choice.
 */
export function liveInspectorRepair(detail: WorkflowRunDetail): boolean {
  return orderedSubmissions(detail).at(-1)?.mode === "inspector_only";
}

/** Render the confirmed new-run operation the daemon offered. */
function runAgainMove(detail: WorkflowRunDetail, preview: boolean): RunNextMove | null {
  /*
   * WHICH version runs again, and why the copy has to be careful about it.
   *
   * The submit route runs the version the BINDING points at now, which is not necessarily the
   * one this run used - rebinding the same session to a newer published version leaves this
   * finished run pinned to the old one. The number of the new one is not on the wire (the
   * binding carries a version id, and `detail.version` is the RUN's version), so where they
   * disagree the confirm says so instead of naming a version that would not run. A button that
   * spends model tokens must not name the wrong workflow version while doing it.
   */
  const rebound = detail.binding.workflowVersionId !== detail.run.workflowVersionId;
  const session = detail.binding.sessionName;
  const version = `${detail.summary.workflowName} v${detail.summary.workflowVersion}`;
  const body = rebound
    ? `${session} is bound to a different published version than the ${version} this run used,`
      + " so the new run uses the bound one. It reads that session's current diff and"
      + " transcript, starts a NEW run and spends model tokens; this finished run stays in"
      + " history."
    : `This reads ${session}'s current diff and transcript, then runs every reviewer in`
      + ` ${version} against that fresh evidence. It starts a NEW run and spends model tokens;`
      + " this finished run stays in history.";
  return {
    id: "run-again",
    kind: "run-again",
    label: preview ? "Preview this review again" : "Run this review again",
    tooltip: "Capture fresh evidence from the session and start a new run of this workflow",
    path: `/api/workflow-bindings/${encodeURIComponent(detail.binding.id)}/submit`,
    body: {},
    // Confirmed, because it spends model tokens and creates a run. NOT phrase-gated: the
    // phrase exists for the two actions that abandon work, and this one only adds.
    confirm: {
      title: preview ? "Preview this review again" : "Run this review again",
      body,
      confirmLabel: preview ? "Preview again" : "Run again",
      confirmHint: "Starts a new run against the same session",
      captureEvidence: true,
    },
  };
}

const RESUBMIT_MOVES = {
  unchanged: "resubmit-unchanged",
  capture: "retry-repository-capture",
  fresh: "resubmit",
} as const;

export function freshReviewParameters(expectedSubmissionId: string | undefined) {
  return { resubmitUnchanged: true, ...(expectedSubmissionId ? { expectedSubmissionId } : {}) };
}

export function resubmitMoveName(input: { resubmitUnchanged?: boolean; captureSubmissionId?: string; expectedSubmissionId?: string }) {
  return input.resubmitUnchanged && !input.expectedSubmissionId ? RESUBMIT_MOVES.unchanged
    : input.captureSubmissionId ? RESUBMIT_MOVES.capture : RESUBMIT_MOVES.fresh;
}

export function runNextMove(detail: WorkflowRunDetail): RunNextMove | null {
  const recovery = detail.summary.recovery;
  const primary = recovery?.primary;
  if (!recovery || !primary || !recovery.operations.includes(primary)) return null;
  const preview = detail.binding.deliveryMode !== "live";
  if (primary === "run-again") return runAgainMove(detail, preview);
  if (primary === "prepare-pr" || primary === "recheck-inspector") {
    const gateActions = inspectorGateActions(detail);
    const prepare = gateActions.find((action) => action.kind === "prepare-pr");
    if (primary === "prepare-pr" && prepare) {
      return {
        id: prepare.id,
        kind: "prepare-pr",
        label: "Ask the session to open a PR",
        tooltip: prepare.tooltip,
        path: runPath(detail, "prepare-pr"),
        body: {},
        confirm: null,
      };
    }
    const recheck = gateActions.find((action) => action.kind === "recheck-inspector");
    if (primary === "recheck-inspector" && recheck) {
      const retry = inspectorRetry(detail);
      return {
        id: recheck.id,
        kind: "recheck-inspector",
        label: retry ? recheck.label : "Check again",
        tooltip: recheck.tooltip,
        path: runPath(detail, "recheck-inspector"),
        body: retry ?? {},
        confirm: null,
      };
    }
    return null;
  }

  if (primary === "retry") {
    if (detail.summary.actionWait === "awaiting_pull_request") {
      return {
        id: "retry",
        kind: "retry",
        label: "Recheck pull request",
        tooltip: "Check GitHub for the reviewed pull request without starting another review",
        path: runPath(detail, "retry"),
        body: {},
        confirm: null,
      };
    }
    // A refused action packet: nothing was typed, so Retry sends that same instruction once.
    if (sessionActionRedeliveryOffered(detail)) {
      return {
        id: "retry",
        kind: "retry",
        label: "Send the action again",
        tooltip: "The action's instruction was refused before it reached the session, so nothing"
          + " was typed - send it once more without spending a repair round",
        path: runPath(detail, "retry"),
        body: {},
        confirm: null,
      };
    }
    // The daemon offers `retry` for a session action blocked only because its session was
    // away, too. Nothing failed there, so it must not read as a provider call.
    if (detail.run.currentPhase === "session_action_blocked") {
      return {
        id: "retry",
        kind: "retry",
        label: "Check the action again",
        tooltip: "The session was away when this action was observed - look at its turn again"
          + " without spending a repair round",
        path: runPath(detail, "retry"),
        body: {},
        confirm: null,
      };
    }
    const infrastructure = workflowInfrastructureFailure({
      status: detail.run.status, phase: detail.run.currentPhase, gateState: detail.run.gateState,
    });
    return {
      id: "retry",
      kind: "retry",
      label: "Retry the failed call",
      tooltip: detail.run.currentPhase === "command_action_required"
        ? "Resolve the reported Command problem before retrying this check on the same snapshot"
        : "Retry the execution that failed.",
      path: runPath(detail, "retry"),
      body: infrastructure ? { nodeAttemptId: infrastructure.failedAttemptId } : {},
      confirm: null,
    };
  }

  if (primary === "grant-rounds") return grantRoundsMove(detail, recovery.grantRounds);

  // Everything below is a resubmission, so the manager's own refusals decide first. Where it
  // refuses, the move is `null` and `runNoMoveReason` turns the refusal into the sentence.
  const availability = recovery.resubmit;
  if (!availability || availability.refusal !== null) return null;

  /*
   * The unchanged-evidence recovery, offered only once the refusal has actually happened.
   *
   * It is not a co-equal twin of the fresh resubmission beforehand: it exists solely to answer
   * `workflow_unchanged_evidence`, and the manager persists that refusal as a run phase, so the
   * affordance is durable across a remount rather than held in component state.
   */
  if (primary === "resubmit-unchanged") {
    const latestSubmissionId = orderedSubmissions(detail).at(-1)?.id ?? null;
    const reusedImageCount = latestSubmissionId
      ? detail.evidenceImages?.find((group) => group.submissionId === latestSubmissionId)?.images.length ?? 0
      : 0;
    /*
     * The pre-capture refusal reads differently because it refused a different thing.
     *
     * `unchanged_evidence` refused a snapshot that had already been taken, so its sentence is
     * about reusing that snapshot and the images frozen into it. `unchanged_repository`
     * refused before any of that existed: nothing was captured, nothing was frozen, and no
     * round was spent. Telling that operator about reused images would describe a submission
     * they do not have, so this arm states what the daemon actually compared - the tree - and
     * what proceeding will cost.
     */
    const repositoryOnly = availability.unchanged === "repository";
    if (repositoryOnly) {
      return {
        id: RESUBMIT_MOVES.unchanged,
        kind: "resubmit-unchanged",
        label: preview ? "Preview unchanged" : "Review it anyway",
        tooltip: "Review the same commit and working tree the last round already reviewed",
        path: runPath(detail, "resubmit"),
        body: { resubmitUnchanged: true },
        confirm: {
          title: preview ? "Preview unchanged work" : "Review unchanged work",
          body: `The repository has not changed since round ${detail.summary.round} - same`
            + " commit, same working tree, no new evidence registered. Reviewing it again runs"
            + " every reviewer from the top against identical code, which will usually return"
            + " the same verdicts, and it spends one repair round."
            + " Do it when the transcript itself is the evidence, such as a manual"
            + " verification you have just carried out.",
          confirmLabel: preview ? "Preview unchanged" : "Review it anyway",
          confirmHint: "Spends one repair round on work that has not moved",
        },
      };
    }
    return {
      id: RESUBMIT_MOVES.unchanged,
      kind: "resubmit-unchanged",
      label: preview ? "Preview unchanged" : "Review this snapshot anyway",
      tooltip: "Run the review again against the evidence snapshot already taken",
      path: runPath(detail, "resubmit"),
      body: { resubmitUnchanged: true },
      confirm: {
        title: preview ? "Preview unchanged evidence" : "Submit unchanged evidence",
        body: "This runs every reviewer again against the snapshot already taken, so"
          + " nothing about the work under review has changed since the last round."
          + ` It reuses exactly ${reusedImageCount} image${reusedImageCount === 1 ? "" : "s"};`
          + " no new image evidence can be added to this replay.",
        confirmLabel: preview ? "Preview unchanged" : "Submit unchanged",
        confirmHint: availability.requestId
          ? "Reviews this snapshot in the same round"
          : "Starts a new round against the existing evidence snapshot",
      },
    };
  }

  if (primary !== "resubmit") {
    const _unsupported: never = primary;
    return null;
  }
  if (availability.captureSubmissionId || availability.requestId) {
    return {
      id: RESUBMIT_MOVES.capture, kind: "resubmit", label: "Retry repository capture",
      tooltip: "Capture the checkout again using this round’s reserved evidence",
      path: runPath(detail, "resubmit"),
      body: {
        ...(availability.captureSubmissionId ? { captureSubmissionId: availability.captureSubmissionId } : {}),
        ...(availability.requestId ? { requestId: availability.requestId } : {}),
      },
      confirm: null,
    };
  }
  return freshRoundMove(detail, availability.resuming);
}

export function captureAlternativeMove(detail: WorkflowRunDetail): RunNextMove | null {
  const recovery = detail.summary.recovery;
  if (recovery?.primary !== "resubmit" || !recovery.operations.includes("resubmit") || !recovery.resubmit?.captureSubmissionId) return null;
  if (recovery.operations.includes("grant-rounds")) return grantRoundsMove(detail, recovery.grantRounds);
  return recovery.resubmit.freshRoundAvailable ? freshRoundMove(detail, recovery.resubmit.resuming) : null;
}

function grantRoundsMove(detail: WorkflowRunDetail, rounds: number): RunNextMove {
  const spentCondition = spentInspectorGateCondition(detail);
  const adoptCleanHead = spentCondition?.kind === "clean_exact_head";
  const label = adoptCleanHead
    ? "Adopt clean Inspector head"
    : rounds === 1 ? "Grant one more round" : `Grant ${rounds} more rounds`;
  return {
    id: "grant-rounds",
    kind: "grant-rounds",
    label,
    tooltip: adoptCleanHead
      ? "Resume the audited Inspector-only path so the daemon can revalidate and adopt this exact head"
      : "Raise this run's repair budget so the review can continue",
    path: runPath(detail, "grant-rounds"),
    body: { rounds },
    confirm: {
      title: adoptCleanHead
        ? "Adopt the clean Inspector head"
        : rounds === 1 ? "Grant one more repair round" : `Grant ${rounds} more repair rounds`,
      body: adoptCleanHead
        ? `Current Inspector reports ${shortHead(spentCondition.headSha)} as the exact open head, reviewed live with no open findings. This grants ${rounds === 1 ? "one repair round" : `${rounds} repair rounds`} through the existing audited path; the browser does not pass the gate. The daemon revalidates the head, creates the immutable Inspector-only submission, and only then may complete the workflow.`
        : detail.summary.recovery?.resubmit?.captureSubmissionId
          ? "Granting rounds lets you start a fresh capture with new evidence. You can still retry the current capture with its reserved evidence."
        : "This run used every repair round its budget allowed, so it stopped and will"
          + " not restart on its own - and while it is stopped its pull request cannot merge."
          + ` Granting ${rounds === 1 ? "one" : rounds} more lets the review carry on from`
          + " where it left off.",
      confirmLabel: adoptCleanHead ? "Adopt clean head" : "Grant the rounds",
      confirmHint: adoptCleanHead
        ? "Raises this run's budget and reuses the audited Inspector evaluator"
        : "Raises this run's budget only",
      danger: false,
    },
  };
}

function freshRoundMove(detail: WorkflowRunDetail, resuming: boolean): RunNextMove {
  const preview = detail.binding.deliveryMode !== "live";
  const nextRound = detail.summary.round + 1;
  const retryRefusal = detail.summary.recovery?.retryRefusal;
  const needsFreshReview = detail.inspectorGate?.state.waitReason === "reviewed_tree_changed";
  return {
    // A new submission, including a refinement in the same round, gives the action a new key.
    id: `resubmit:${detail.summary.recovery?.resubmit?.expectedSubmissionId ?? nextRound}`,
    kind: "resubmit",
    /*
     * It opens the NEXT round. It does not resume the one that stopped, and saying so was a
     * promise the server never made: `manager.resubmit` computes `latest.round + 1` for a
     * blocked run and a waiting one alike, and the graph re-runs from Session with an empty
     * attempt slate, so every reviewer that passed last round runs again.
     *
     * The old copy - "resume this run where it stalled" - read as though the stopped round
     * picked up where it left off, which made the round it actually spends look like a bug
     * rather than the documented cost. The action id one line above always knew the number.
     */
    label: retryRefusal ? "Resubmit" : needsFreshReview ? "Review pushed head" : preview ? "Preview fresh evidence" : `Start repair round ${nextRound}`,
    tooltip: retryRefusal ?? "Re-read the session's current diff and run every reviewer again from the top",
    path: runPath(detail, "resubmit"),
    body: freshReviewParameters(detail.summary.recovery?.resubmit?.expectedSubmissionId),
    confirm: {
      title: needsFreshReview ? "Review pushed head" : preview ? "Preview fresh evidence" : `Start repair round ${nextRound}`,
      body: "This re-reads the bound session, takes a fresh immutable evidence submission,"
        + " and runs every reviewer again from the top - including the ones that passed."
        + (resuming
          ? " The run is stopped, so this is what restarts it, and it spends one repair round."
          : " It spends one repair round.")
        + (needsFreshReview
          ? " The pushed head needs fresh review even though the checkout has not changed since publication."
          : workflowResubmitRerunsWithheldChecks(detail.run)
            ? " The checks withheld for worktree cleanup run again even if the repository has not moved."
            : " The review runs even if the repository has not moved since the last round."),
      confirmLabel: preview ? "Preview fresh evidence" : `Start round ${nextRound}`,
      confirmHint: "Captures the session again with this image evidence packet",
      captureEvidence: true,
    },
  };
}

/** The short full object id used in a confirmation without importing presentation JSX. */
function shortHead(head: string): string {
  return head.length > 12 ? head.slice(0, 12) : head;
}

// ---- the session path ------------------------------------------------------------------------

/**
 * The id prefix of the hidden recovery note's queued turn. Daemon-written, so the agent's prompt
 * hook never takes it for the operator's Goal and it is recorded with `workflow` authorship.
 */
export const WORKFLOW_RECOVERY_NOTE_TURN_PREFIX = "workflow-recovery-note:";

/** A PR packet shares workflow authorship but belongs only to its original conversation. */
export const WORKFLOW_PUBLISH_TURN_PREFIX = WORKFLOW_RECOVERY_NOTE_TURN_PREFIX + "publish:";

/** The label of the option that leaves the run as it is. */
export const RECOVERY_LEAVE_BLOCKED_LABEL = "Leave blocked";

/** The one request a session passes to `trigger_workflow_action`; a subset of its schema. */
export interface RecoveryMoveRequest {
  action: "grant-rounds" | "retry" | "resubmit" | "prepare-pr" | "recheck-inspector";
  runId: string;
  parameters: { requestId: string } & Record<string, string | number | boolean>;
}

export type RecoveryChoiceAvailability =
  | { mode: "session"; request: RecoveryMoveRequest }
  | { mode: "dashboard-only"; reason: string };

/** One recovery move as a session reads it: the dashboard's own wording, plus how to run it. */
export type RecoveryChoice = {
  /** The dashboard move's id, stable across both surfaces. */
  id: RunActionId;
  role: "primary" | "alternative";
  kind: RunNextMove["kind"] | "skip-judge";
  label: string;
  explanation: string;
  confirmation: RecoveryConfirm | null;
} & RecoveryChoiceAvailability;

export interface RecoveryChoices {
  runId: string;
  phase: string;
  round: number;
  /**
   * The identity of what is on offer: run, phase, round and the moves. A question carries it, so
   * it is withdrawn the moment the offer changes - including a grant, which keeps the same phase
   * and round but offers a different move. The note's own dedupe is coarser (run, phase, round).
   */
  key: string;
  choices: RecoveryChoice[];
  /** No question when the Inbox owns the stop or the only moves require the dashboard. */
  ask: {
    question: string;
    context: string;
    options: Array<{ label: string; detail: string; recommended?: boolean }>;
  } | null;
  instructions: string;
}

/**
 * The typed action a move runs as, per move kind. Exhaustive over `RunNextMove["kind"]`, so a new
 * kind fails to compile until someone decides whether a session may run it; `null` is dashboard
 * only. The route itself stays the descriptor's `path`, and a test pins that
 * `workflowActionPath(request)` reaches that same path.
 */
const ACTION_BY_KIND: Record<RunNextMove["kind"], RecoveryMoveRequest["action"] | null> = {
  "grant-rounds": "grant-rounds",
  retry: "retry",
  resubmit: "resubmit",
  "resubmit-unchanged": "resubmit",
  "prepare-pr": "prepare-pr",
  "recheck-inspector": "recheck-inspector",
  "run-again": null,
};

/**
 * What the Inspector verdict contributes to an offer's identity, so an offer made while the head
 * read clean is a different offer once a push changes it, even though both are the same grant.
 */
export function recoveryOfferTag(detail: WorkflowRunDetail): string {
  const { status, currentPhase: phase, gateState } = detail.run;
  const retry = inspectorRetry(detail);
  if (retry) return `inspector-${retry.retryAt}`;
  const infrastructure = workflowInfrastructureFailure({ status, phase, gateState });
  if (infrastructure) return infrastructure.failedAttemptId;
  const condition = spentInspectorGateCondition(detail);
  if (!condition) return "";
  return condition.kind === "clean_exact_head"
    ? `clean-${condition.headSha.slice(0, 12)}`
    : `spent-${condition.kind}`;
}

/** The identity of one stop: the same run, phase and round is the same stop. */
export function recoveryKey(runId: string, phase: string, round: number): string {
  return `${runId}:${phase}:${round}`;
}

/** A fixed session message has no HTTP replay key, but still names a move at one stop. */
export function recoveryRequestId(stopKey: string, moveId: string, request?: AttentionRequest): string {
  return request && "requestId" in request.parameters ? request.parameters.requestId : `recovery-${stopKey}-${moveId}`;
}

/**
 * Whether a request id is one `requestFor` minted for this run, at any stop. The id starts with
 * `recovery-` and the run's `recoveryKey`, so this is the one place that format is read back.
 */
export function isRecoveryRequestOfRun(requestId: string, runId: string): boolean {
  return requestId.startsWith(`recovery-${runId}:`);
}

/** The marker a question carries so the daemon can find and withdraw it once the run moves on. */
export function recoveryQuestionMarker(key: string): string {
  return `[workflow-recovery:${key}]`;
}

/**
 * Every stop a question's text names, so a withdrawal can compare against the current one.
 *
 * The marker is read only when it stands alone on its own line, the way `recoveryChoicesFor`
 * writes it, so a diff or plan that merely quotes the syntax inside a sentence or a code line is
 * not mistaken for a recovery question.
 */
export function recoveryKeysIn(text: string): string[] {
  return [...text.matchAll(/^[ \t]*\[workflow-recovery:([^\]\s]+)\][ \t]*$/gm)].map((match) => match[1]!);
}

function requestFor(detail: WorkflowRunDetail, move: RunNextMove, action: RecoveryMoveRequest["action"]): RecoveryMoveRequest {
  // Deterministic, so a retry after a lost response is the same intent and the daemon answers it
  // with the move that already ran. A new stop (another phase or round) is a new intent, and so
  // is the same move offered under a different Inspector verdict (the `@tag` suffix).
  const tag = recoveryOfferTag(detail);
  // A retry is a new intent after every failure it makes. A queued retry adds an attempt, so the
  // attempt count moves; a re-armed session packet reopens the same attempt instead, so its
  // refused delivery's update time (which moves on every refusal) tells the failures apart. A
  // lost response resends the same values, so replay holds.
  const refusedAt = Math.max(0, ...detail.deliveries.filter((d) => d.state === "refused").map((d) => d.updatedAt));
  const failure = move.kind === "retry" ? `#${detail.attempts.length}${refusedAt > 0 ? `.${refusedAt}` : ""}` : "";
  // Read back by `isRecoveryRequestOfRun`: keep the `recovery-<runId>:` prefix.
  const derived = recoveryRequestId(recoveryKey(detail.run.id, detail.run.currentPhase, detail.summary.round), move.id + failure)
    .slice(0, 150) + (tag ? `@${tag}` : "");
  const daemonKey = move.kind === "resubmit-unchanged"
    ? detail.summary.recovery?.resubmit?.requestId ?? null
    : null;
  const { requestId: bodyRequestId, ...rest } = move.body as Record<string, string | number | boolean>;
  return {
    action,
    runId: detail.run.id,
    parameters: { ...rest, requestId: typeof bodyRequestId === "string" ? bodyRequestId : daemonKey ?? derived },
  };
}

function choiceFor(detail: WorkflowRunDetail, move: RunNextMove, role: RecoveryChoice["role"]): RecoveryChoice {
  const action = ACTION_BY_KIND[move.kind];
  const confirmation = move.confirm;
  const freshResubmit = action === "resubmit" && confirmation?.captureEvidence;
  const nextRound = detail.summary.round + 1;
  const label = freshResubmit && !detail.summary.recovery?.retryRefusal ? `Start repair round ${nextRound} without image uploads` : move.label;
  const base = {
    id: move.id,
    role,
    kind: move.kind,
    label,
    explanation: move.tooltip,
    confirmation: freshResubmit ? {
      ...confirmation,
      title: label,
      confirmLabel: `Start round ${nextRound}`,
      confirmHint: "Captures fresh evidence without new image uploads",
    } : confirmation,
  };
  // The confirmation can offer optional image uploads alongside an executable resubmit.
  return action
    ? { ...base, mode: "session", request: requestFor(detail, move, action) }
    : { ...base, mode: "dashboard-only", reason: "The dashboard performs this move; it has no session action." };
}

/** The judge-limit pause's one move, as the dashboard words it. The legacy question leaves this choice to the dashboard. */
function judgeSkipChoice(persona: string, role: RecoveryChoice["role"]): RecoveryChoice {
  return {
    id: "skip-judge",
    role,
    kind: "skip-judge",
    label: "Skip judge and continue",
    explanation: `${persona} reached its repair limit. Leave this judge out for the rest of the run and continue the review.`,
    confirmation: null,
    mode: "dashboard-only",
    reason: "Skipping a judge is done from the run page in the Workflows tab.",
  };
}

/**
 * The choices a blocked or spent run offers its owning session. A stale action with
 * no affordable review returns instructions alone so MCP can explain the refusal.
 *
 * Built from the moves the dashboard draws (`runNextMove` and `captureAlternativeMove`).
 * The session's fresh resubmit wording describes running without the optional image uploads.
 */
export function recoveryChoicesFor(detail: WorkflowRunDetail, inboxCards = false, stageLedger = false): RecoveryChoices | null {
  if (detail.run.status !== "blocked") return null;
  if (detail.summary.infrastructureFailure?.retryAt != null) return null;
  // A second question can hold the very session whose repair the engine is awaiting.
  if (workflowPreparationRecovery({ status: detail.run.status, phase: detail.run.currentPhase,
    gateState: detail.run.gateState ?? null })?.state === "pending") return null;
  const primary = runNextMove(detail);
  const alternative = captureAlternativeMove(detail);
  const judge = workflowJudgeRepairBlock(detail.run);
  const choices = [
    // The dashboard draws this first, beside whatever move the run has. Keep it out of the legacy session ask.
    ...(judge && !stageLedger ? [judgeSkipChoice(judge.persona, primary ? "alternative" : "primary")] : []),
    ...(primary ? [choiceFor(detail, primary, "primary")] : []),
    ...(alternative ? [choiceFor(detail, alternative, "alternative")] : []),
  ];
  const phase = detail.run.currentPhase;
  const round = detail.summary.round;
  if (choices.length === 0) {
    const instructions = detail.summary.recovery?.retryRefusal;
    const runId = detail.run.id;
    return instructions ? { runId, phase, round, key: recoveryKey(runId, phase, round), choices, ask: null, instructions } : null;
  }
  const tag = recoveryOfferTag(detail);
  const key = `${recoveryKey(detail.run.id, phase, round)}:${choices.map((choice) => choice.id.replaceAll(/\s/g, "_")).join("+")}${tag ? `@${tag}` : ""}`;
  if (inboxCards) {
    return { runId: detail.run.id, phase, round, key, choices, ask: null, instructions: INBOX_HANDOFF };
  }
  const runnable = choices.filter((choice) => choice.mode === "session");
  const dashboardOnly = choices.filter((choice) => choice.mode === "dashboard-only");
  if (!runnable.length) {
    const moves = dashboardOnly.map(choice => `“${choice.label}”`).join(" or ");
    return {
      runId: detail.run.id, phase, round, key, choices, ask: null,
      instructions: `Tell the operator once that round ${round} stopped (${blockedPhaseClause(phase)}). `
        + `Open Workflows > Runs (#/runs/${encodeURIComponent(detail.run.id)}) and review ${moves} there. `
        + "Do not file a question or run a recovery action.",
    };
  }
  const lines = choices.map((choice) =>
    `- **${choice.label}**${choice.mode === "dashboard-only" ? " (dashboard only)" : ""}: ${choice.explanation}`
    + (choice.confirmation ? `\n  ${choice.confirmation.body}` : "")
    + (choice.mode === "dashboard-only" ? `\n  Not available here: ${choice.reason}` : ""));
  const failure = workflowCaptureFailure({ status: detail.run.status, phase, gateState: detail.run.gateState ?? null });
  const context = [
    `Workflow "${detail.summary.workflowName}" stopped in round ${round}: ${blockedPhaseClause(phase)}.`,
    "",
    ...(failure && isRetryableRepositoryCaptureCode(failure.code) ? [failure.error, ""] : []),
    ...lines,
    ...(dashboardOnly.length > 0 ? ["", "Choose a dashboard-only move in the Workflows tab; this card cannot run it."] : []),
    "",
    recoveryQuestionMarker(key),
  ].join("\n");
  return {
    runId: detail.run.id,
    phase,
    round,
    key,
    choices,
    ask: {
      question: `Workflow run ${detail.summary.workflowName} is stopped. How should it continue?`,
      context,
      options: [
        ...runnable.map((choice) => ({
          label: choice.label,
          detail: choice.explanation,
          ...(choice.role === "primary" ? { recommended: true } : {}),
        })),
        { label: RECOVERY_LEAVE_BLOCKED_LABEL, detail: "Change nothing; the run stays stopped." },
      ],
    },
    instructions: "Ask the operator with request_input using `ask` verbatim. Run a choice only when the operator"
      + " picked its label, by passing its `request` unchanged to trigger_workflow_action; never run one the"
      + " operator did not choose. Leave blocked, or a dashboard-only move, means do nothing here. If the action"
      + " is refused because the run has already moved, report that it was already handled and stop.",
  };
}

/**
 * The words of the hidden note, sent once per stop to the session that owns the run.
 *
 * It names the run and says where the choices are; it never carries a move to run. The agent
 * follows the current instructions, leaving the question to the Inbox when cards are enabled.
 */
export function recoveryNoteText(choices: RecoveryChoices, workflowName: string): string {
  return `Mission Control note: your workflow run "${workflowName}" (run ${choices.runId}) stopped in round`
    + ` ${choices.round} and offers ${choices.choices.length === 1 ? "a recovery move" : "recovery moves"}.`
    + " Read it with get_workflow_run; follow the current `recoveryChoices.instructions`."
    + (choices.instructions === INBOX_HANDOFF ? ` ${INBOX_HANDOFF}`
      : choices.ask === null ? " If still dashboard-only, give the operator directions without filing a question."
      : " Only if `recoveryChoices.ask` is present, use it with request_input and run only the move they choose.")
    + " Do nothing else about this note.";
}

const INBOX_HANDOFF = "Your operator has been asked in the Mission Control Inbox. Do not file a recovery question; carry on or wait.";

// `recoveryNoteText`'s fixed words, with the run's name, id and round left open.
const RECOVERY_NOTE_SHAPE = new RegExp("^Mission Control note: your workflow run \"[\\s\\S]*\" \\(run [^\\s)]+\\)"
  + " stopped in round \\d+ and offers (?:a recovery move|recovery moves)\\."
  + " Read it with get_workflow_run;[\\s\\S]* Do nothing else about this note\\.$");

/**
 * Whether `text` is a note `recoveryNoteText` wrote, by its fixed wording around the run's name,
 * id and round. Workflow context capture keeps such a turn out of the human decisions: the note
 * reaches the session through the outbox, not as a workflow delivery, so it has no delivery
 * receipt to identify its turn by.
 */
export function isRecoveryNoteText(text: string): boolean {
  return RECOVERY_NOTE_SHAPE.test(text.trim());
}

/** A durable receipt takes precedence over the bounded detail, including an explicit miss. */
export function recoveryOfferIsStale(
  detail: WorkflowRunDetail, requestId: string, { accepted, action, stageLedger }: { accepted?: boolean; action?: string; stageLedger?: boolean } = {},
): boolean {
  if (!requestId.startsWith("recovery-")) return false;
  if (accepted ?? requestAccepted(detail, requestId)) return false;
  // An unaccepted request must be exactly one of the runnable choices on offer now. The id names
  // the run, phase, round, move and verdict it was made under, so a request left over from an
  // earlier stop never matches a later one, even when both have an empty verdict tag.
  // That includes a run that is no longer stopped: it offers nothing, so nothing unaccepted is
  // current, and a grant made under the old stop cannot reach a budget write.
  if (detail.summary.attention && workflowAttentionMoves(detail, {
    publishable: detail.summary.publishable ?? null, canMessage: true, stageLedger,
  }).some(move => move.mode === "session" && move.request && (!action || move.request.action === action)
    && "requestId" in move.request.parameters && move.request.parameters.requestId === requestId)) return false;
  const offered = recoveryChoicesFor(detail, false, stageLedger)?.choices ?? [];
  return !offered.some((choice) => choice.mode === "session" && (!action || choice.request.action === action) && choice.request.parameters.requestId === requestId);
}

/** Whether a question's marker still names exactly what the run offers now. */
export function recoveryMarkerIsCurrent(detail: WorkflowRunDetail, markerKey: string): boolean {
  const offer = recoveryChoicesFor(detail);
  return Boolean(offer?.ask && offer.key === markerKey);
}

function requestAccepted(detail: WorkflowRunDetail, requestId: string): boolean {
  return detail.events.some((event) => {
    const payload = event.payload;
    return typeof payload === "object" && payload !== null && !Array.isArray(payload)
      && (payload as Record<string, unknown>).requestId === requestId;
  }) || detail.submissions.some((submission) =>
    submission.triggerKey === requestId || submission.triggerKey.endsWith(`:${requestId}`));
}

export type WorkflowDeliveryResolution =
  | "mark_delivered"
  | "discard_and_new_round";

export interface DeliveryAction extends RunActionDescriptor {
  kind: "resolve-delivery";
  deliveryId: WorkflowDelivery["id"];
  resolution: WorkflowDeliveryResolution;
  confirm: RecoveryConfirm;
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

export const READINESS_OVERRIDE_REASON = "Proceed to review with unresolved evidence readiness gaps.";

export type AttentionRequest =
  | RecoveryMoveRequest
  | { action: "submit"; bindingId: string; parameters: { requestId: string } }
  | { action: "inbox-message"; sessionId: string; parameters: { kind: "continue" | "push"; runId: string } }
  | { action: "skip-stage"; runId: string; parameters: SkipWorkflowStage }
  | { action: "cancel-and-publish"; runId: string; parameters: { requestId: string } }
  | { action: "set-nodes-disabled"; runId: string; parameters: { requestId: string; nodeIds: string[]; disabled: true } }
  | { action: "recover-evidence" | "retry-evidence-readiness" | "override-evidence-readiness";
      runId: string; submissionId: string; parameters: { requestId: string; reason?: string; acknowledgedRisk?: true } }
  | { action: "resolve-delivery" | "retry-delivery"; deliveryId: string;
      parameters: { requestId: string; resolution?: "mark_delivered" | "discard_and_new_round";
        expectedSessionId?: string; expectedNoteKey?: string; confirmation?: string } };

/** Stable event names omit the per-round and per-delivery suffixes of displayed move IDs. */
export type RecoveryMoveName = WorkflowRecoveryOperation | ReturnType<typeof resubmitMoveName>
  | Exclude<AttentionRequest["action"], "submit" | "inbox-message" | "resolve-delivery">
  | WorkflowDeliveryResolution | InboxMessageKind;

export interface WorkflowAttentionMove {
  id: string;
  label: string;
  request: AttentionRequest | null;
  input: "grant-count" | "evidence-packet" | null;
  link: string | null;
  mode: "session" | "dashboard-only";
  nextRound?: number;
  skipStage?: { nodeId: string; round: number };
  explanation?: string;
  reason?: string;
}

export interface WorkflowAttentionFacts {
  publishable: boolean | null;
  canMessage: boolean;
  stageLedger?: boolean;
}

/** The messages a stop can offer to send its session, each with what it asks for. */
const MESSAGE_MOVES = {
  continue: { label: "Continue", explanation: "Asks the session to carry on with this step." },
  push: { label: "Tell it to push", explanation: "Asks the session to push its commits." },
} satisfies Partial<Record<InboxMessageKind, { label: string; explanation: string }>>;

/** Ordered for this exact stop. Labels never opt out of the server's fresh publication check. */
export function workflowAttentionMoves(detail: WorkflowRunDetail, facts: WorkflowAttentionFacts): WorkflowAttentionMove[] {
  const { attention, recovery, phase, status } = detail.summary;
  if (!attention) return [];
  const { id: runId } = detail.run;
  const { sessionId, noteKey } = detail.binding;
  const moves: WorkflowAttentionMove[] = [];
  const stopKey = attention.stopKey;
  const key = (id: string) => recoveryRequestId(stopKey, id);
  function add(id: string, label: string, request: AttentionRequest, input: WorkflowAttentionMove["input"] = null,
    mode: WorkflowAttentionMove["mode"] = "session") {
    if (!moves.some(move => move.id === id)) moves.push({ id, label, request, input, mode, link: null });
  }
  function descriptor(move: RunNextMove | null) {
    if (!move) return;
    const action = ACTION_BY_KIND[move.kind];
    const request: AttentionRequest = action ? requestFor(detail, move, action)
      : { action: "submit", bindingId: detail.binding.id, parameters: { requestId: key(move.id) } };
    const nextRound = facts.stageLedger && request.action === "resubmit" && move.kind === "resubmit"
      && move.confirm?.captureEvidence && move.id !== RESUBMIT_MOVES.capture;
    if (nextRound) {
      const revision = detail.summary.updatedAt;
      const guarded = { ...request, parameters: { ...request.parameters,
        requestId: recoveryRequestId(recoveryKey(runId, phase, detail.summary.round), `next-${revision}`),
        expectedInboxStopKey: stopKey, expectedInboxRevision: revision,
      } };
      moves.push({
        id: "start-next-round", label: recovery?.retryRefusal ? "Resubmit" : "Start next round", request: guarded, input: null, mode: "session", link: null,
        nextRound: detail.summary.round + 1,
        explanation: "Captures current evidence and spends one repair round with the currently enabled stages.",
      });
      // Attaching a packet remains an explicit alternative to starting with current evidence.
      request.parameters.expectedInboxStopKey = stopKey;
      request.parameters.expectedInboxRevision = revision;
    }
    const input = move.confirm?.captureEvidence ? "evidence-packet" : move.kind === "grant-rounds" ? "grant-count" : null;
    const label = nextRound && recovery?.retryRefusal ? "Attach evidence" : move.kind === "run-again" ? "Run again" : move.label;
    add(move.id, label, request, input,
      input === "evidence-packet" ? "dashboard-only" : "session");
    const offered = moves.find((candidate) => candidate.id === move.id);
    if (offered) offered.explanation = move.tooltip;
  }
  function message(kind: keyof typeof MESSAGE_MOVES) {
    if (!sessionId || !facts.canMessage) return;
    moves.push({ id: kind, ...MESSAGE_MOVES[kind], request: { action: "inbox-message", sessionId, parameters: { kind, runId } },
      input: null, link: null, mode: "dashboard-only" });
  }

  if (attention.need === "hard") {
    const judge = workflowJudgeRepairBlock(detail.run);
    if (judge && !facts.stageLedger) {
      const choice = judgeSkipChoice(judge.persona, "primary");
      add(choice.id, choice.label, { action: "set-nodes-disabled", runId,
        parameters: { requestId: key(choice.id), nodeIds: [judge.nodeId], disabled: true } });
    }
    descriptor(runNextMove(detail));
    descriptor(captureAlternativeMove(detail));
    if (phase === "capture_interrupted") {
      const latest = orderedSubmissions(detail).at(-1);
      const exception = detail.stageExceptions?.find(operation => operation.submissionId === latest?.id);
      if (exception && latest?.status === "failed") {
        const id = `retry-stage:${exception.nodeId}`;
        add(id, `Retry reserved round ${exception.round}`, {
          action: "skip-stage", runId, parameters: stageExceptionReplay(exception),
        });
        const move = moves.find(candidate => candidate.id === id)!;
        move.explanation = `Retries the reserved round without another grant. ${exception.name} remains excluded for the rest of this run.`
          + (exception.exclusions.length ? ` This run also excludes ${exception.exclusions.join(", ")}.` : "");
      }
    }
    const skip = facts.stageLedger && stageExceptionOffer(detail);
    if (skip) {
      if (!skip.parameters.grant && !moves.some(move => move.nextRound !== undefined)) {
        moves.push({
          id: "start-next-round", label: "Start next round", input: null, mode: "session", link: null,
          nextRound: skip.round,
          explanation: "Captures current evidence and spends one repair round with the currently enabled stages.",
          request: { action: "resubmit", runId, parameters: {
            requestId: key(`next-${detail.summary.updatedAt}`), resubmitUnchanged: true,
            expectedSubmissionId: skip.attempt.submissionId, expectedInboxStopKey: stopKey,
            expectedInboxRevision: detail.summary.updatedAt,
          } },
        });
      }
      const id = `skip-stage:${skip.node.id}`;
      add(id, `Skip ${verdictAuthor(skip.node)} and rerun`, { action: "skip-stage", runId, parameters: skip.parameters });
      const offered = moves.at(-1)!;
      offered.skipStage = { nodeId: skip.node.id, round: skip.round };
      offered.explanation = skip.explanation + ` Reduced coverage. ${verdictAuthor(skip.node)} will be unverified.`;
    }
    if (detail.evidenceRecovery) {
      const { submissionId, label } = detail.evidenceRecovery;
      add("recover-evidence", label, { action: "recover-evidence", runId, submissionId,
        parameters: { requestId: key("recover-evidence") } });
    }
    if (phase === "delivery_uncertain" || phase === "delivery_refused") {
      for (const delivery of detail.deliveries) {
        const deliveryId = delivery.id;
        const target = sessionId && { expectedSessionId: sessionId, expectedNoteKey: noteKey };
        if (phase === "delivery_refused" && delivery.state === "refused" && !delivery.freshReviewCause && target) {
          add(`delivery:${deliveryId}:retry`, "Retry refused delivery", { action: "retry-delivery", deliveryId,
            parameters: { ...target, requestId: key(`retry-${deliveryId}-${delivery.updatedAt}`) } });
        }
        if (phase !== "delivery_uncertain" || delivery.state !== "uncertain") continue;
        const inspectorOnly = delivery.kind === "inspector_feedback"
          && workflowInspectorOnlyRepair(detail.version?.completionPolicy, detail.inspectorGate?.state ?? null);
        for (const action of deliveryResolutionActions(delivery, !!target)) {
          const { id, label, resolution, confirm } = action;
          if (action.disabled || (inspectorOnly && resolution === "discard_and_new_round")) continue;
          add(id, label, { action: "resolve-delivery", deliveryId, parameters: {
            requestId: key(id), resolution,
            ...(resolution === "discard_and_new_round" && target ? { ...target, confirmation: confirm.requirePhrase } : {}),
          } });
        }
      }
    }
    const settings = workflowRunPhaseRecognized(phase) && BLOCKED_PHASE_SETTINGS[phase];
    if (settings && (phase !== "command_action_required" || !recovery?.primary)) {
      moves.push({ ...settings, id: "settings", mode: "dashboard-only", request: null, input: null });
    }
  } else {
    if (attention.need === "owed" || attention.need === "failed") descriptor(runNextMove(detail));
    if (status === "waiting_for_session" || status === "waiting_for_action") message("continue");
    if (status === "waiting_for_session" || status === "waiting_for_new_head") message("push");
    if (status === "waiting_for_new_head") message("continue");
    if (attention.need === "stall") descriptor(runNextMove(detail));
  }
  for (const gate of inspectorGateActions(detail)) {
    if (gate.kind === "open-pr") continue;
    add(gate.id, gate.label, { action: gate.kind, runId, parameters: { requestId: key(gate.id) } });
  }
  if (status === "waiting_for_pr") message("continue");
  const latest = orderedSubmissions(detail).at(-1);
  if (latest?.status === "waiting_for_evidence_readiness"
      && (status === "waiting_for_evidence_readiness" || phase === WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE)) {
    const submissionId = latest.id;
    if (status === "waiting_for_evidence_readiness") add("retry-evidence-readiness", "Retry readiness",
      { action: "retry-evidence-readiness", runId, submissionId, parameters: { requestId: key("retry-readiness") } });
    add("override-evidence-readiness", "Override readiness", { action: "override-evidence-readiness", runId, submissionId,
      parameters: { requestId: key("override-readiness"), acknowledgedRisk: true,
        reason: READINESS_OVERRIDE_REASON } });
  }
  const failed = attention.need === "failed";
  const label = facts.canMessage && facts.publishable
    ? failed ? "Tell it to open a PR" : "Cancel and open PR"
    : failed ? "Detach workflow" : "Cancel run";
  add("cancel-and-publish", label, { action: "cancel-and-publish", runId, parameters: { requestId: key("cancel-and-publish") } });
  return moves;
}
