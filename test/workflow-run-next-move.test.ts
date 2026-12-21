import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";
/**
 * What is at stake: the run page must offer the ONE thing a run needs, and never a disabled
 * button standing in for an explanation.
 *
 * The header used to assemble its own controls inline, so "which control does this state get"
 * was answerable only by rendering markup and reading it back. `runNextMove` makes it a pure
 * function over run detail, and this file is the table: every run state, the move it resolves,
 * and - where it resolves nothing - the sentence that says why and names where the decision
 * lives.
 *
 * Two invariants here are load-bearing beyond any single row.
 *
 * `RunNextMove` is POST-ONLY. Every value it can hold is dispatchable through the shared action
 * store with no kind the render site special-cases, which is why `inspector_disabled` is a
 * no-move state rather than a "Turn Inspector on" primary: Inspector settings open through a
 * callback prop, so a `path` would have nothing to point at. The path assertion below is the
 * guard that fails if a navigation descriptor slips in.
 *
 * And a move and a reason are mutually exclusive. A header showing both would be a primary next
 * to an excuse for not having one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  SessionActionWaitReason,
  WorkflowBindingState,
  WorkflowGateWaitReason,
  WorkflowInspectorGateDetail,
  WorkflowRunDetail,
  WorkflowRunStatus,
  WorkflowVersion,
} from "../src/shared/workflow.ts";
import { WORKFLOW_LIMITS, WORKFLOW_RUN_STATUSES } from "../src/shared/workflow.ts";
import {
  manualWorkflowTriggerKey,
  manualWorkflowTriggerRequestId,
} from "../src/shared/workflow.ts";
import {
  inspectorGateActions,
  refusedUnchangedRequestId,
  runNextMove,
  runNoMoveReason,
} from "../src/web/workflows/run-actions.ts";
import { runParkedSentence, runPosture, runRefusedSentence } from "../src/web/workflows/run-model.ts";

interface Shape {
  status: WorkflowRunStatus;
  phase?: string;
  /** `preview` is derived from the binding inside the function, so this drives the binding. */
  live?: boolean;
  bindingState?: WorkflowBindingState;
  round?: number;
  maxRepairRounds?: number;
  /** The pull request this run's gate pins, when it has one. Drives the cancel copy. */
  gatePrNumber?: number | null;
  externalSource?: boolean;
  /** `manager.retry` refuses without an errored attempt, so the move is gated on one. */
  erroredAttempt?: boolean;
  /** The newest submission's mode. An Inspector-only repair withholds the resubmission. */
  inspectorOnly?: boolean;
  /** The newest submission's own status and idempotency key, for the replay derivation. */
  submissionStatus?: string;
  /**
   * The version the BINDING points at now, when it is no longer the one this run used.
   *
   * Rebinding the same session to a newer published version leaves a finished run pinned to
   * the old one, and the rerun submits the bound one - so the confirm has to say which.
   */
  boundVersionId?: string;
  triggerSource?: string;
  triggerKey?: string;
  gate?: { waitReason: WorkflowGateWaitReason | null; prUrl?: string | null } | null;
  /** The phase's own detail, for the states whose sentence is composed from it. */
  gateState?: unknown;
  policy?: "none" | "inspector";
  missingPrAction?: "offer_prepare_pr" | "wait";
  /** The resumption observer's last word on a parked round, as run detail carries it. */
  resumption?: { reason: string; round: number | null; resumesItself: boolean } | null;
  /** Why the run's session action is waiting, for the `waiting_for_action` posture split. */
  actionWait?: SessionActionWaitReason | null;
}

function detailFor(shape: Shape): WorkflowRunDetail {
  const {
    status,
    phase = "persona_review",
    live = false,
    bindingState = "active",
    round = 2,
    maxRepairRounds = 5,
    externalSource = false,
    erroredAttempt = false,
    inspectorOnly = false,
    gate = null,
    policy = "none",
    missingPrAction = "offer_prepare_pr",
    submissionStatus = erroredAttempt ? "failed" : "running",
    triggerSource = "manual",
    triggerKey = manualWorkflowTriggerKey("binding", "request-1"),
    boundVersionId = "version",
    gatePrNumber = null,
    gateState = null,
    resumption = null,
    actionWait = null,
  } = shape;
  const inspectorGate: WorkflowInspectorGateDetail | null = gate
    ? {
        state: {
          prKey: gate.prUrl ? "owner/repo#7" : null,
          prUrl: gate.prUrl ?? null,
          targetHeadSha: "head",
          failedHeadSha: null,
          enteredAt: 8,
          lastObservedAt: null,
          observedHeadSha: null,
          reviewPosture: null,
          waitReason: gate.waitReason,
          findingFingerprints: [],
        },
        inspector: { enabled: true, mode: "live", posture: null },
        inspection: null,
        findings: [],
      }
    : null;
  return withWorkflowRecovery({
    summary: {
      id: "run",
      status,
      phase,
      round,
      maxRepairRounds,
      workflowName: "Release review",
      workflowVersion: 2,
      gatePrNumber,
      actionWait,
    },
    binding: {
      id: "binding",
      workflowVersionId: boundVersionId,
      deliveryMode: live ? "live" : "preview",
      state: bindingState,
      sessionId: bindingState === "active" ? "session" : null,
      sessionName: "Fix the diff link",
    },
    version: {
      completionPolicy: policy === "inspector"
        ? { kind: "inspector", onFindings: "restart_workflow", missingPrAction }
        : { kind: "none" },
    } as WorkflowVersion,
    run: { id: "run", status, currentPhase: phase, workflowVersionId: "version", gateState },
    submissions: [{
      id: "submission",
      round,
      segment: 0,
      mode: inspectorOnly ? "inspector_only" : "full_workflow",
      status: submissionStatus,
      triggerSource,
      triggerKey,
      createdAt: 1,
    }],
    attempts: erroredAttempt
      ? [{ id: "attempt", state: "error", submissionId: "submission" }]
      : [],
    deliveries: [],
    events: [],
    externalSource: externalSource ? { kind: "ensemble", id: "ens" } : null,
    inspectorGate,
    resumption,
  } as unknown as WorkflowRunDetail);
}

function spentInspectorDetail(
  patch: {
    openFindings?: number;
    observedHeadSha?: string | null;
    observedState?: "OPEN" | "CLOSED" | "MERGED" | null;
    reviewedHeadSha?: string | null;
    reviewPosture?: "live" | "dry-run" | "off" | "not-allowlisted" | null;
    currentPosture?: "live" | "dry-run" | "off" | "not-allowlisted" | null;
    inspection?: boolean;
    maxRepairRounds?: number;
    round?: number;
  } = {},
): WorkflowRunDetail {
  const detail = detailFor({
    status: "blocked",
    phase: "round_limit",
    round: patch.round ?? 6,
    maxRepairRounds: patch.maxRepairRounds ?? 5,
    inspectorOnly: true,
    policy: "inspector",
    gatePrNumber: 91,
    gate: {
      waitReason: "findings",
      prUrl: "https://github.com/owner/repo/pull/91",
    },
  });
  const openFindings = patch.openFindings ?? 0;
  const observedHeadSha = patch.observedHeadSha === undefined
    ? "clean-head-123456789"
    : patch.observedHeadSha;
  detail.inspectorGate = {
    ...detail.inspectorGate!,
    state: {
      ...detail.inspectorGate!.state,
      targetHeadSha: "failed-head-123456789",
      failedHeadSha: "failed-head-123456789",
      observedHeadSha: "failed-head-123456789",
      findingFingerprints: ["historical-finding"],
    },
    inspector: {
      enabled: true,
      mode: "live",
      posture: patch.currentPosture === undefined ? "live" : patch.currentPosture,
    },
    inspection: patch.inspection === false ? null : {
      key: "owner/repo#7",
      state: "open",
      observedState: patch.observedState === undefined ? "OPEN" : patch.observedState,
      observedHeadSha,
      headSha: patch.reviewedHeadSha === undefined ? observedHeadSha : patch.reviewedHeadSha,
      reviewPosture: patch.reviewPosture === undefined ? "live" : patch.reviewPosture,
      lastError: null,
      openFindings,
      resolvedFindings: 1,
    } as never,
    findings: [
      {
        id: "historical",
        prKey: "owner/repo#7",
        fingerprint: "historical-finding",
        status: "resolved",
      },
      ...Array.from({ length: openFindings }, (_, index) => ({
        id: `current-${index}`,
        prKey: "owner/repo#7",
        fingerprint: `current-${index}`,
        status: "open" as const,
      })),
    ] as never,
  };
  return detail;
}

/** The move's kind and its label, or `null` - the whole answer in one comparable value. */
const moveOf = (shape: Shape): { kind: string; label: string } | null => {
  const move = runNextMove(detailFor(shape));
  return move ? { kind: move.kind, label: move.label } : null;
};

test("a run in flight is explained by its own progress, not by a button", () => {
  for (const status of ["capturing", "running", "waiting_for_action"] as const) {
    assert.equal(moveOf({ status }), null, `${status} must offer no move`);
    assert.equal(
      runNoMoveReason(detailFor({ status })),
      null,
      `${status} must not explain itself in prose either`,
    );
  }
});

/**
 * The plan's largest functional gap: a finished run that could not be run again.
 *
 * Every terminal status reaches the same arm, and it is the one move keyed by the BINDING rather
 * than the run - a run is a thing that happened, and only the binding can start another. The path
 * assertion is the regression guard against copying the resubmission's shape: a
 * `/api/workflow-runs/{id}/resubmit` here would be sent at a route that refuses a terminal run,
 * and both spellings look equally plausible in a diff.
 */
test("every terminal status offers the rerun, keyed by the binding rather than the run", () => {
  for (const status of ["completed", "cancelled", "failed"] as const) {
    const detail = detailFor({ status, live: true });
    const move = runNextMove(detail);
    assert.ok(move, `${status} must offer a move`);
    assert.equal(move.kind, "run-again");
    assert.equal(move.label, "Run this review again");
    assert.equal(move.path, "/api/workflow-bindings/binding/submit");
    assert.doesNotMatch(move.path, /\/api\/workflow-runs\//, `${status} sent a run-keyed path`);
    assert.deepEqual(move.body, {});
    // Confirmed, because it captures fresh evidence and spends model tokens. NOT phrase-gated:
    // the typed phrase exists for the two actions that abandon work, and this one only adds.
    assert.ok(move.confirm, `${status} must confirm before spending tokens`);
    assert.equal(move.confirm.captureEvidence, true);
    assert.equal(move.confirm.requirePhrase, undefined);
    assert.match(move.confirm.body, /spends model tokens/);
    assert.match(move.confirm.body, /starts a NEW run/i);
    // Named in the reader's terms: which workflow, which version, which session.
    assert.match(move.confirm.body, /Release review v2/);
    assert.match(move.confirm.body, /Fix the diff link/);
    // A move and a sentence never sit together, terminal runs included.
    assert.equal(runNoMoveReason(detail), null, `${status} must not also explain itself`);
  }
});

/** A bound preview must never invite an operator to a live submission, here as anywhere. */
test("a finished preview offers to preview again, not to run", () => {
  assert.deepEqual(
    moveOf({ status: "completed" }),
    { kind: "run-again", label: "Preview this review again" },
  );
});

/**
 * WHICH version the rerun would actually run.
 *
 * The submit route runs the version the binding points at NOW. Rebinding the same session to a
 * newer published version leaves this finished run pinned to the old one, so naming this run's
 * `v2` in the confirm would be a promise the route does not keep - and this is a button that
 * spends model tokens while making it.
 */
test("a rebound session's rerun says the bound version is not this run's", () => {
  const move = runNextMove(detailFor({ status: "completed", boundVersionId: "version-9" }));
  assert.match(
    move?.confirm?.body ?? "",
    /bound to a different published version than the Release review v2 this run used/,
  );
  assert.match(move?.confirm?.body ?? "", /the new run uses the bound one/);
});

/**
 * A finished run whose binding has gone is the one terminal state with no move, so it takes the
 * same treatment every other no-move state does: a sentence naming what would make another run
 * possible. Three states, three sentences, because "paused" and "the session is gone" are not
 * the same situation and a reader who is told the wrong one goes looking in the wrong place.
 */
test("a finished run whose binding has gone says so rather than offering a dead rerun", () => {
  const rows: [WorkflowBindingState, RegExp][] = [
    ["orphaned", /^The session this review ran against is gone,$/],
    ["paused", /^This review's binding is paused,$/],
    ["archived", /^This review's binding was archived,$/],
  ];
  for (const [bindingState, cause] of rows) {
    const detail = detailFor({ status: "completed", bindingState });
    assert.equal(runNextMove(detail), null, `a ${bindingState} binding must offer no rerun`);
    const reason = runNoMoveReason(detail);
    assert.match(reason?.cause ?? "", cause, `a ${bindingState} binding must say why`);
    assert.match(reason?.consequence ?? "", /cannot be run again from here/);
  }
});

/** The orchestrator that filed the run owns the next one, and the page says so. */
test("an externally sourced finished run leaves the next one to its orchestrator", () => {
  const detail = detailFor({ status: "failed", externalSource: true });
  assert.equal(runNextMove(detail), null);
  assert.equal(
    runNoMoveReason(detail)?.cause,
    "An external orchestrator started this run,",
  );
});

test("a waiting run resumes the review, in the binding's own voice", () => {
  // The label NAMES THE ROUND it opens. It used to read "Resume review", which promised the
  // stopped round would carry on; the daemon opens `latest.round + 1` and re-runs every node
  // from an empty slate, so an operator counting rounds was counting the wrong thing.
  assert.deepEqual(
    moveOf({ status: "waiting_for_session", live: true }),
    { kind: "resubmit", label: "Start repair round 3" },
  );
  // Preview mode is the label's own branch and not a caller's choice: a bound preview must
  // never invite an operator to a live submission.
  assert.deepEqual(
    moveOf({ status: "waiting_for_session" }),
    { kind: "resubmit", label: "Preview fresh evidence" },
  );
  const detail = detailFor({ status: "waiting_for_session", round: 2 });
  const latest = detail.submissions.at(-1)!;
  const move = runNextMove(detail);
  assert.equal(move?.id, `resubmit:${latest.id}`);
  assert.deepEqual(move.body, { resubmitUnchanged: true, expectedSubmissionId: latest.id });
  const continuation = { ...latest, id: "refined-submission", segment: latest.segment + 1 };
  const refined = withWorkflowRecovery({ ...detail, submissions: [...detail.submissions, continuation] });
  assert.equal(runNextMove(refined)?.id, `resubmit:${continuation.id}`);
});

/**
 * The unchanged-evidence recovery, and why it is not a co-equal twin.
 *
 * It answers exactly one refusal - `workflow_unchanged_evidence` - and the manager persists that
 * refusal as a run PHASE, so the affordance is durable across a remount rather than held in
 * component state. Offered before the refusal it is a second submission button nobody needs;
 * offered after it, it is the only move that gets the run going again.
 */
test("both unchanged-evidence phases offer the snapshot resubmission and nothing else", () => {
  assert.deepEqual(
    moveOf({ status: "waiting_for_session", phase: "unchanged_evidence", live: true }),
    { kind: "resubmit-unchanged", label: "Review this snapshot anyway" },
  );
  assert.deepEqual(
    moveOf({ status: "waiting_for_session", phase: "unchanged_evidence" }),
    { kind: "resubmit-unchanged", label: "Preview unchanged" },
  );
  assert.deepEqual(
    moveOf({ status: "blocked", phase: "unchanged_evidence_exhausted", live: true }),
    { kind: "resubmit-unchanged", label: "Review this snapshot anyway" },
  );
  assert.deepEqual(
    moveOf({ status: "blocked", phase: "unchanged_evidence_exhausted" }),
    { kind: "resubmit-unchanged", label: "Preview unchanged" },
  );
});

test("unchanged replay names the exact image count and never opens fresh intake", () => {
  const detail = detailFor({ status: "waiting_for_session", phase: "unchanged_evidence" });
  detail.evidenceImages = [{
    submissionId: "submission",
    images: [{ id: "one" }, { id: "two" }, { id: "three" }] as never,
  }];
  const move = runNextMove(detail);
  assert.ok(move?.confirm);
  assert.equal(move.kind, "resubmit-unchanged");
  assert.match(move.confirm.body, /reuses exactly 3 images/);
  assert.equal(move.confirm.captureEvidence, undefined);
});

/**
 * The replayed request id comes off the RUN, so it cannot go missing with the component.
 *
 * This is the regression guard for the defect that made a `useRef` the wrong home for it. The ref
 * was empty after any reload, and nothing on screen said so: the header went on offering to review
 * "this snapshot" while the daemon, finding no prior submission, opened a fresh repair round and
 * spent one of the binding's on evidence it had already been told was identical. Reading the id
 * off the refused submission's own trigger key makes the answer a property of the run, which a
 * remount cannot take away.
 */
test("the refused request id is derived from the run, not remembered by the page", () => {
  assert.equal(
    refusedUnchangedRequestId(detailFor({
      status: "waiting_for_session",
      phase: "unchanged_evidence",
      submissionStatus: "failed",
      triggerKey: manualWorkflowTriggerKey("binding", "request-42"),
    })),
    "request-42",
  );
});

/**
 * `null` is a correct answer, not a failure: the caller mints a fresh id, which the daemon always
 * accepts. Every narrowing has to degrade that way, because the alternative is a request the
 * daemon answers "already applied" to - a click that silently does nothing.
 */
test("the replay is withheld wherever the daemon would not revive the submission", () => {
  const cases: [string, Shape][] = [
    // Past the nudge limit the revive guard no longer matches the phase, so a replay would be
    // answered with the old failed row and nothing would run.
    ["exhausted", {
      status: "blocked",
      phase: "unchanged_evidence_exhausted",
      submissionStatus: "failed",
    }],
    // No refusal has happened, so there is nothing to revive.
    ["no refusal", { status: "waiting_for_session", submissionStatus: "running" }],
    // The run moved on: the newest submission is not the refused one.
    ["submission not failed", {
      status: "waiting_for_session",
      phase: "unchanged_evidence",
      submissionStatus: "running",
    }],
    // An automatically triggered submission cannot be revived by a manual replay at all - no
    // request id could reconstruct its key.
    ["automatic trigger", {
      status: "waiting_for_session",
      phase: "unchanged_evidence",
      submissionStatus: "failed",
      triggerSource: "foreman",
      triggerKey: "foreman:binding:whatever",
    }],
    // A namespaced sibling under the same prefix. Replaying its request id against `resubmit`
    // would compose a key that matches a different submission, or none.
    ["restart-full key", {
      status: "waiting_for_session",
      phase: "unchanged_evidence",
      submissionStatus: "failed",
      triggerKey: "manual:binding:restart-full:request-9",
    }],
    // A key shape this build does not recognise degrades to a fresh id rather than to a guess.
    ["unrecognised key", {
      status: "waiting_for_session",
      phase: "unchanged_evidence",
      submissionStatus: "failed",
      triggerKey: "something-else-entirely",
    }],
  ];
  for (const [name, shape] of cases) {
    assert.equal(refusedUnchangedRequestId(detailFor(shape)), null, `${name} must not replay`);
  }
});

/** The composer and the reader are one contract, so a round trip is the honest assertion. */
test("a manual trigger key round-trips, and its namespaced siblings do not", () => {
  const key = manualWorkflowTriggerKey("binding-7", "abc-123");
  assert.equal(key, "manual:binding-7:abc-123");
  assert.equal(manualWorkflowTriggerRequestId("binding-7", key), "abc-123");
  // A different binding's key is not this binding's, even though the shape matches.
  assert.equal(manualWorkflowTriggerRequestId("binding-8", key), null);
  for (const sibling of [
    "manual:binding-7:restart-full:abc-123",
    "manual:binding-7:delivery-resolution:abc-123",
    "manual:binding-7:",
    "inspector-head:run:sha",
  ]) {
    assert.equal(
      manualWorkflowTriggerRequestId("binding-7", sibling),
      null,
      `${sibling} is not a manual submission request id`,
    );
  }
});

test("the gate waits resolve to the handoff first, then to a recheck", () => {
  assert.deepEqual(
    moveOf({
      status: "waiting_for_pr",
      policy: "inspector",
      gate: { waitReason: "missing_pr" },
    }),
    { kind: "prepare-pr", label: "Ask the session to open a PR" },
  );
  // Same state, but the version's own policy declines to offer the handoff: the gate can still
  // be re-evaluated, so that is the move.
  assert.deepEqual(
    moveOf({
      status: "waiting_for_pr",
      policy: "inspector",
      missingPrAction: "wait",
      gate: { waitReason: "missing_pr" },
    }),
    { kind: "recheck-inspector", label: "Check again" },
  );
  for (const status of ["waiting_for_inspector", "waiting_for_new_head"] as const) {
    assert.deepEqual(
      moveOf({ status, policy: "inspector", gate: { waitReason: "review_pending" } }),
      { kind: "recheck-inspector", label: "Check again" },
      `${status} must offer the recheck`,
    );
  }
});

/**
 * A gate action must not answer a blocked run.
 *
 * The browser and daemon share the evaluator's processable-state boundary, so an unscoped
 * lookup cannot make `Check again` the primary for an Inspector findings block - a button that
 * re-reads a ledger nobody changed, in place of the sentence pointing at the findings.
 */
test("a blocked run's own recovery outranks the gate's recheck", () => {
  assert.deepEqual(
    moveOf({
      status: "blocked",
      phase: "infrastructure_error",
      erroredAttempt: true,
      gate: { waitReason: "review_pending" },
    }),
    { kind: "retry", label: "Retry the failed call" },
  );
  assert.equal(
    moveOf({
      status: "blocked",
      phase: "inspector_findings",
      policy: "inspector",
      gate: { waitReason: "findings" },
    }),
    null,
  );
});

/**
 * `manager.retry` refuses without an errored attempt, so the primary must not promise it - and
 * withholding it falls THROUGH to the resubmission rather than to nothing, because that is a call
 * the daemon does accept for a blocked run. A button that always answers 409 is worse than no
 * button; no button at all, where a working one exists, is worse than both.
 */
test("the provider retry needs a failed attempt, and falls through when there is none", () => {
  assert.deepEqual(
    moveOf({ status: "blocked", phase: "infrastructure_error", erroredAttempt: true }),
    { kind: "retry", label: "Retry the failed call" },
  );
  assert.deepEqual(
    moveOf({ status: "blocked", phase: "infrastructure_error" }),
    { kind: "resubmit", label: "Preview fresh evidence" },
  );
});

test("a blocked fault that a fresh capture can clear still offers the resubmission", () => {
  for (const phase of [
    "check_cleanup_unresolved",
    "capture_error",
    "capture_interrupted",
    "stale_capture",
    "delivery_prepare_error",
    "session_action_blocked",
    "inspector_gate_context_invalid",
    "external_artifact_mismatch",
  ]) {
    assert.deepEqual(
      moveOf({ status: "blocked", phase, live: true }),
      { kind: "resubmit", label: "Start repair round 3" },
      `blocked/${phase} must still offer a resubmission`,
    );
  }
});

test("a block whose recovery is a decision offers no move and names the owner", () => {
  const rows: [string, string][] = [
    ["inspector_findings", "they are listed in the run record's Completion tab"],
    ["inspector_pr_closed", "the run record's Completion tab carries the pull request"],
    ["inspector_disabled", "Turn it back on from Open GitHub Inspector settings, in the run record's Completion tab."],
    ["delivery_uncertain", "Confirm or discard it in the run record's Deliveries tab"],
    ["delivery_refused", "Retry or resolve it in the run record's Deliveries tab"],
    ["delivery_blocked", "The run record's Deliveries tab carries the packet and why it is held."],
  ];
  for (const [phase, owner] of rows) {
    const detail = detailFor({ status: "blocked", phase });
    assert.equal(moveOf({ status: "blocked", phase }), null, `blocked/${phase} must offer no move`);
    const reason = runNoMoveReason(detail);
    assert.ok(reason, `blocked/${phase} must say why`);
    assert.ok(
      reason.consequence.includes(owner),
      `blocked/${phase} must name where the decision lives, got: ${reason.consequence}`,
    );
  }
});

test("a session that is gone says so, and names cancelling", () => {
  const gone = runNoMoveReason(detailFor({
    status: "blocked",
    phase: "session_disappeared",
    bindingState: "orphaned",
  }));
  assert.equal(gone?.cause, "The session this run was reviewing is gone,");
  assert.match(gone?.consequence ?? "", /Cancelling clears it from your queue/);
});

/*
 * A run out of rounds used to be the page's one true dead end: no move, and a paragraph
 * naming the binding as the place to fix it. The paragraph was wrong - a run compares
 * against the `maxRepairRounds` it snapshotted at insert, which no binding edit rewrites -
 * and the dead end was the reason its pull request could never merge again. It is a move
 * now, and the move raises the number the refusal actually reads.
 */
test("a run out of rounds offers the grant rather than a dead end", () => {
  const detail = detailFor({ status: "blocked", phase: "round_limit", round: 6 });
  const move = runNextMove(detail);
  assert.equal(move?.kind, "grant-rounds");
  assert.match(move?.label ?? "", /Grant \d+ more rounds/);
  assert.match(move?.path ?? "", /\/grant-rounds$/);
  assert.equal(move?.body.rounds, 2);
  // The one move on this page that changes what a pull request is waiting for.
  assert.match(move?.confirm?.body ?? "", /pull request cannot merge/);
  assert.equal(runNoMoveReason(detail), null, "a move and a no-move sentence cannot both stand");
});

test("a clean exact current Inspector head contextualizes the existing grant as adoption", () => {
  const detail = spentInspectorDetail();
  const move = runNextMove(detail);
  assert.equal(move?.kind, "grant-rounds");
  assert.equal(move?.label, "Adopt clean Inspector head");
  assert.match(move?.path ?? "", /\/grant-rounds$/);
  assert.equal(move?.body.rounds, 2);
  assert.match(move?.confirm?.body ?? "", /existing audited path/);
  assert.match(move?.confirm?.body ?? "", /browser does not pass the gate/);
  assert.match(move?.confirm?.body ?? "", /immutable Inspector-only submission/);
  assert.equal(runNoMoveReason(detail), null);
});

test("dirty, unreviewed, mismatched, closed, non-live, and missing Inspector evidence keep the ordinary grant", () => {
  const cases: Array<[string, Parameters<typeof spentInspectorDetail>[0]]> = [
    ["dirty", { openFindings: 1 }],
    ["unreviewed", { reviewedHeadSha: null }],
    ["mismatched", { reviewedHeadSha: "older-head" }],
    ["closed", { observedState: "CLOSED" }],
    ["non-live", { reviewPosture: "dry-run" }],
    ["unavailable", { inspection: false }],
  ];
  for (const [label, shape] of cases) {
    const move = runNextMove(spentInspectorDetail(shape));
    assert.equal(move?.kind, "grant-rounds", label);
    assert.match(move?.label ?? "", /^Grant \d+ more rounds$/, label);
  }
});

test("a spent gate never offers the dead Inspector recheck, while a live wait still does", () => {
  assert.equal(
    inspectorGateActions(spentInspectorDetail())
      .some((action) => action.kind === "recheck-inspector"),
    false,
  );
  assert.equal(
    inspectorGateActions(detailFor({
      status: "waiting_for_inspector",
      policy: "inspector",
      gate: { waitReason: "review_pending" },
    })).some((action) => action.kind === "recheck-inspector"),
    true,
  );
});

/*
 * The grant moves ONE number, and the whole design rests on that being enough: every way a
 * blocked run comes back refuses on `round > maxRepairRounds`, so a budget the run can
 * afford hands it straight back to the existing resume move with no second revival path.
 */
test("a granted budget hands the run back to the ordinary resume move", () => {
  const move = runNextMove(detailFor({
    status: "blocked",
    phase: "round_limit",
    round: 6,
    maxRepairRounds: 8,
  }));
  assert.notEqual(move, null, "a run inside its budget is not a dead end");
  assert.notEqual(move?.kind, "grant-rounds", "the grant outstayed the shortage it answers");
});

/*
 * The ceiling. `grantRepairRounds` clamps at `repairRoundsMax` and refuses a grant that
 * would not move the number, so offering the button at the maximum would render a control
 * whose only possible answer is a 409.
 */
test("a run already at the repair ceiling is not offered a grant it cannot take", () => {
  const move = runNextMove(detailFor({
    status: "blocked",
    phase: "round_limit",
    round: WORKFLOW_LIMITS.repairRoundsMax + 1,
    maxRepairRounds: WORKFLOW_LIMITS.repairRoundsMax,
  }));
  assert.notEqual(move?.kind, "grant-rounds", "a button that can only answer 409");
});

test("a clean spent gate at the repair ceiling explains current truth instead of historical findings", () => {
  const detail = spentInspectorDetail({
    round: WORKFLOW_LIMITS.repairRoundsMax + 1,
    maxRepairRounds: WORKFLOW_LIMITS.repairRoundsMax,
  });
  assert.equal(runNextMove(detail), null);
  const reason = runNoMoveReason(detail);
  assert.match(reason?.cause ?? "", /Current Inspector reviewed the exact open pull-request head/);
  assert.doesNotMatch(reason?.cause ?? "", /findings that have to be resolved/);
});

/*
 * The no-move sentence may claim a merge-block release only when there is one to release.
 *
 * `round_limit` is the GENERIC round-exhaustion phase - every workflow type reaches it, and a
 * version whose completion policy is not `inspector` never populates gate state at all. A run
 * reaching this sentence has also already failed some other test (an orphaned binding, the
 * repair ceiling), which is exactly when `mergeGate` stops walking it. Saying "cancelling
 * releases the merge block" there tells the operator something false about a pull request the
 * run does not hold - the precise class of lie the rest of this change removes.
 */
test("a spent run with no gate does not claim cancelling frees a pull request", () => {
  const spent = runNoMoveReason(detailFor({
    status: "blocked",
    phase: "round_limit",
    round: 6,
    bindingState: "orphaned",
  }));
  assert.ok(spent, "an unrevivable spent run must still say why");
  assert.doesNotMatch(spent.consequence, /merge block/);
  assert.doesNotMatch(spent.consequence, /pull request/);
});

/** And says it, by number, when the run really is holding one hostage. */
test("a spent run holding a gate names the pull request cancelling would free", () => {
  const spent = runNoMoveReason(detailFor({
    status: "blocked",
    phase: "round_limit",
    round: 6,
    bindingState: "orphaned",
    gatePrNumber: 486,
  }));
  assert.match(spent!.consequence, /lifts the merge block this run holds on #486/);
});

/** The stale remedy, pinned as gone: it named the one fix guaranteed not to reach this run. */
test("no run-detail sentence sends the operator to the binding for a spent budget", () => {
  const spent = runNoMoveReason(detailFor({
    status: "blocked",
    phase: "round_limit",
    round: 6,
    bindingState: "orphaned",
  }));
  assert.ok(spent, "an unrevivable spent run must still say why");
  assert.doesNotMatch(spent.consequence, /change to the binding/);
});

/** The refusal copy `resubmitAvailability` writes, promoted from a tooltip into the page. */
test("an externally sourced run is refused in the manager's own words", () => {
  const detail = detailFor({ status: "waiting_for_session", externalSource: true });
  assert.equal(runNextMove(detail), null);
  assert.equal(
    runNoMoveReason(detail)?.cause,
    "An externally sourced run cannot take a manual round.",
  );
});

/**
 * An Inspector-only repair withholds the resubmission deliberately rather than by refusal, so
 * the sentence has to name the control that DOES apply - Restart full workflow, in the danger
 * group beside it. Two competing recoveries side by side is how an operator picks the wrong one.
 */
test("an Inspector-only repair names the restart instead of offering a round", () => {
  const detail = detailFor({
    status: "blocked",
    phase: "capture_error",
    inspectorOnly: true,
    gate: { waitReason: "findings" },
    policy: "inspector",
  });
  assert.equal(runNextMove(detail), null);
  assert.match(runNoMoveReason(detail)?.cause ?? "", /Inspector-only repair/);
  assert.match(runNoMoveReason(detail)?.consequence ?? "", /Restart full workflow/);
});

/**
 * `Open PR` earns its place when there is a pull request to open, and not otherwise.
 *
 * Three cases, because the distinction that matters is the URL and not the completion policy.
 * The middle one is what a policy-only gate gets wrong, and it is the common case: an
 * `inspector`-policy run sitting in `waiting_for_pr` is there precisely BECAUSE no pull request
 * is adopted yet. Absence is asserted, not `disabled === true`.
 */
test("Open PR is absent unless the gate carries a usable pull request URL", () => {
  const openPr = (shape: Shape): { href: string } | undefined => {
    const action = inspectorGateActions(detailFor(shape))
      .find((candidate) => candidate.kind === "open-pr");
    return action?.kind === "open-pr" ? { href: action.href } : undefined;
  };
  assert.equal(openPr({ status: "running", policy: "none" }), undefined);
  assert.equal(
    openPr({ status: "waiting_for_pr", policy: "inspector", gate: { waitReason: "missing_pr" } }),
    undefined,
  );
  assert.deepEqual(
    openPr({
      status: "waiting_for_inspector",
      policy: "inspector",
      gate: { waitReason: "review_pending", prUrl: "https://github.com/owner/repo/pull/7" },
    }),
    { href: "https://github.com/owner/repo/pull/7" },
  );
});

/**
 * The POST-only guard, over every state the union can reach.
 *
 * A navigation descriptor cannot be added without failing this: it would have no route to send,
 * so its `path` would be empty or fabricated. The same sweep pins the mutual exclusion of a move
 * and a sentence, and that every status in the append-only union is decided rather than thrown
 * on - a new status added upstream reaches this test before it reaches a reader.
 */
test("every move the table can produce is a sendable POST, and never sits beside a sentence", () => {
  const phases = [
    "persona_review",
    "unchanged_evidence",
    "unchanged_evidence_exhausted",
    "infrastructure_error",
    "check_cleanup_unresolved",
    "session_disappeared",
    "round_limit",
    "inspector_findings",
    "inspector_disabled",
    "delivery_uncertain",
  ];
  let moves = 0;
  for (const status of WORKFLOW_RUN_STATUSES) {
    for (const phase of phases) {
      for (const gate of [null, { waitReason: "review_pending" as const }]) {
        for (const live of [true, false]) {
          const detail = detailFor({
            status,
            phase,
            live,
            gate,
            policy: "inspector",
            erroredAttempt: true,
          });
          const move = runNextMove(detail);
          const reason = runNoMoveReason(detail);
          assert.ok(
            move === null || reason === null,
            `${status}/${phase} offered a move AND a reason`,
          );
          if (!move) continue;
          moves += 1;
          // Two route shapes and no third: every arm advances the RUN, except the rerun, which
          // asks the BINDING for a new one. Both are POSTs the action store can dispatch, and a
          // navigation descriptor would match neither.
          assert.match(
            move.path,
            move.kind === "run-again"
              ? /^\/api\/workflow-bindings\/binding\/submit$/
              : /^\/api\/workflow-runs\/run\/[a-z-]+$/,
            `${status}/${phase}`,
          );
          assert.ok(move.label.length > 0, `${status}/${phase} has an empty label`);
          assert.ok(move.tooltip.length > 0, `${status}/${phase} has an empty tooltip`);
          assert.ok(move.id.length > 0, `${status}/${phase} has an empty action id`);
        }
      }
    }
  }
  // The sweep has to actually reach moves, or it proves nothing about them.
  assert.ok(moves > 0, "the status sweep produced no moves at all");
});

/*
 * The pre-capture refusal, and why it does not borrow the older one's sentence.
 *
 * `unchanged_evidence` refuses a snapshot that has already been taken, so its copy is about
 * reusing that snapshot and the images frozen into it. `unchanged_repository` refuses two git
 * reads BEFORE any submission exists: nothing was captured, nothing was frozen, and no round
 * was spent. Telling that operator about reused images would describe a submission they do not
 * have - and, worse, would leave the one fact they need unsaid, which is that proceeding costs
 * a round on work that has not moved.
 */
test("a repository that has not moved offers the recovery, and names what proceeding costs", () => {
  const move = runNextMove(detailFor({
    status: "waiting_for_session",
    phase: "unchanged_repository",
    live: true,
    round: 4,
  }));
  assert.equal(move?.kind, "resubmit-unchanged");
  assert.equal(move?.label, "Review it anyway");
  assert.equal(move?.body.resubmitUnchanged, true);
  assert.match(move?.path ?? "", /\/resubmit$/);
  assert.match(move?.confirm?.body ?? "", /repository has not changed since round 4/);
  assert.match(move?.confirm?.body ?? "", /spends one repair round/);
  // The escape hatch is named, because it is the reason this is a question and not a refusal.
  assert.match(move?.confirm?.body ?? "", /transcript itself is the evidence/);
  // And it must not claim to reuse a snapshot that was never taken.
  assert.doesNotMatch(move?.confirm?.body ?? "", /snapshot already taken/);
  assert.equal(runNoMoveReason(detailFor({
    status: "waiting_for_session",
    phase: "unchanged_repository",
    live: true,
  })), null);
});

test("the captured-snapshot refusal keeps its own sentence", () => {
  const move = runNextMove(detailFor({
    status: "waiting_for_session",
    phase: "unchanged_evidence",
    live: true,
  }));
  assert.equal(move?.label, "Review this snapshot anyway");
  assert.match(move?.confirm?.body ?? "", /snapshot already taken/);
});

/*
 * `runNoMoveReason` is withheld whenever a move exists, which is right, and is NOT a rule that
 * a run with a move has nothing to explain. `runRefusedSentence` is the slot that renders
 * alongside a move; this pins that the two arrive together.
 */
test("a capture-blocked run gets the resubmit move AND the sentence, not one or the other", () => {
  const detail = detailFor({
    status: "blocked",
    phase: "image_evidence_capture",
    live: true,
    round: 1,
    gateState: {
      error: "Evidence image changed after it was staged; register it again",
      code: "image_changed",
      itemName: "steering-context.png",
      itemClientId: "phase2-steering-disclosure",
    },
  });

  const move = runNextMove(detail);
  assert.equal(move?.kind, "resubmit", "the daemon accepts a resubmission here, so the page offers one");
  assert.equal(move?.label, "Start repair round 2");
  assert.equal(runNoMoveReason(detail), null);
  const sentence = runRefusedSentence(detail);
  assert.ok(sentence, "a blocked capture run must say why, button or no button");
  assert.match(sentence, /steering-context\.png/);
  assert.match(sentence, /no repair round was spent/);
  assert.match(sentence, /resuming replays the same frozen reservation/);
});

/*
 * `runPosture`: whose move an open run is on, as the banner and the action row both read it.
 *
 * The claim under test is the repaired confusion: a parked repair round whose session is
 * still addressing feedback must read as the observer's move, not the operator's - while
 * every state that genuinely waits on a person must say "your move" even when it offers no
 * button at all. The classification leans on the shared operator/machine vocabulary
 * (`sessionActionWaitsOnOperator`, `workflowRunResumesItself`), so these rows pin the
 * derivation and not a re-statement of those predicates.
 */
test("posture: a run the workflow itself is advancing needs nobody", () => {
  for (const status of ["capturing", "running", "waiting_for_evidence_readiness"] as const) {
    const posture = runPosture(detailFor({ status }));
    assert.equal(posture?.tone, "auto", status);
    assert.equal(posture?.headline, "No action needed");
  }
});

test("posture: a parked round with a busy session belongs to the observer", () => {
  const posture = runPosture(detailFor({
    status: "waiting_for_session",
    live: true,
    resumption: { reason: "session_busy", round: 2, resumesItself: true },
  }));
  assert.equal(posture?.tone, "auto");
  // The banner absorbs the parked sentence verbatim - one fact, one wording, one place.
  assert.match(posture?.sentence ?? "", /The session is still working/);
});

test("posture: an in-flight repair packet is not your move either", () => {
  const posture = runPosture(detailFor({
    status: "waiting_for_session",
    live: true,
    resumption: { reason: "packet_undelivered", round: 2, resumesItself: true },
  }));
  assert.equal(posture?.tone, "auto");
});

test("posture: sibling holds name PR handoffs and Inspector feedback instead of a repair round", () => {
  for (const [kind, condition] of [
    ["pr_handoff", "waiting for the session to prepare its pull request"],
    ["inspector_feedback", "waiting for the session to address Inspector feedback"],
    ["persona_feedback", "waiting for its repair round"],
  ] as const) {
    const detail = detailFor({ status: "waiting_for_session", live: true });
    detail.deliveryHold = {
      runId: "sibling-run", deliveryId: "sibling-packet", repoRoot: "/repos/second-repo",
      kind, state: "delivered",
    };
    const sentence = `Queued behind second-repo (run sibling-run), ${condition}.`
      + " This packet will be delivered when that run releases the conversation.";
    assert.equal(runParkedSentence(detail), sentence, kind);
    assert.deepEqual(runPosture(detail), { tone: "auto", headline: "No action needed", sentence });

    detail.deliveryHold.state = "sending";
    assert.match(runParkedSentence(detail)!, /sending its packet/, kind);
  }
});

test("posture: a self-resuming park with no ledger entry yet reads as the observer's", () => {
  const posture = runPosture(detailFor({ status: "waiting_for_session", live: true }));
  assert.equal(posture?.tone, "auto");
  assert.match(posture?.sentence ?? "", /opens on its own/);
});

test("posture: a round that will not resume itself is yours to start", () => {
  // A Preview binding never delivers, so nothing is coming: the fixture's default binding.
  const preview = runPosture(detailFor({ status: "waiting_for_session" }));
  assert.equal(preview?.tone, "yours");
  assert.equal(preview?.headline, "Your move");
  // And a manual-resumption version says so in the observer's own sentence.
  const manual = runPosture(detailFor({
    status: "waiting_for_session",
    live: true,
    resumption: { reason: "policy_manual", round: 2, resumesItself: false },
  }));
  assert.equal(manual?.tone, "yours");
  assert.match(manual?.sentence ?? "", /the next round is yours to start/);
});

test("posture: a session stuck on a prompt, or settled without moving the work, is yours", () => {
  const stuck = runPosture(detailFor({
    status: "waiting_for_session",
    live: true,
    resumption: { reason: "session_needs_you", round: 2, resumesItself: true },
  }));
  assert.equal(stuck?.tone, "yours");
  assert.match(stuck?.sentence ?? "", /waiting on you/);
  const unmoved = runPosture(detailFor({
    status: "waiting_for_session",
    live: true,
    resumption: { reason: "repository_unchanged", round: 2, resumesItself: true },
  }));
  assert.equal(unmoved?.tone, "yours");
});

test("posture: a standing refusal is yours, unless the session has gone back to work", () => {
  // The refusal parked the run and no ledger entry followed: an absent reason must not read
  // as "the loop is closing itself" over a session that already settled.
  const refused = runPosture(detailFor({
    status: "waiting_for_session",
    phase: "unchanged_repository",
    live: true,
  }));
  assert.equal(refused?.tone, "yours");
  // But the observer's `session_busy` outlives the refusal phase when the session picks the
  // work back up, and a loop in motion is not "your move".
  const busyAgain = runPosture(detailFor({
    status: "waiting_for_session",
    phase: "unchanged_repository",
    live: true,
    resumption: { reason: "session_busy", round: 2, resumesItself: true },
  }));
  assert.equal(busyAgain?.tone, "auto");
});

test("posture: action waits split on the shared operator predicate", () => {
  const working = runPosture(detailFor({ status: "waiting_for_action", actionWait: "working" }));
  assert.equal(working?.tone, "auto");
  assert.match(working?.sentence ?? "", /working on the instruction/);
  const parked = runPosture(detailFor({
    status: "waiting_for_action",
    actionWait: "needs_operator",
  }));
  assert.equal(parked?.tone, "yours");
});

test("posture: gate waits follow who actually moves them", () => {
  assert.equal(runPosture(detailFor({ status: "waiting_for_inspector" }))?.tone, "auto");
  // `waiting_for_new_head` waits on a PUSHED head - the bound session's job, per
  // `workflowRunWaitsOnOperator`'s own exclusion - so no person is told to act.
  assert.equal(runPosture(detailFor({ status: "waiting_for_new_head" }))?.tone, "auto");
  assert.equal(runPosture(detailFor({ status: "waiting_for_pr" }))?.tone, "yours");
});

test("posture: unresolved check cleanup waits for automatic reclamation", () => {
  const posture = runPosture(detailFor({
    status: "blocked",
    phase: "check_cleanup_unresolved",
    gateState: { nodeId: "check", attempts: 1, error: "git ls-remote was stopped" },
  }));
  assert.equal(posture?.tone, "auto");
  assert.match(posture?.sentence ?? "", /retries worktree cleanup automatically/);
});

test("posture: a cleanup that needs a person says so, and says what to do", () => {
  const posture = runPosture(detailFor({
    status: "blocked",
    phase: "check_cleanup_unresolved",
    gateState: {
      nodeId: "check",
      attempts: 1,
      error: "the worktree could not be handed back",
      attention: "Move it out of /tmp/check-1; the next reclamation pass then settles the lease.",
    },
  }));
  assert.equal(posture?.tone, "yours");
  assert.match(posture?.sentence ?? "", /^Worktree cleanup needs you\. /);
  assert.ok(posture?.sentence.endsWith(" Move it out of /tmp/check-1; the next reclamation pass then settles the lease."));
  assert.doesNotMatch(posture?.sentence ?? "", /retries worktree cleanup automatically/);
});

test("posture: a cleanup request that ends in a command keeps that command as its own last line", () => {
  const command = "git -C '/repo' worktree unlock '/tmp/check-1'";
  const posture = runPosture(detailFor({
    status: "blocked",
    phase: "check_cleanup_unresolved",
    gateState: {
      nodeId: "check",
      attempts: 1,
      error: "the worktree could not be handed back",
      attention: `Its Git worktree registration is locked. Unlock it with this command:\n${command}`,
    },
  }));
  assert.equal(posture?.sentence.split("\n").at(-1), command);
});

test("posture: an operator block is yours, and a terminal run has no posture at all", () => {
  assert.equal(runPosture(detailFor({ status: "blocked" }))?.tone, "yours");
  for (const status of WORKFLOW_RUN_STATUSES) {
    const posture = runPosture(detailFor({ status }));
    if (["completed", "cancelled", "failed"].includes(status)) {
      assert.equal(posture, null, `${status} must render no banner`);
    } else {
      assert.ok(posture, `${status} must classify`);
    }
  }
});
