/**
 * What is at stake: which ROUND a statement is about.
 *
 * The runs monitor shows one run through several submissions, and almost every wrong answer
 * it could give is a right answer about the wrong round - a reviewer shown as passed while
 * it is being re-run, an End marked reached on the round that failed, a repair round with no
 * mark on it because its submission is merely `waiting_for_session`. Those are decisions, not
 * markup, so they are checked here directly rather than by rendering and reading back.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_CHECK_STATUSES, WORKFLOW_GATE_WAIT_REASONS } from "../src/shared/workflow.ts";
import type {
  WorkflowDelivery,
  WorkflowEvidenceCoverageClaim,
  WorkflowEvidenceImage,
  WorkflowEvidenceReadinessCriterion,
  WorkflowEvidenceReadinessResult,
  WorkflowNodeAttempt,
  WorkflowRunDetail,
  WorkflowSubmission,
} from "../src/shared/workflow.ts";
import {
  carriedStageStatus,
  completionClaimOutcome,
  carriedStatus,
  checkOutcomeOf,
  checkStatus,
  queuedCheckFate,
  checkStatusView,
  disabledMemberStatus,
  disabledStatusFor,
  endStatus,
  errorView,
  evidenceActionError,
  evidenceCitationSentence,
  evidenceClaimStatus,
  eventLine,
  eventsByRound,
  firstLineOf,
  gateWaitSentence,
  humanDecisionSummary,
  humanDecisionsSummary,
  initialRunRecordPane,
  inheritedAttempts,
  inheritedPasses,
  priorAttemptPassed,
  latestAttemptsFor,
  elapsedSpansFor,
  stageElapsed,
  newestInheritedSource,
  nodeStatusesForSubmission,
  readCapturedContext,
  readinessActionLabel,
  restageClientItemId,
  restageDisabled,
  restageLabel,
  restageOffered,
  reviewerStatus,
  runEvidenceCriterionRows,
  evidenceChipLabel,
  openEvidenceTray,
  roundEvidenceCountLabel,
  roundFailedCaptureCount,
  roundFailedCaptureLabel,
  roundHoldsViewedSubmission,
  roundOpensEvidenceTray,
  completionClaimOutcomeSentences,
  completionClaimStatus,
  runCompletionClaims,
  runEvidenceCitations,
  runRecordSummary,
  runRefusedCompletionSentence,
  runRefusedSentence,
  runRoundGroups,
  runRounds,
  selectedSubmission,
  stageStatus,
  spentInspectorGateCondition,
  spentInspectorGateStatus,
  inspectorGateSentence,
  inspectorProgressText,
  localReviewGate,
  submissionRoundLabel,
  submissionStatus,
} from "../src/web/workflows/run-model.ts";
import type { RoundGroupView } from "../src/web/workflows/run-model.ts";

const submission = (
  id: string,
  round: number,
  overrides: Partial<WorkflowSubmission> = {},
): WorkflowSubmission => ({
  id,
  runId: "run",
  round,
  segment: 0,
  parentSubmissionId: null,
  continuationNodeId: null,
  continuationNodeAttemptId: null,
  mode: "full_workflow",
  triggerSource: "manual",
  triggerKey: `manual:${id}`,
  evidenceFingerprint: "fingerprint",
  context: {},
  evidence: {},
  prHeadSha: null,
  status: "completed",
  createdAt: round,
  updatedAt: round,
  completedAt: round,
  ...overrides,
});

const attempt = (
  id: string,
  submissionId: string,
  nodeId: string,
  overrides: Partial<WorkflowNodeAttempt> = {},
): WorkflowNodeAttempt => ({
  id,
  submissionId,
  nodeId,
  attempt: 1,
  state: "completed",
  persona: null,
  sessionAction: null,
  runner: "claude",
  model: "reviewer",
  verdict: null,
  output: null,
  retryAt: null,
  inputFingerprint: "input",
  error: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: 1,
  finishedAt: 2,
  ...overrides,
});

const detail = (
  submissions: WorkflowSubmission[],
  attempts: WorkflowNodeAttempt[],
  overrides: Partial<WorkflowRunDetail> = {},
): WorkflowRunDetail => ({
  submissions,
  attempts,
  events: [],
  receipts: [],
  deliveries: [],
  summary: { gate: "none" },
  run: { status: "running" },
  ...overrides,
} as unknown as WorkflowRunDetail);

interface SpentGateShape {
  historicalStatus?: "open" | "resolved";
  extraOpenFinding?: boolean;
  observedHead?: string | null;
  reviewedHead?: string | null;
  observedState?: "OPEN" | "CLOSED" | "MERGED" | null;
  reviewPosture?: "live" | "dry-run" | "off" | "not-allowlisted" | null;
  currentPosture?: "live" | "dry-run" | "off" | "not-allowlisted" | null;
  lastError?: string | null;
  missingInspection?: boolean;
  omitHistoricalRow?: boolean;
  tallyOffset?: number;
  latestMode?: "full_workflow" | "inspector_only";
  status?: "blocked" | "waiting_for_new_head";
}

const spentGateDetail = (shape: SpentGateShape = {}): WorkflowRunDetail => {
  const historicalStatus = shape.historicalStatus ?? "resolved";
  const findings = [
    ...(shape.omitHistoricalRow ? [] : [{
      id: "historical",
      prKey: "owner/repo#91",
      fingerprint: "historical-fingerprint",
      title: "Historical workflow finding",
      status: historicalStatus,
    }]),
    ...(shape.extraOpenFinding ? [{
      id: "current",
      prKey: "owner/repo#91",
      fingerprint: "current-fingerprint",
      title: "Current Inspector finding",
      status: "open",
    }] : []),
  ];
  const openFindings = findings.filter((finding) => finding.status !== "resolved").length;
  const resolvedFindings = findings.length - openFindings;
  const observedHead = shape.observedHead === undefined ? "current-head-123456789" : shape.observedHead;
  const reviewedHead = shape.reviewedHead === undefined ? observedHead : shape.reviewedHead;
  const status = shape.status ?? "blocked";
  return detail([
    submission("spent", 4, { mode: shape.latestMode ?? "inspector_only" }),
  ], [], {
    summary: {
      round: 4,
      maxRepairRounds: 3,
      gate: "blocked",
      gatePrNumber: 91,
    },
    run: { status, currentPhase: "round_limit" },
    inspectorGate: {
      state: {
        prKey: "owner/repo#91",
        prUrl: "https://github.com/owner/repo/pull/91",
        targetHeadSha: "failed-head-123456789",
        failedHeadSha: "failed-head-123456789",
        enteredAt: 8,
        lastObservedAt: 9,
        observedHeadSha: "failed-head-123456789",
        reviewPosture: "live",
        waitReason: "findings",
        findingFingerprints: ["historical-fingerprint"],
      },
      inspector: {
        enabled: true,
        mode: "live",
        posture: shape.currentPosture === undefined ? "live" : shape.currentPosture,
      },
      inspection: shape.missingInspection ? null : {
        key: "owner/repo#91",
        state: "open",
        observedState: shape.observedState === undefined ? "OPEN" : shape.observedState,
        observedHeadSha: observedHead,
        headSha: reviewedHead,
        reviewPosture: shape.reviewPosture === undefined ? "live" : shape.reviewPosture,
        lastError: shape.lastError ?? null,
        openFindings: openFindings + (shape.tallyOffset ?? 0),
        resolvedFindings,
      },
      findings,
    },
  } as unknown as Partial<WorkflowRunDetail>);
};

test("an unknown or absent round falls back to the newest one", () => {
  const rounds = [submission("s1", 1), submission("s2", 2)];
  const run = detail(rounds, []);
  assert.equal(selectedSubmission(run, null)?.id, "s2");
  assert.equal(selectedSubmission(run, "s1")?.id, "s1");
  // Run detail is reloaded on every mutation, so a round id held in component state can
  // outlive the run it came from. Showing an empty round would look like data loss.
  assert.equal(selectedSubmission(run, "gone")?.id, "s2");
  assert.equal(selectedSubmission(detail([], []), "s1"), null);
});

test("rounds are listed in execution order and a repair round is marked", () => {
  const rounds = runRounds(detail(
    [
      submission("s2", 2, { status: "running", completedAt: null }),
      submission("s1", 1, { status: "waiting_for_session", completedAt: null }),
      submission("s3", 3, { mode: "inspector_only" }),
    ],
    [attempt("a1", "s1", "node", { verdict: { verdict: "fail" } as never })],
  ));
  assert.deepEqual(rounds.map((round) => round.label), [
    "Round 1",
    "Round 2",
    "Round 3 · GitHub Inspector",
  ]);
  // The submission status alone would leave every healthy repair round unmarked, which is
  // the one round the mark exists for.
  assert.deepEqual(rounds[0]!.status, { tone: "failed", label: "Changes requested" });
  assert.deepEqual(rounds[1]!.status, { tone: "running", label: "Under review" });
  assert.equal(rounds[2]!.inspectorOnly, true);
});

test("a round's evidence snapshots collapse into one tile that keeps their tones", () => {
  // The defect: three rounds that captured evidence 3, 11 and 9 times drew twenty-three
  // tiles wrapping three rows deep, and read as twenty-three rounds.
  const submissions = [
    submission("r1s0", 1, { segment: 0, status: "waiting_for_evidence_readiness" }),
    submission("r1s1", 1, { segment: 1, status: "waiting_for_session", completedAt: null }),
    submission("r2s0", 2, { segment: 0, status: "failed" }),
    submission("r2s1", 2, { segment: 1, status: "running", completedAt: null }),
    submission("r3s0", 3, { segment: 0, mode: "inspector_only" }),
  ];
  const groups = runRoundGroups(runRounds(detail(submissions, [])));

  assert.deepEqual(groups.map((group) => group.label), [
    "Round 1",
    "Round 2",
    "Round 3 · GitHub Inspector",
  ]);
  assert.deepEqual(groups.map((group) => group.segments.length), [2, 2, 1]);
  // The tile wears the NEWEST snapshot's status, because that is what the round is doing
  // now - and the older snapshot keeps its own, which is the whole reason the tray's chips
  // carry a tone each.
  assert.deepEqual(groups[1]!.head.submissionId, "r2s1");
  assert.deepEqual(groups[1]!.status, { tone: "running", label: "Under review" });
  assert.deepEqual(
    groups[1]!.segments.map((segment) => segment.status.tone),
    ["failed", "running"],
    "a failed capture inside a collapsed round is still visible",
  );
  // Execution order survives the fold, in both directions.
  assert.deepEqual(
    groups.flatMap((group) => group.segments.map((segment) => segment.submissionId)),
    ["r1s0", "r1s1", "r2s0", "r2s1", "r3s0"],
  );

  // The tile's badge counts captures and does NOT move with the selection: the tray names
  // the snapshot, and a badge that also changed would shift this tile and every tile after
  // it on each chip a reader picks.
  assert.equal(roundEvidenceCountLabel(groups[1]!), "2 evidence");
  assert.equal(roundEvidenceCountLabel(groups[2]!), "1 evidence");
  // A chip names itself one-based, matching how the round label counts segments.
  assert.deepEqual(groups[1]!.segments.map(evidenceChipLabel), ["evidence 1", "evidence 2"]);
});

test("one tray opens, for the round being read, and never for a lone snapshot", () => {
  const submissions = [
    submission("r1s0", 1, { segment: 0 }),
    submission("r1s1", 1, { segment: 1 }),
    submission("r2s0", 2, { segment: 0 }),
  ];
  const groups = runRoundGroups(runRounds(detail(submissions, [])));

  // Whichever snapshot of round 1 is being read, round 1 owns the tray.
  assert.equal(openEvidenceTray(groups, "r1s0")?.round, 1);
  assert.equal(openEvidenceTray(groups, "r1s1")?.round, 1);
  // Round 2 captured once, so there is no choice to offer and nothing opens - even though
  // that round is perfectly well selected. Stamping a one-chip tray under it would spend a
  // panel on a distinction nobody is drawing.
  assert.equal(openEvidenceTray(groups, "r2s0"), null);
  // A submission id from another run, which is what stale component state looks like.
  assert.equal(openEvidenceTray(groups, "gone"), null);
  assert.equal(openEvidenceTray(groups, null), null);
});

test("a round's failure marker counts captures, not its own status line", () => {
  /**
   * The defect this pins, found in review: only the OPEN round draws a tray, and the tile
   * wears the NEWEST capture's status - so a failure that happened mid-round vanished as soon
   * as the reader looked at a different round. Round 2 below holds a failed capture and is
   * NOT the round being read; nothing on screen said so.
   */
  const groups = runRoundGroups(runRounds(detail([
    submission("r1s0", 1, { segment: 0 }),
    // Round 2 fails at its first capture, then carries on. Its newest is healthy, so its
    // status line cannot report the failure and its tray is closed while round 3 is read.
    submission("r2s0", 2, { segment: 0, status: "failed" }),
    submission("r2s1", 2, { segment: 1, status: "running", completedAt: null }),
    submission("r3s0", 3, { segment: 0, status: "running", completedAt: null }),
  ], [])));
  const [roundOne, roundTwo, roundThree] = groups as [
    RoundGroupView, RoundGroupView, RoundGroupView,
  ];

  // The round's status says nothing about the failure - that is the whole problem.
  assert.deepEqual(roundTwo.status, { tone: "running", label: "Under review" });
  // The marker does. It counts CAPTURES rather than reading the round's own status line,
  // which is the whole distinction: round 2 reports a failure its status cannot mention.
  assert.equal(roundFailedCaptureCount(roundTwo), 1);
  assert.equal(roundFailedCaptureLabel(roundTwo), "1 failed");
  //
  // Nothing here varies the SELECTION, and deliberately so: `roundFailedCaptureLabel` takes
  // only the round, so no selection can reach it and independence is a fact about the
  // signature rather than something a runtime assertion could fail on. Asserting it here by
  // looping over viewed ids would re-run one identical call and prove nothing. Where a
  // selection genuinely exists - the rendered tile - `e2e/specs/workflow-round-scrubber.spec.ts`
  // asserts the marker on round 2 while its tray is CLOSED and round 3 is being read, and that
  // assertion was confirmed to fail when the marker is not rendered.

  // Rounds with nothing failed carry no marker at all, so the strip stays quiet by default.
  assert.equal(roundFailedCaptureLabel(roundOne), null);
  assert.equal(roundFailedCaptureLabel(roundThree), null);
  assert.equal(roundFailedCaptureCount(roundOne), 0);

  // Every failed capture counts, including a newest one the status line already reports.
  const parked = runRoundGroups(runRounds(detail([
    submission("p0", 1, { segment: 0, status: "failed" }),
    submission("p1", 1, { segment: 1, status: "failed" }),
  ], [])));
  assert.equal(roundFailedCaptureLabel(parked[0]!), "2 failed");
});

test("the tile's own states come from the same predicates the tray is chosen with", () => {
  // What is at stake: ONE owner per rule. The tile decides its pressed, active, badge and
  // `aria-expanded` states from these two functions, and `openEvidenceTray` is composed from
  // the same two - so a tile cannot claim to be the active round while a different round's
  // tray is the one rendered.
  const groups = runRoundGroups(runRounds(detail([
    submission("r1s0", 1, { segment: 0 }),
    submission("r1s1", 1, { segment: 1 }),
    submission("r2s0", 2, { segment: 0 }),
  ], [])));
  const [roundOne, roundTwo] = groups as [RoundGroupView, RoundGroupView];

  // Ownership follows the VIEWED submission, whichever capture of the round it is.
  assert.equal(roundHoldsViewedSubmission(roundOne, "r1s1"), true);
  assert.equal(roundHoldsViewedSubmission(roundTwo, "r1s1"), false);
  assert.equal(roundHoldsViewedSubmission(roundOne, null), false);

  // Eligibility is about the round alone and says nothing about what is selected.
  assert.equal(roundOpensEvidenceTray(roundOne), true);
  assert.equal(roundOpensEvidenceTray(roundTwo), false);

  /**
   * The composition, and the trap it exists to stop: a LONE viewed snapshot owns the view
   * while opening no tray. So the tile cannot read its own ownership off `openEvidenceTray`
   * - round 2 here is the round being read, and that function correctly answers null for it.
   * Deriving `aria-pressed` from the tray would leave the round on screen unpressed.
   */
  assert.equal(openEvidenceTray(groups, "r2s0"), null);
  assert.equal(roundHoldsViewedSubmission(roundTwo, "r2s0"), true);

  // And where a tray IS open, it is exactly the round the ownership predicate picks.
  for (const viewed of ["r1s0", "r1s1"]) {
    const open = openEvidenceTray(groups, viewed);
    assert.ok(open, `round 1 should open a tray for ${viewed}`);
    assert.equal(roundHoldsViewedSubmission(open, viewed), true);
    assert.equal(roundOpensEvidenceTray(open), true);
    assert.equal(
      groups.filter((group) => roundHoldsViewedSubmission(group, viewed)).length,
      1,
      "exactly one round may own the viewed submission",
    );
  }
});

test("a round with no fail verdict is waiting, not failed", () => {
  assert.deepEqual(
    submissionStatus(submission("s", 1, { status: "waiting_for_session" }), false),
    { tone: "waiting", label: "Waiting for the session" },
  );
});

test("node statuses come from one submission, newest attempt, verdict first", () => {
  const run = detail(
    [submission("s1", 1), submission("s2", 2)],
    [
      attempt("old", "s1", "quality", { verdict: { verdict: "pass" } as never }),
      attempt("stale", "s2", "quality", { attempt: 1, state: "error" }),
      attempt("fresh", "s2", "quality", { attempt: 2, state: "running" }),
      attempt("done", "s2", "security", {
        state: "completed",
        verdict: { verdict: "fail" } as never,
      }),
    ],
  );
  assert.deepEqual(nodeStatusesForSubmission(run, "s2"), {
    quality: "running",
    security: "fail",
  });
  assert.deepEqual(nodeStatusesForSubmission(run, "s1"), { quality: "pass" });
  assert.deepEqual(nodeStatusesForSubmission(run, null), {});
});

test("the newest attempt answers for a node - its state AND its provider", () => {
  // One map, two readers: the strip's chip and its `runner · model` line. Read apart, a
  // retry that resolved a different provider shows a live status beside metadata about the
  // call that already failed.
  const run = detail(
    [submission("s1", 1)],
    [
      attempt("first", "s1", "quality", { attempt: 1, state: "error", runner: "claude", model: "old" }),
      attempt("retry", "s1", "quality", { attempt: 2, state: "running", runner: "codex", model: "new" }),
      attempt("only", "s1", "security", { attempt: 1, state: "queued" }),
    ],
  );
  const latest = latestAttemptsFor(run, "s1");
  assert.equal(latest.get("quality")?.id, "retry");
  assert.equal(latest.get("quality")?.model, "new");
  assert.equal(latest.get("security")?.id, "only");
  assert.deepEqual(nodeStatusesForSubmission(run, "s1"), { quality: "running", security: "queued" });
  assert.equal(latestAttemptsFor(run, null).size, 0);
  assert.equal(latestAttemptsFor(run, "gone").size, 0);
});

test("a member's clock runs from its launch and freezes when it settles", () => {
  // Counted from `createdAt`, the moment the round launched the member: a session action is
  // written straight into `waiting` with no `startedAt`, and must still get a clock.
  const run = detail(
    [submission("s1", 1), submission("s0", 0)],
    [
      attempt("typecheck", "s1", "typecheck", { createdAt: 1_000, startedAt: 4_000, finishedAt: 39_000 }),
      attempt("test", "s1", "test", { state: "running", createdAt: 1_000, startedAt: 2_000, finishedAt: null }),
      attempt("action", "s1", "rebase", { state: "waiting", createdAt: 5_000, startedAt: null, finishedAt: null }),
      attempt("other-round", "s0", "lint", { createdAt: 0, finishedAt: 9_000 }),
    ],
  );
  const spans = elapsedSpansFor(run, "s1");
  assert.deepEqual(spans.get("typecheck"), { startedAt: 1_000, finishedAt: 39_000 });
  assert.deepEqual(spans.get("test"), { startedAt: 1_000, finishedAt: null });
  assert.deepEqual(spans.get("rebase"), { startedAt: 5_000, finishedAt: null });
  assert.equal(spans.has("lint"), false, "another round's attempt has no clock in this one");
  assert.equal(elapsedSpansFor(run, null).size, 0);
});

test("a retried member's clock covers every try, and a settled row without a finish still freezes", () => {
  const run = detail(
    [submission("s1", 1)],
    [
      attempt("first", "s1", "quality", { attempt: 1, state: "error", createdAt: 1_000, finishedAt: 20_000 }),
      attempt("retry", "s1", "quality", { attempt: 2, state: "completed", createdAt: 21_000, finishedAt: 60_000 }),
      attempt("legacy", "s1", "security", { state: "cancelled", createdAt: 1_000, updatedAt: 8_000, finishedAt: null }),
    ],
  );
  const spans = elapsedSpansFor(run, "s1");
  assert.deepEqual(spans.get("quality"), { startedAt: 1_000, finishedAt: 60_000 });
  assert.deepEqual(spans.get("security"), { startedAt: 1_000, finishedAt: 8_000 });
});

test("a live member on a finished run freezes at the run's end instead of ticking forever", () => {
  const live = [attempt("a", "s1", "quality", { state: "running", createdAt: 1_000, finishedAt: null })];
  const cancelled = detail([submission("s1", 1)], live, {
    run: { status: "cancelled", updatedAt: 50_000, completedAt: 45_000 },
  } as Partial<WorkflowRunDetail>);
  assert.deepEqual(elapsedSpansFor(cancelled, "s1").get("quality"), { startedAt: 1_000, finishedAt: 45_000 });
  const blocked = detail([submission("s1", 1)], live, {
    run: { status: "blocked", updatedAt: 50_000, completedAt: null },
  } as Partial<WorkflowRunDetail>);
  assert.deepEqual(
    elapsedSpansFor(blocked, "s1").get("quality"),
    { startedAt: 1_000, finishedAt: null },
    "a blocked run can be revived, so its live members keep counting",
  );
});

test("a continuation segment keeps the clock of the action that authorized it", () => {
  // The action's attempt lives on the parent, but the child is the view a finished live action
  // lands on: without the carry its row would read Complete with no time at all.
  const parent = submission("parent", 1);
  const child = submission("child", 1, {
    segment: 1,
    parentSubmissionId: "parent",
    continuationNodeId: "rebase",
    continuationNodeAttemptId: "action",
  });
  const run = detail([parent, child], [
    attempt("action", "parent", "rebase", { state: "completed", createdAt: 1_000, finishedAt: 43_000 }),
    attempt("review", "child", "quality", { state: "running", createdAt: 44_000, finishedAt: null }),
  ]);
  const spans = elapsedSpansFor(run, "child");
  assert.deepEqual(spans.get("rebase"), { startedAt: 1_000, finishedAt: 43_000 });
  assert.deepEqual(spans.get("quality"), { startedAt: 44_000, finishedAt: null });

  // A row naming itself as its own parent must degrade, not recurse.
  const looped = detail([submission("self", 1, {
    parentSubmissionId: "self",
    continuationNodeId: "rebase",
    continuationNodeAttemptId: "own",
  })], [attempt("own", "self", "rebase", { createdAt: 1_000, finishedAt: 5_000 })]);
  assert.deepEqual(elapsedSpansFor(looped, "self").get("rebase"), { startedAt: 1_000, finishedAt: 5_000 });
});

test("a stage's clock spans its first launch to its last finish, live until every member settles", () => {
  assert.equal(stageElapsed([]), null);
  assert.equal(stageElapsed([null, null]), null);
  assert.deepEqual(
    stageElapsed([
      { startedAt: 2_000, finishedAt: 40_000 },
      { startedAt: 1_000, finishedAt: 13_000 },
      null,
    ]),
    { startedAt: 1_000, finishedAt: 40_000 },
    "a carried member neither starts nor holds open the stage clock",
  );
  assert.deepEqual(
    stageElapsed([
      { startedAt: 1_000, finishedAt: 40_000 },
      { startedAt: 1_000, finishedAt: null },
    ]),
    { startedAt: 1_000, finishedAt: null },
  );
});

test("a reviewer with no attempt this round has not started, which is not 'nothing to say'", () => {
  assert.deepEqual(reviewerStatus(undefined), { tone: "waiting", label: "Not started" });
  assert.deepEqual(reviewerStatus("pass"), { tone: "passed", label: "Passed" });
  assert.deepEqual(reviewerStatus("fail"), { tone: "failed", label: "Changes requested", changesRequested: true });
  assert.deepEqual(reviewerStatus("retry_wait"), { tone: "waiting", label: "Retrying" });
  // A state a newer daemon invented still renders as words rather than as nothing.
  assert.deepEqual(reviewerStatus("some_new_state"), { tone: "waiting", label: "some new state" });
});

test("a check uses deterministic status vocabulary, while Local Inspector fail verdicts read Changes requested", () => {
  assert.deepEqual(checkStatus(undefined), { tone: "waiting", label: "Not started" });
  assert.deepEqual(checkStatus("running"), { tone: "running", label: "Running" });
  assert.deepEqual(checkStatus("error"), { tone: "failed", label: "Command failed to run" });
  assert.deepEqual(checkStatus("pass"), { tone: "passed", label: "Passed" });
  assert.deepEqual(checkStatus("fail"), { tone: "failed", label: "Failed" });
  for (const slot of ["typecheck", "lint", "test", "build", "documentation", "coderabbit"] as const) {
    assert.deepEqual(checkStatus("fail", "failed", false, slot), { tone: "failed", label: "Failed" });
  }
  assert.deepEqual(
    checkStatus("fail", "failed", false, "inspector"),
    { tone: "failed", label: "Changes requested", changesRequested: true },
  );
  assert.deepEqual(
    checkStatus("completed", "failed", false, "inspector"),
    { tone: "failed", label: "Changes requested", changesRequested: true },
  );
  assert.deepEqual(
    checkStatus("error", null, false, "inspector"),
    { tone: "failed", label: "Command failed to run" },
  );
  assert.deepEqual(checkStatus("pass", "passed", false, "inspector"), { tone: "passed", label: "Passed" });
});

test("a queued check says what it is waiting for, by slot", () => {
  // A local Command waits for one of the daemon's shared check slots; the chip keeps its
  // word and the tooltip names the wait and where its limit is set.
  for (const slot of ["test", "lint", "typecheck"] as const) {
    const status = checkStatus("queued", null, false, slot);
    assert.equal(status.label, "Queued");
    assert.match(status.tooltip ?? "", /Waiting for a free check slot/);
    assert.match(status.tooltip ?? "", /Settings > Workflows > Check concurrency/);
  }
  // A CodeRabbit review never waits for a slot, so it must not claim to.
  const review = checkStatus("queued", null, false, "coderabbit");
  assert.equal(review.label, "Queued");
  assert.match(review.tooltip ?? "", /other CodeRabbit review/);
  assert.doesNotMatch(review.tooltip ?? "", /check slot\. The daemon/);
  // The wait so far leads the sentence, so a reader gets how long as well as what for.
  assert.match(checkStatus("queued", null, false, "test", 39 * 60_000 + 49_000).tooltip ?? "", /^Queued for 39m so far\. Waiting for a free check slot/);
  assert.match(checkStatus("queued", null, false, "lint", 12_000).tooltip ?? "", /^Queued for 12s so far\. /);
  assert.match(checkStatus("queued", null, false, "test", 3 * 3_600_000 + 5 * 60_000).tooltip ?? "", /^Queued for 3h 5m so far\. /);
  assert.match(checkStatus("queued", null, false, "coderabbit", 90_000).tooltip ?? "", /^Queued for 1m so far\. Waiting for this run's other CodeRabbit review/);
  // A round that ended never starts its queued check, so the chip must not promise a slot.
  const stopped = checkStatus("queued", null, false, "test", 60_000, "stopped");
  assert.equal(stopped.label, "Not started");
  assert.match(stopped.tooltip ?? "", /will not start/);
  assert.doesNotMatch(stopped.tooltip ?? "", /free check slot|Settings > Workflows/);
  // A check held with a blocked run keeps its Queued chip and says it starts if the run resumes.
  const held = checkStatus("queued", null, false, "test", 60_000, "held");
  assert.equal(held.label, "Queued");
  assert.match(held.tooltip ?? "", /not running right now.*once the run resumes/);
  assert.doesNotMatch(held.tooltip ?? "", /will not start/);
  assert.match(held.tooltip ?? "", /check slot is free/);
  // A CodeRabbit review never needs a slot, held or not.
  const heldReview = checkStatus("queued", null, false, "coderabbit", 60_000, "held");
  assert.match(heldReview.tooltip ?? "", /once the run resumes\./);
  assert.doesNotMatch(heldReview.tooltip ?? "", /check slot/);
  // Without a slot there is nothing true to add.
  assert.deepEqual(checkStatus("queued"), { tone: "waiting", label: "Queued" });
});

test("a queued check is waiting, held with its run, or stopped for good", () => {
  const detail = (run: string, round: string) => ({
    run: { status: run }, submissions: [{ id: "s1", status: round }],
  }) as unknown as Parameters<typeof queuedCheckFate>[0];
  assert.equal(queuedCheckFate(detail("running", "running"), "s1"), "waiting");
  // A blocked run is open and can resume (a round grant, a reattach), and its round has not ended.
  assert.equal(queuedCheckFate(detail("blocked", "running"), "s1"), "held");
  assert.equal(queuedCheckFate(detail("waiting_for_session", "running"), "s1"), "held");
  // A round that ended, a run that is over, or a round that is not there never starts it.
  assert.equal(queuedCheckFate(detail("running", "failed"), "s1"), "stopped");
  assert.equal(queuedCheckFate(detail("blocked", "failed"), "s1"), "stopped");
  assert.equal(queuedCheckFate(detail("cancelled", "running"), "s1"), "stopped");
  assert.equal(queuedCheckFate(detail("running", "running"), "other"), "stopped");
  assert.equal(queuedCheckFate(detail("running", "running"), null), "stopped");
});

test("a check that never ran says so, and is never laundered into Passed", () => {
  // The defect this pins: three of the four check outcomes ADVANCE the graph, and only one
  // of them means the command ran and succeeded. A slot with no command configured is
  // `skipped`; a build with no execution runtime records `unavailable`. Both finish as a
  // passing attempt, so reading the attempt state alone reports a green "Passed" for a
  // command that was never spawned - which tells an operator their typecheck and tests
  // succeeded when nothing ran. That is the exact assurance the shipped No-Mistakes Review
  // v2 must not fake, so the recorded OUTCOME wins over the attempt state.
  assert.deepEqual(checkStatus("pass", "unavailable"), {
    tone: "waiting",
    label: "Not run",
    tooltip: "This Command could not run. Open the run details for its recorded reason.",
    skipKind: "unavailable_check",
    degraded: true,
  });
  assert.deepEqual(checkStatus("pass", "skipped"), {
    tone: "waiting",
    label: "Skipped",
    tooltip: "Skipped because this machine configures nothing for this Command.",
    skipKind: "unconfigured_check",
    degraded: true,
  });
  // A check that genuinely ran keeps the ordinary vocabulary, and a real failure still wins.
  assert.deepEqual(checkStatus("pass", "passed"), { tone: "passed", label: "Passed" });
  assert.deepEqual(checkStatus("fail", "failed"), { tone: "failed", label: "Failed" });
  // No outcome recorded yet (queued, running, or an attempt that carries none) is unchanged.
  assert.deepEqual(checkStatus("running", null), { tone: "running", label: "Running" });
  assert.deepEqual(checkStatus(undefined, null), { tone: "waiting", label: "Not started" });
  // Every outcome that ADVANCES the gate without running says so. `passed` and `failed` are
  // excluded because they legitimately defer to the attempt state - they are the two where
  // the attempt and the outcome cannot disagree. A newly added status cannot slip through
  // here silently either way: `CHECK_OUTCOME_STATUSES` is an exhaustive
  // `Record<WorkflowCheckStatus, …>`, so it fails to compile until it declares what it means.
  for (const status of WORKFLOW_CHECK_STATUSES) {
    if (status === "passed" || status === "failed") continue;
    assert.notEqual(
      checkStatus("pass", status).label,
      "Passed",
      `${status} renders as a plain pass`,
    );
  }
});

test("a stage says how much of its gate was real", () => {
  // A stage of checks that never ran is finished, so "Waiting" would read as still in
  // flight - and "All passed" would launder the very claim the member chips refuse to make.
  const ran = checkStatus("pass", "passed");
  const notRun = checkStatus("pass", "unavailable");
  const skipped = checkStatus("pass", "skipped");
  assert.deepEqual(stageStatus([skipped, skipped]), {
    tone: "waiting",
    label: "Skipped",
    tooltip: "Skipped because this machine configures nothing for the Commands in this stage.",
    skipKind: "unconfigured_check",
    degraded: true,
  });
  assert.deepEqual(stageStatus([notRun, skipped]), {
    tone: "waiting",
    label: "None ran",
    tooltip: "One or more Commands in this stage did not run. Hover each one for its reason.",
    degraded: true,
  });
  assert.deepEqual(stageStatus([notRun]), {
    tone: "waiting",
    label: "Did not run",
    tooltip: "One or more Commands in this stage did not run. Hover each one for its reason.",
    degraded: true,
  });
  assert.equal(stageStatus([ran, notRun]).label, "Passed, 1 not run");
  assert.equal(stageStatus([ran, notRun]).degraded, true);
  // A stage whose checks all genuinely ran is an ordinary pass, with no caveat attached.
  assert.deepEqual(stageStatus([ran, ran]), { tone: "passed", label: "All passed" });
  // A real failure still outranks a gate that did not run.
  assert.equal(stageStatus([notRun, checkStatus("fail", "failed")]).tone, "failed");
});

/** A published version holding just the node kinds `inheritedPasses` reads. */
const version = (
  nodes: Array<{ id: string; kind: "persona" | "check" | "session_action" | "all_pass" }>,
): Partial<WorkflowRunDetail> => ({ version: { graph: { nodes } } } as never);

const PIPELINE = version([
  { id: "persona-node", kind: "persona" },
  { id: "check-node", kind: "check" },
  { id: "action-node", kind: "session_action" },
  { id: "join", kind: "all_pass" },
]);

const passed = (id: string, submissionId: string, nodeId: string): WorkflowNodeAttempt =>
  attempt(id, submissionId, nodeId, { verdict: { verdict: "pass" } as never });

/**
 * A check that RAN and succeeded, which is a different attempt from one that merely passed.
 *
 * Three of the four check outcomes advance the graph and only this one was earned, so a check
 * carries its outcome in `output` and the synthetic pass verdict beside it proves nothing.
 */
const passedCheck = (id: string, submissionId: string, nodeId: string): WorkflowNodeAttempt =>
  attempt(id, submissionId, nodeId, {
    verdict: { verdict: "pass" } as never,
    output: {
      status: "passed",
      slot: "test",
      command: ["npm", "test"],
      exitCode: 0,
      output: "",
      truncatedBytes: 0,
      note: "The command exited 0.",
    },
  });

test("a carried stage reads as neutral and names the round its pass came from", () => {
  // NOT `tone: "passed"`. The stage did not run in the round being read, and a green chip on
  // it is the same false assurance `degraded` exists to prevent elsewhere. The round is in the
  // tooltip because reaching it used to mean leaving the round on screen to go and look.
  assert.deepEqual(carriedStatus("Round 1 · evidence 1"), {
    tone: "stopped",
    label: "Not re-run",
    tooltip: "Not re-run in this round. It passed in Round 1 · evidence 1, and that pass still stands.",
    skipKind: "carried_pass",
  });
  // One source named; several collapse rather than picking one and claiming it for all.
  assert.equal(carriedStageStatus(["Round 1", "Round 1"]).tooltip, carriedStatus("Round 1").tooltip);
  assert.match(carriedStageStatus(["Round 1", "Round 2"]).tooltip!, /Every member passed/);
  assert.equal(carriedStageStatus(["Round 1", "Round 2"]).skipKind, "carried_pass");
});

test("a repair round claims no inherited pass until the engine records reuse", () => {
  // A repair queues the graph again. Before claim time it may still run a judge, depending
  // on policy, so an absent attempt alone is never proof that an earlier pass stands.
  const first = submission("full-1", 1);
  const repair = submission("full-2", 2);
  const run = detail([first, repair], [passed("a", first.id, "persona-node")], PIPELINE);
  assert.equal(inheritedPasses(run, repair).size, 0);
});

test("a continuation segment carries the parent's passes, by the recorded parent link", () => {
  const parent = submission("seg-0", 1);
  const child = submission("seg-1", 1, { segment: 1, parentSubmissionId: parent.id });
  // A sibling round that is NOT this segment's parent, to prove the walk follows the durable
  // link rather than "whatever submission came before".
  const unrelated = submission("other", 1, { createdAt: 0, updatedAt: 0 });
  const run = detail(
    [unrelated, parent, child],
    [
      passed("p", parent.id, "persona-node"),
      passedCheck("c", parent.id, "check-node"),
      passed("u", unrelated.id, "action-node"),
      // The action that authorized the segment ran in the child; it owns its own outcome.
      passed("a", child.id, "action-node"),
    ],
    PIPELINE,
  );
  const inherited = inheritedPasses(run, child);
  assert.deepEqual([...inherited.keys()].sort(), ["check-node", "persona-node"]);
  assert.equal(inherited.get("persona-node")!.submission.id, parent.id);
  assert.equal(inherited.get("persona-node")!.roundLabel, "Round 1 · evidence 1");
  // A node that ran HERE keeps its own result, whatever an ancestor said.
  assert.equal(inherited.has("action-node"), false);
});

test("a carried pass is the nearest recorded outcome, never an older one reaching past it", () => {
  // The failure this prevents: a node that passed in round 1, failed in round 2, and did not
  // run in a round-2 segment must not resurrect round 1's pass. The nearest outcome is the
  // current one, so the walk stops at it even though it is not a pass.
  const first = submission("seg-0", 1);
  const second = submission("seg-1", 1, { segment: 1, parentSubmissionId: first.id });
  const third = submission("seg-2", 1, { segment: 2, parentSubmissionId: second.id });
  const run = detail(
    [first, second, third],
    [
      passed("p1", first.id, "persona-node"),
      attempt("p2", second.id, "persona-node", { verdict: { verdict: "fail" } as never }),
      passedCheck("c1", first.id, "check-node"),
    ],
    PIPELINE,
  );
  const inherited = inheritedPasses(run, third);
  assert.equal(inherited.has("persona-node"), false);
  // The check never ran in segment 2, so its round-1 pass is still the nearest outcome.
  assert.equal(inherited.get("check-node")!.submission.id, first.id);
});

test("an Inspector-only round carries only earned outcomes from the preceding full round", () => {
  const first = submission("full-1", 1);
  const previous = submission("full-2", 2);
  const inspector = submission("inspector", 3, { mode: "inspector_only" });
  const skippedCheck = attempt("check", previous.id, "check-node", {
    verdict: { verdict: "pass" } as never,
    output: {
      status: "skipped",
      slot: "test",
      command: null,
      exitCode: null,
      output: "",
      truncatedBytes: 0,
      note: "No command is configured.",
    },
  });
  const run = detail(
    [first, previous, inspector],
    [passed("stale", first.id, "action-node"), passed("p", previous.id, "persona-node"), skippedCheck],
    PIPELINE,
  );
  const inherited = inheritedPasses(run, inspector);
  // A check that never spawned did not earn a pass, so it is not one this round can carry.
  assert.deepEqual([...inherited.keys()], ["persona-node"]);
  assert.equal(inherited.get("persona-node")!.roundLabel, "Round 2");
});

test("a completed session action is never carried, because it passed nothing", () => {
  // An action reports a LIFECYCLE, never an outcome - nothing about one may read Passed - so
  // a "✓ Passed in Round 1" line is the one thing it must never be given. It is also the wrong
  // claim about the wrong node: the continuation segment exists BECAUSE the action completed,
  // so the reader's question there is what the action DID, which its own chip already answers.
  const parent = submission("seg-0", 1);
  const child = submission("seg-1", 1, { segment: 1, parentSubmissionId: parent.id });
  const complete = attempt("act", parent.id, "action-node", {
    state: "completed" as never,
    output: { outcome: "complete" } as never,
  });
  // The fixture is a REAL completed action, proven here rather than assumed: an output the
  // completion schema rejects would make the assertion below pass while proving nothing, which
  // is exactly how this case first went green against an exclusion that was not being tested.
  assert.equal(priorAttemptPassed("session_action", complete), true);
  const run = detail(
    [parent, child],
    [complete, passed("p", parent.id, "persona-node")],
    PIPELINE,
  );
  const inherited = inheritedPasses(run, child);
  assert.deepEqual([...inherited.keys()], ["persona-node"]);
  // The attempt is still REACHABLE for a row that wants the nearest recorded outcome; it is
  // only the carried-pass treatment the action is kept out of.
  assert.ok(inheritedAttempts(run, child).has("action-node"));
});

test("display inheritance stays wider than carrying, so a skipped check keeps its reason", () => {
  // The regression this split exists for. An unconfigured command records `skipped`, never
  // `passed`, so it is correctly not carried - but reading a row's OUTCOME from the pass map
  // left the amber check with no recorded outcome at all, and the sentence saying why it is
  // amber went with it.
  const previous = submission("full-1", 1);
  const inspector = submission("inspector", 2, { mode: "inspector_only" });
  const skippedCheck = attempt("check", previous.id, "check-node", {
    verdict: { verdict: "pass" } as never,
    output: {
      status: "skipped",
      slot: "test",
      command: null,
      exitCode: null,
      output: "",
      truncatedBytes: 0,
      note: "No command is configured.",
    },
  });
  const run = detail([previous, inspector], [skippedCheck], PIPELINE);
  assert.equal(inheritedPasses(run, inspector).size, 0);
  const outcomes = inheritedAttempts(run, inspector);
  assert.deepEqual([...outcomes.keys()], ["check-node"]);
  assert.equal(checkOutcomeOf(outcomes.get("check-node")!.attempt)?.status, "skipped");
});

test("a member with no authored node, or no version at all, carries nothing", () => {
  const parent = submission("seg-0", 1);
  const child = submission("seg-1", 1, { segment: 1, parentSubmissionId: parent.id });
  const attempts = [passed("s", parent.id, "stale-node")];
  // A stale id that resolves to no graph node must keep its ordinary status rather than
  // borrowing a carried one: the bypass policy proves nothing about a malformed member.
  assert.equal(inheritedPasses(detail([parent, child], attempts, PIPELINE), child).size, 0);
  assert.equal(inheritedPasses(detail([parent, child], attempts), child).size, 0);
  assert.equal(inheritedPasses(detail([parent, child], attempts, PIPELINE), null).size, 0);
});

test("a corrupt parent chain degrades instead of hanging the reader", () => {
  const a = submission("a", 1, { segment: 1, parentSubmissionId: "b" });
  const b = submission("b", 1, { segment: 2, parentSubmissionId: "a" });
  assert.equal(inheritedPasses(detail([a, b], [], PIPELINE), a).size, 0);
  // A parent id naming a submission this run does not hold stops the walk rather than throwing.
  const orphan = submission("orphan", 1, { segment: 1, parentSubmissionId: "gone" });
  assert.equal(inheritedPasses(detail([orphan], [], PIPELINE), orphan).size, 0);
});

test("the carried source a one-slot surface names is the newest one", () => {
  const early = submission("early", 1);
  const late = submission("late", 2, { segment: 1 });
  const pass = (source: WorkflowSubmission) =>
    ({ attempt: passed("x", source.id, "n"), submission: source, roundLabel: source.id });
  assert.equal(newestInheritedSource([]), null);
  assert.equal(newestInheritedSource([pass(early), pass(late)])!.submission.id, "late");
  assert.equal(newestInheritedSource([pass(late), pass(early)])!.submission.id, "late");
});

test("a carried stage cites the round by the scrubber's own label", () => {
  // One dialect: a stage citing "Round 1 · evidence 1" and a scrubber tab reading something
  // else for the same submission would make the link between them look broken.
  const first = submission("s1", 1);
  const second = submission("s2", 1, { segment: 1, parentSubmissionId: first.id });
  const lone = submission("s3", 2);
  const run = detail([first, second, lone], []);
  assert.equal(submissionRoundLabel(run, first), "Round 1 · evidence 1");
  assert.equal(submissionRoundLabel(run, second), "Round 1 · evidence 2");
  // A round with one segment draws no distinction, so it is stamped with none.
  assert.equal(submissionRoundLabel(run, lone), "Round 2");
  assert.equal(
    submissionRoundLabel(run, lone),
    runRounds(run).find((round) => round.submissionId === lone.id)!.label,
  );
});

test("the Disabled chip follows the engine's claim-time boundary, never a reached outcome", () => {
  const set = ["judge"];
  const attempt = (over: { state: string; verdict?: unknown; output?: unknown }) => ({
    state: over.state as never,
    verdict: (over.verdict ?? null) as never,
    output: (over.output ?? null) as never,
  });
  // Work the auto-pass will convert reads Disabled: nothing yet, queued, retrying, or
  // cancelled before any verdict existed.
  assert.deepEqual(disabledStatusFor(set, "judge", undefined), disabledMemberStatus());
  assert.deepEqual(disabledStatusFor(set, "judge", attempt({ state: "queued" })), disabledMemberStatus());
  assert.deepEqual(disabledStatusFor(set, "judge", attempt({ state: "retry_wait" })), disabledMemberStatus());
  assert.deepEqual(disabledStatusFor(set, "judge", attempt({ state: "cancelled" })), disabledMemberStatus());
  // The engine's own synthetic auto-pass marks itself and reads Disabled too.
  assert.deepEqual(
    disabledStatusFor(set, "judge", attempt({
      state: "completed",
      verdict: { verdict: "pass" },
      output: { outcome: "pass", disabled: true },
    })),
    disabledMemberStatus(),
  );
  // An outcome the round already reached stands: a recorded failure, a live review, an
  // infrastructure error, and a late audit-only verdict all keep their real chips.
  assert.equal(disabledStatusFor(set, "judge", attempt({ state: "completed", verdict: { verdict: "fail" } })), null);
  assert.equal(disabledStatusFor(set, "judge", attempt({ state: "running" })), null);
  assert.equal(disabledStatusFor(set, "judge", attempt({ state: "error" })), null);
  assert.equal(disabledStatusFor(set, "judge", attempt({ state: "cancelled", verdict: { verdict: "fail" } })), null);
  // A node that is not disabled never gets the override, whatever its state.
  assert.equal(disabledStatusFor(set, "other", undefined), null);
  assert.equal(disabledStatusFor([], "judge", undefined), null);
  assert.equal(disabledStatusFor(undefined, "judge", undefined), null);
});

test("a disabled member reads red on its own chip and as not-run in the stage fold", () => {
  const disabled = disabledMemberStatus();
  // The chip itself is the red "Disabled" indicator the operator clicked for...
  assert.equal(disabled.tone, "failed");
  assert.equal(disabled.label, "Disabled");
  assert.equal(disabled.degraded, true);
  // ...but disabling is how an operator forces a stage PAST a member, so the fold must not
  // call the stage failed. With a passed sibling it counts among the not-run gates.
  const ran = checkStatus("pass", "passed");
  assert.deepEqual(stageStatus([ran, disabled]), {
    tone: "waiting",
    label: "Passed, 1 not run",
    tooltip: "One or more Commands in this stage did not run. Hover each one for its reason.",
    degraded: true,
  });
  // A wholly disabled stage is finished, not waiting on anything.
  assert.equal(stageStatus([disabled]).label, "Did not run");
  // A real failure beside a disabled member still fails the stage.
  assert.equal(stageStatus([disabled, reviewerStatus("fail")]).tone, "failed");
});

test("a stage passes only when all of it passed, folds change requests separately from genuine failures, and lets real failures win", () => {
  const pass = reviewerStatus("pass");
  const fail = reviewerStatus("fail");
  const providerError = reviewerStatus("error");
  const inspectorChanges = checkStatus("fail", "failed", false, "inspector");
  const inspectorError = checkStatus("error", null, false, "inspector");
  const commandFail = checkStatus("fail", "failed", false, "test");
  const running = reviewerStatus("running");
  const queued = reviewerStatus("queued");
  assert.equal(stageStatus([pass, pass]).label, "All passed");
  assert.equal(stageStatus([pass]).label, "Passed");
  assert.deepEqual(stageStatus([pass, fail]), { tone: "failed", label: "Changes requested", changesRequested: true });
  // A change request outranks work still in flight: the stage cannot pass any more.
  assert.deepEqual(stageStatus([fail, running]), { tone: "failed", label: "Changes requested", changesRequested: true });
  assert.deepEqual(stageStatus([fail]), { tone: "failed", label: "Changes requested", changesRequested: true });
  assert.deepEqual(stageStatus([inspectorChanges]), { tone: "failed", label: "Changes requested", changesRequested: true });
  assert.deepEqual(stageStatus([disabledMemberStatus(), fail]), { tone: "failed", label: "Changes requested", changesRequested: true });
  // Genuine failures always fold to Failed, even when paired with a change request.
  assert.deepEqual(stageStatus([commandFail]), { tone: "failed", label: "Failed" });
  assert.deepEqual(stageStatus([inspectorError]), { tone: "failed", label: "Failed" });
  assert.deepEqual(stageStatus([providerError]), { tone: "failed", label: "Failed" });
  assert.deepEqual(stageStatus([fail, providerError]), { tone: "failed", label: "Failed" });
  assert.deepEqual(stageStatus([fail, commandFail]), { tone: "failed", label: "Failed" });
  assert.deepEqual(stageStatus([inspectorChanges, commandFail]), { tone: "failed", label: "Failed" });
  assert.equal(stageStatus([pass, running]).tone, "running");
  assert.equal(stageStatus([pass, queued]).tone, "waiting");
  assert.equal(stageStatus([running]).label, "Running");
  assert.equal(stageStatus([]).label, "No members");
});

test("the End terminus never reads the live run onto an older round", () => {
  const completed = detail([submission("s1", 1)], [], {
    run: { status: "completed" },
    summary: { gate: "none" },
  } as unknown as Partial<WorkflowRunDetail>);
  const failedRound = submission("s0", 0, { status: "waiting_for_session" });
  assert.deepEqual(endStatus(completed, submission("s1", 1), true), {
    tone: "passed",
    label: "Completed",
  });
  assert.deepEqual(endStatus(completed, failedRound, false), {
    tone: "waiting",
    label: "Not reached",
  });
});

test("every gate wait reason has a sentence, and a satisfied gate says so", () => {
  for (const reason of WORKFLOW_GATE_WAIT_REASONS) {
    const text = gateWaitSentence(reason);
    assert.ok(text.length > 20, `${reason} has no sentence`);
    assert.doesNotMatch(text, /_/, `${reason}'s sentence still reads as a code`);
  }
  assert.match(gateWaitSentence(null), /has reviewed/);
});

test("a spent Inspector gate reconciles historical findings with current exact-head truth", () => {
  const clean = spentGateDetail();
  assert.deepEqual(spentInspectorGateCondition(clean), {
    kind: "clean_exact_head",
    headSha: "current-head-123456789",
  });
  assert.deepEqual(spentInspectorGateStatus(clean), {
    tone: "waiting",
    label: "Clean head ready",
  });
  assert.match(inspectorGateSentence(clean), /exact open pull-request head current-head/);
  assert.match(inspectorGateSentence(clean), /workflow remains stopped until you adopt it/i);

  assert.deepEqual(
    spentInspectorGateCondition(spentGateDetail({ historicalStatus: "open" })),
    {
      kind: "historical_findings_open",
      currentOpenFindings: 1,
      historicalOpenFindings: 1,
    },
  );
  assert.deepEqual(
    spentInspectorGateCondition(spentGateDetail({ extraOpenFinding: true })),
    { kind: "current_findings_open", currentOpenFindings: 1 },
  );
  assert.deepEqual(
    spentInspectorGateCondition(spentGateDetail({ reviewedHead: null })),
    { kind: "awaiting_current_review", observedHeadSha: "current-head-123456789" },
  );
});

test("a spent Inspector gate fails closed on unavailable or inconsistent current evidence", () => {
  const cases: Array<[string, SpentGateShape, string]> = [
    ["missing inspection", { missingInspection: true }, "missing_inspection"],
    ["closed observation", { observedState: "CLOSED" }, "pull_request_closed"],
    ["missing observed head", { observedHead: null, reviewedHead: null }, "missing_observation"],
    ["mismatched reviewed head", { reviewedHead: "older-head" }, "head_mismatch"],
    ["non-live review", { reviewPosture: "dry-run" }, "review_not_live"],
    ["non-live current posture", { currentPosture: "off" }, "review_not_live"],
    ["review error", { lastError: "provider failed" }, "review_error"],
    ["missing historical row", { omitHistoricalRow: true }, "finding_ledger_inconsistent"],
    ["contradictory tallies", { tallyOffset: 1 }, "finding_ledger_inconsistent"],
  ];
  for (const [label, shape, problem] of cases) {
    assert.deepEqual(
      spentInspectorGateCondition(spentGateDetail(shape)),
      { kind: "evidence_unavailable", problem },
      label,
    );
  }
  assert.equal(spentInspectorGateCondition(spentGateDetail({ latestMode: "full_workflow" })), null);
  assert.equal(spentInspectorGateCondition(spentGateDetail({ status: "waiting_for_new_head" })), null);
});

test("a durable error becomes a sentence and keeps its code beside it", () => {
  assert.deepEqual(errorView("outcome_unknown"), {
    sentence: "The write may or may not have landed.",
    code: "outcome_unknown",
  });
  // A code with no written sentence still reads as words, and is still quotable.
  assert.deepEqual(errorView("provider_timeout"), {
    sentence: "Provider timeout.",
    code: "provider_timeout",
  });
  // An exception message is already a sentence; inventing a code for it would be a lie.
  assert.deepEqual(errorView("Session identity changed during capture"), {
    sentence: "Session identity changed during capture",
    code: null,
  });
  assert.equal(errorView(null), null);
  assert.equal(errorView(""), null);
});

test("a captured context is validated before it is read, field by field", () => {
  // `contextState` answers for the RUN, so a scrubbed round can be unreadable while the run's
  // verdict says captured. A shape check that only proved three fields were objects let that
  // round reach a render which does `humanDecisions.length` and maps `constraints` into JSX -
  // an exception that takes the whole Runs view down, and an object handed to React as a
  // child. Every field the render touches is checked here instead.
  const valid = {
    primaryGoal: { rawPrompt: "GOAL", refined: null, sourceNoteKey: "note" },
    humanDecisions: [{ decision: "Keep it", rationale: null, source: { kind: "review", id: "r" } }],
    constraints: ["No server change"],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent: "claude", name: "work", cwd: "/repo", branch: "main" },
    evidence: {
      headSha: "abc",
      diffFingerprint: "d",
      diff: "",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: 0,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
    },
    compaction: { status: "model", runner: "claude", model: "cheap", error: null },
  };
  assert.equal(readCapturedContext(valid), valid);
  // The exact shape the Inspector named: three objects, nothing inside them.
  assert.equal(readCapturedContext({ primaryGoal: {}, evidence: {}, compaction: {} }), null);
  assert.equal(readCapturedContext({ ...valid, humanDecisions: undefined }), null);
  // A decision is rendered with its source, so one without a source is unreadable.
  assert.equal(readCapturedContext({ ...valid, humanDecisions: [{ decision: "x" }] }), null);
  // A non-string constraint would be handed to React as a child.
  assert.equal(readCapturedContext({ ...valid, constraints: [{ text: "no" }] }), null);
  assert.equal(readCapturedContext({ ...valid, evidence: { headSha: "abc" } }), null);
  assert.equal(readCapturedContext({ ...valid, compaction: {} }), null);
  assert.equal(readCapturedContext({ ...valid, primaryGoal: { refined: "only" } }), null);
  assert.equal(readCapturedContext(null), null);
  assert.equal(readCapturedContext([]), null);
  assert.equal(readCapturedContext({}), null);
});

test("timeline events are phrased in names and carry their round forward", () => {
  const run = detail(
    [submission("s1", 1), submission("s2", 2)],
    [],
    {
      events: [
        { id: 1, runId: "run", timestamp: 1, kind: "run_created", payload: { triggerSource: "manual" } },
        {
          id: 2,
          runId: "run",
          timestamp: 2,
          kind: "persona_verdict",
          payload: { nodeId: "node-uuid", verdict: "fail", submissionId: "s1" },
        },
        // No submission and no round: it belongs to whatever round was running when it was
        // written, which is the cursor carried forward.
        { id: 3, runId: "run", timestamp: 3, kind: "delivery_prepared", payload: { deliveryId: "d" } },
        { id: 4, runId: "run", timestamp: 4, kind: "submission_created", payload: { submissionId: "s2" } },
      ],
    } as unknown as Partial<WorkflowRunDetail>,
  );
  const grouped = eventsByRound(run);
  assert.deepEqual([...grouped.keys()], [0, 1, 2]);
  assert.deepEqual(grouped.get(1)!.map((event) => event.id), [2, 3]);

  const names = { node: (id: string) => id === "node-uuid" ? "Quality reviewer" : null, round: () => 1 };
  const verdict = eventLine(grouped.get(1)![0]!, names, 1);
  assert.equal(verdict.title, "Persona verdict");
  assert.match(verdict.detail, /Quality reviewer/);
  assert.match(verdict.detail, /verdict fail/);
  // The id the name came from never survives into the line.
  assert.doesNotMatch(verdict.detail, /node-uuid/);
  // Nor does the round it is already filed under - every line repeating its own heading is
  // the noise this replaced. Read under another heading, it says so.
  assert.doesNotMatch(verdict.detail, /round 1/);
  assert.match(eventLine(grouped.get(1)![0]!, names, 0).detail, /round 1/);
  // A payload that is nothing but a durable handle says nothing at all here: the id belongs
  // to the run export.
  const prepared = eventLine(grouped.get(1)![1]!, names, 1);
  assert.equal(prepared.title, "Delivery prepared");
  assert.equal(prepared.detail, "");
});

test("the two guardrail events read as operator prose in the timeline without a widget", () => {
  const names = { node: (id: string) => id === "quality" ? "Code Quality Judge" : null, round: () => 1 };
  // A Persona failing a submission the preflight passed. The reviewer is named, the durable
  // ids stay in the export, and the reader is told which gate said what.
  const disagreement = eventLine({
    id: 7,
    runId: "run",
    timestamp: 7,
    kind: "readiness_review_disagreement",
    payload: {
      submissionId: "s1",
      nodeId: "quality",
      persona: "Code Quality Judge",
      round: 1,
      segment: 0,
      policy: "criterion_mapped_v1",
      evaluatorVersion: "criterion_mapped_v1",
      readiness: "ready",
      summary: "No acceptance criterion coverage was declared",
    },
  }, names, 1);
  assert.equal(disagreement.title, "Readiness review disagreement");
  assert.match(disagreement.detail, /Code Quality Judge/);
  assert.match(disagreement.detail, /readiness ready/);
  assert.match(disagreement.detail, /No acceptance criterion coverage was declared/);
  assert.doesNotMatch(disagreement.detail, /s1/);

  // The round that spent its refinements. The count and the limit are the two numbers an
  // operator needs to know the block is a bound rather than a failure.
  const exhausted = eventLine({
    id: 8,
    runId: "run",
    timestamp: 8,
    kind: "preflight_refinement_exhausted",
    payload: {
      submissionId: "s1",
      round: 1,
      segment: 2,
      refinements: 2,
      limit: 2,
      manualRetry: true,
    },
  }, names, 1);
  assert.equal(exhausted.title, "Preflight refinement exhausted");
  assert.match(exhausted.detail, /refinements 2/);
  assert.match(exhausted.detail, /limit 2/);
  // A true boolean prints its key, which for a camelCase key is the key itself. That is the
  // existing rendering rule for every boolean payload field, not something this event opts into.
  assert.match(exhausted.detail, /manualRetry/);
});

// ---- Check outcomes ----
//
// Vocabulary lives in this module so a new durable enum value fails typecheck until somebody
// says what it means to a human. The reason a check needs its own entry rather than borrowing
// the verdict's two words is that four of its five statuses PASS, and they are not the same
// kind of pass: "the command ran and was satisfied", "nobody configured one", "nobody
// authorized one", and "it already ran as often as this run allows" send an operator to four
// different places. Two of them share the LABEL "Skipped", which is why the assertion below
// is on the sentence: both are genuinely skips, and what differs is the reason.

test("every check status has a distinct label and sentence", () => {
  const seen = new Map<string, string>();
  for (const status of WORKFLOW_CHECK_STATUSES) {
    const view = checkStatusView(status);
    assert.ok(view.label.length > 0, `${status} has no label`);
    assert.match(view.sentence, /\.$/, `${status}'s sentence is not a sentence`);
    assert.ok(!seen.has(view.sentence), `${status} reuses ${seen.get(view.sentence)}'s sentence`);
    seen.set(view.sentence, status);
    // The durable spelling never reaches the screen as itself.
    assert.notEqual(view.label, status);
  }
});

test("a check outcome is read from output_json, and a Persona attempt is not mistaken for one", () => {
  const outcome = {
    status: "failed",
    slot: "typecheck",
    command: ["npm", "run", "typecheck"],
    exitCode: 2,
    output: "error TS2345",
    truncatedBytes: 0,
    note: "`npm run typecheck` exited 2.",
  };
  assert.deepEqual(checkOutcomeOf(attempt("a", "s", "gate", { output: outcome })), {
    ...outcome,
    artifacts: [],
    timeoutMs: null,
  });
  // A Persona attempt's `output_json` is a feedback packet, and reading it as a check would
  // draw an exit-code card over a reviewer's verdict.
  assert.equal(
    checkOutcomeOf(attempt("b", "s", "p1", {
      output: { personaName: "Reviewer", summary: "Needs work", requestedChanges: ["Fix it"] },
    })),
    null,
  );
  assert.equal(checkOutcomeOf(attempt("c", "s", "gate", { output: null })), null);
  // A status a newer build wrote is not a check this build can draw, so it declines rather
  // than rendering an outcome it cannot describe.
  assert.equal(
    checkOutcomeOf(attempt("d", "s", "gate", { output: { ...outcome, status: "flaky" } })),
    null,
  );
});

/**
 * What the tab labels claim before anyone opens the pane behind them.
 *
 * This consolidation's new failure mode is a wrong number in a closed summary. A long page is
 * merely long; a tab reading "Deliveries 4" over a ledger holding three, or "9 recorded" over a
 * list of eight, is the surface lying to a reader who has no reason to check. Every count and
 * every summary sentence is therefore derived once, here, and pinned directly.
 */
const delivery = (
  id: string,
  submissionId: string,
  state: WorkflowDelivery["state"],
  overrides: Partial<WorkflowDelivery> = {},
): WorkflowDelivery => ({
  id,
  runId: "run",
  submissionId,
  kind: "persona_feedback",
  nodeAttemptId: null,
  sessionId: "session",
  noteKey: "note",
  payload: "PACKET",
  payloadSha256: "a".repeat(64),
  state,
  error: null,
  createdAt: 1,
  updatedAt: 2,
  deliveredAt: state === "delivered" ? 3 : null,
  ...overrides,
});

const snapshot = (overrides: Record<string, unknown> = {}): WorkflowSubmission["context"] => ({
  primaryGoal: { rawPrompt: "RAW GOAL", refined: "Refined goal", sourceNoteKey: "note" },
  humanDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "session", cwd: null, branch: null },
  evidence: {
    headSha: "1665b769cafe",
    diffFingerprint: "diff",
    diff: "",
    diffTruncated: false,
    workingTreeDirty: true,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: null,
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
  },
  compaction: { status: "model", runner: "claude", model: "claude-haiku-4-5", error: null },
  ...overrides,
}) as unknown as WorkflowSubmission["context"];

test("runRecordSummary counts deliveries by state and names the newest confirmed one", () => {
  const base = detail([submission("s1", 1), submission("s2", 2)], [], {
    deliveries: [
      delivery("d1", "s1", "delivered", { deliveredAt: 100 }),
      delivery("d2", "s1", "delivered", { deliveredAt: 400 }),
      // A refused packet transitions too, so `updatedAt` is deliberately the newest row here:
      // "Newest" is the last time something actually REACHED the session, never the last time
      // the ledger moved.
      delivery("d3", "s2", "refused", { updatedAt: 900 }),
      delivery("d4", "s2", "uncertain"),
      delivery("d5", "s2", "prepared"),
      delivery("d6", "s2", "cancelled"),
    ],
  });
  const { deliveries } = runRecordSummary(base, base.submissions[1]!);
  assert.equal(deliveries.total, 6);
  assert.equal(deliveries.delivered, 2);
  assert.equal(deliveries.refused, 1);
  assert.equal(deliveries.uncertain, 1);
  assert.equal(deliveries.inFlight, 1);
  assert.equal(deliveries.cancelled, 1);
  assert.equal(deliveries.newestDeliveredAt, 400);
  assert.equal(deliveries.inViewedRound, 4);
  assert.equal(deliveries.blocking, true);

  // The clean case: nothing blocking, and "newest" is honest about there being none.
  const clean = detail([submission("s1", 1)], [], {
    deliveries: [delivery("d1", "s1", "prepared")],
  });
  const cleanSummary = runRecordSummary(clean, clean.submissions[0]!).deliveries;
  assert.equal(cleanSummary.blocking, false);
  assert.equal(cleanSummary.newestDeliveredAt, null);
  assert.equal(cleanSummary.delivered, 0);

  // And the empty one, which is what withholds the tab entirely.
  const empty = runRecordSummary(detail([submission("s1", 1)], []), null).deliveries;
  assert.equal(empty.total, 0);
  assert.equal(empty.inViewedRound, 0);
  assert.equal(empty.blocking, false);
});

test("runRecordSummary reads the viewed round's intent, and says when it cannot", () => {
  const captured = detail([submission("s1", 1, {
    context: snapshot({
      primaryGoal: { rawPrompt: "RAW GOAL", refined: "Refined goal", sourceNoteKey: "note", openingAsk: "Opening words" },
      humanDecisions: [
        { decision: "Answer: keep the guard", rationale: "It is the only check", source: { kind: "review", id: "d944b3b2" } },
        { decision: "Ship phase 3 first", rationale: null, source: { kind: "foreman_episode", id: "17" } },
      ],
      constraints: ["Cap frozen arrays at 8"],
      acceptanceCriteria: ["Evidence survives a repair round", "Digests deduplicate"],
    }),
  })], [], { contextState: "captured" });
  const intent = runRecordSummary(captured, captured.submissions[0]!).intent;
  assert.equal(intent.state, "captured");
  assert.equal(intent.refinedGoal, "Refined goal");
  assert.equal(intent.rawGoalCharacters, "RAW GOAL".length);
  assert.equal(intent.hasOpeningAsk, true);
  assert.equal(intent.openingAskCharacters, "Opening words".length);
  assert.equal(intent.decisionCount, 2);
  // Bodies AND rationales, because that is what opening the rows costs a reader.
  assert.equal(
    intent.decisionCharacters,
    "Answer: keep the guard".length + "It is the only check".length + "Ship phase 3 first".length,
  );
  assert.equal(intent.decisionsWithRationale, 1);
  assert.equal(intent.constraintCount, 1);
  assert.equal(intent.acceptanceCriterionCount, 2);
  assert.deepEqual(intent.compaction, {
    status: "model",
    runner: "claude",
    model: "claude-haiku-4-5",
  });
  assert.equal(intent.evidencePruned, false);
  // A captured snapshot is not blocking however truncated its evidence is: a warning is not a
  // stop, and the amber badge means "this pane holds something that stops the run".
  assert.equal(intent.blocking, false);
  assert.equal(humanDecisionsSummary(intent), "2 recorded, 60 characters in total");

  const notCaptured = detail([submission("s1", 1)], [], { contextState: "not_captured" });
  const missing = runRecordSummary(notCaptured, notCaptured.submissions[0]!).intent;
  assert.equal(missing.state, "not_captured");
  assert.equal(missing.decisionCount, 0);
  assert.equal(humanDecisionsSummary(missing), "None captured.");
  // A round that stopped before its snapshot was written is a FACT, and the pane states it.
  // Nothing is stopped by it, so nothing is badged.
  assert.equal(missing.blocking, false);

  const corrupt = detail([submission("s1", 1)], [], { contextState: "corrupt" });
  assert.equal(runRecordSummary(corrupt, corrupt.submissions[0]!).intent.blocking, true);

  // `contextState` is the RUN's verdict - the newest full submission's kind - so a scrubbed
  // round can be unreadable while the run still says "captured". That is a durable record this
  // build cannot audit, and it blocks.
  const unreadable = detail([
    submission("s1", 1, { context: { primaryGoal: {}, evidence: {}, compaction: {} } }),
    submission("s2", 2, { context: snapshot() }),
  ], [], { contextState: "captured" });
  const stale = runRecordSummary(unreadable, unreadable.submissions[0]!).intent;
  assert.equal(stale.state, "unreadable");
  assert.equal(stale.blocking, true);
  assert.equal(runRecordSummary(unreadable, unreadable.submissions[1]!).intent.state, "captured");

  // An Inspector-only round never captures one at all, and says so rather than reading the
  // run's newest snapshot as though it were this round's.
  const bypass = detail([submission("s1", 1, { mode: "inspector_only", context: snapshot() })], [], {
    contextState: "captured",
  });
  assert.equal(runRecordSummary(bypass, bypass.submissions[0]!).intent.state, "not_captured");
});

test("a decision row summarises its size and its first line without truncating the body", () => {
  assert.equal(
    humanDecisionSummary({ decision: "a".repeat(2600), rationale: "b".repeat(23) }),
    "2,623 characters · has rationale",
  );
  assert.equal(humanDecisionSummary({ decision: "short", rationale: null }), "5 characters");
  // The FIRST LINE, cut at the newline rather than at a character count: the opening line of a
  // recorded decision is a sentence somebody wrote and its first eighty characters are not.
  assert.equal(firstLineOf("  Keep the guard  \n\nBecause the check is the only one"), "Keep the guard");
  assert.equal(firstLineOf("no newline here"), "no newline here");
  assert.equal(firstLineOf("x".repeat(200)), `${"x".repeat(159)}…`);
  // Leading blank lines are skipped rather than yielding an empty row: a decision pasted in
  // with a blank first line is still a decision, and a row with nothing on it is unscannable.
  assert.equal(firstLineOf("   \n  body"), "body");
});

/**
 * The Evidence pane's numbers, its claim-to-criterion match, and its picture-to-claim relation.
 *
 * All three are cases the browser cannot check cheaply and a wrong answer in any of them is
 * invisible: a claim row that says "linked" over a criterion the reconciliation refused, a
 * thumbnail sitting beside a claim that never cited it, and a tab reading "Evidence 6" over a
 * pane holding seven are each the surface lying rather than the surface being long.
 */
const claim = (
  clientCriterionId: string,
  overrides: Partial<WorkflowEvidenceCoverageClaim> = {},
): WorkflowEvidenceCoverageClaim => ({
  clientCriterionId,
  criterion: `Criterion ${clientCriterionId}`,
  proofClass: "focused_execution",
  repositoryScope: "repo-01",
  links: [],
  ...overrides,
});

const criterion = (
  criterionId: string,
  overrides: Partial<WorkflowEvidenceReadinessCriterion> = {},
): WorkflowEvidenceReadinessCriterion => ({
  criterionId,
  criterion: `Canonical ${criterionId}`,
  material: true,
  matchedClientCriterionId: null,
  authorProofClass: null,
  suggestedProofClass: null,
  links: [],
  gaps: [],
  warnings: [],
  ...overrides,
});

const readinessOf = (
  criteria: WorkflowEvidenceReadinessCriterion[],
): WorkflowEvidenceReadinessResult => ({
  evaluatorVersion: "criterion_mapped_v1",
  status: criteria.some((entry) => entry.gaps.length > 0) ? "gaps" : "ready",
  criteria,
  gapCodes: [...new Set(criteria.flatMap((entry) => entry.gaps))],
  warningCodes: [...new Set(criteria.flatMap((entry) => entry.warnings))],
  unavailableReason: null,
});

/** The two run fields the readiness block is read from, and nothing else. */
const runOn = (status: string, currentPhase: string): WorkflowRunDetail["run"] =>
  ({ status, currentPhase }) as unknown as WorkflowRunDetail["run"];

const image = (
  id: string,
  overrides: Partial<WorkflowEvidenceImage> = {},
): WorkflowEvidenceImage => ({
  id,
  ordinal: 0,
  displayName: `${id}.png`,
  caption: `Caption for ${id}`,
  repositoryScope: "repo-01",
  mimeType: "image/png",
  bytes: 1024,
  sha256: "c".repeat(64),
  availability: "retained",
  prunedAt: null,
  createdAt: 1,
  ...overrides,
});

test("runRecordSummary counts the evidence record and blocks only on a parked run", () => {
  const gaps = readinessOf([
    criterion("canon-1", { matchedClientCriterionId: "c1", warnings: ["model_proof_class_disagreement"] }),
    criterion("canon-2", { gaps: ["missing_coverage"] }),
    // Two codes on ONE criterion is one thing a reader has to answer for, not two.
    criterion("canon-3", { gaps: ["ambiguous_mapping", "missing_rendered_output"] }),
  ]);
  const base = detail([submission("s1", 1, { readiness: gaps })], [], {
    evidenceCoverage: [{ submissionId: "s1", coverage: [claim("c1"), claim("c2")] }],
    evidenceImages: [{ submissionId: "s1", images: [image("i1"), image("i2")] }],
  });
  const evidence = runRecordSummary(base, base.submissions[0]!).evidence;
  assert.equal(evidence.status, "gaps");
  assert.equal(evidence.claimCount, 2);
  assert.equal(evidence.gapCount, 2);
  assert.equal(evidence.warningCount, 1);
  assert.equal(evidence.imageCount, 2);
  // GAPS ARE NOT A BLOCK. This run is still moving, so the count and the gap block report them
  // and the tab does not seize the initial selection over them.
  assert.equal(evidence.blocking, false);
  assert.equal(evidence.refinementsExhausted, false);

  // A submission that was never evaluated says so rather than reporting a verdict.
  const unevaluated = detail([submission("s1", 1)], []);
  const none = runRecordSummary(unevaluated, unevaluated.submissions[0]!).evidence;
  assert.equal(none.status, null);
  assert.equal(none.claimCount, 0);
  assert.equal(none.imageCount, 0);
  assert.equal(none.blocking, false);

  // Parked: the run is waiting on readiness, the newest submission is the one waiting, and the
  // reader is on it. All three have to hold.
  const parkedSubmission = submission("s2", 2, {
    status: "waiting_for_evidence_readiness",
    readiness: gaps,
  });
  const parked = detail([submission("s1", 1), parkedSubmission], [], {
    run: runOn("waiting_for_evidence_readiness", "evidence_readiness"),
  });
  assert.equal(runRecordSummary(parked, parkedSubmission).evidence.blocking, true);
  // Scrubbed back to round 1: the block belongs to round 2 and is not reported against a round
  // that is not the thing being decided.
  assert.equal(runRecordSummary(parked, parked.submissions[0]!).evidence.blocking, false);
  // The run has moved on: an old waiting submission is history, not a live decision.
  const moved = detail([submission("s1", 1), parkedSubmission], [], {
    run: runOn("running", "persona_review"),
  });
  assert.equal(runRecordSummary(moved, parkedSubmission).evidence.blocking, false);

  // The refinement cap is a narrower fact than the block, and it is what withdraws the retry.
  const exhausted = detail([parkedSubmission], [], {
    run: runOn("blocked", "preflight_refinement_exhausted"),
  });
  const spent = runRecordSummary(exhausted, parkedSubmission).evidence;
  assert.equal(spent.blocking, true);
  assert.equal(spent.refinementsExhausted, true);
});

/**
 * The Completion pane's facts, which are the numbers a reader trusts without opening the tab.
 *
 * The gate section used to print its findings as one card each and the Foreman claims as one
 * paragraph each, so no number in either was derived at all - a reader counted the cards. In a
 * stat strip over a table, a wrong count is the collapsed summary telling the one lie this
 * consolidation exists to prevent, so every one of these is pinned directly.
 */
const finding = (
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  prKey: "owner/repo#91",
  fingerprint: id,
  path: "src/gate.ts",
  line: 42,
  title: `Finding ${id}`,
  body: "The body the row opens.",
  severity: "major",
  round: 2,
  status: "open",
  replies: 0,
  answeredCommentId: null,
  createdAt: 5,
  updatedAt: 6,
  ...overrides,
});

const claimEvent = (
  id: number,
  state: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  kind: "workflow_completion_claimed",
  payload: {
    completionKind: "prompted",
    marker: `${id}`.repeat(24),
    summary: `Claim ${id} says the work is finished.`,
    state,
    ...overrides,
  },
});

const gatedDetail = (
  findings: Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): WorkflowRunDetail => detail([submission("s1", 1)], [], {
  summary: { gate: "findings", gatePrNumber: 91, round: 1 },
  run: { status: "waiting_for_new_head", currentPhase: "inspector_findings" },
  inspectorGate: {
    state: {
      prKey: "owner/repo#91",
      prUrl: "https://github.com/owner/repo/pull/91",
      targetHeadSha: "head-123456789",
      failedHeadSha: null,
      enteredAt: 1,
      lastObservedAt: 2,
      observedHeadSha: "head-123456789",
      reviewPosture: "live",
      waitReason: "findings",
      findingFingerprints: [],
    },
    inspector: { enabled: true, mode: "live", posture: "live" },
    inspection: {
      key: "owner/repo#91",
      number: 91,
      source: "hook",
      state: "open",
      observedState: "OPEN",
      observedHeadSha: "head-123456789",
      headSha: "head-123456789",
      reviewPosture: "live",
      round: 8,
      lastError: null,
      nextAttemptAt: null,
      openFindings: 1,
      resolvedFindings: 9,
    },
    findings,
  },
  ...overrides,
} as unknown as Partial<WorkflowRunDetail>);

test("runRecordSummary counts the completion record from the rows the table draws", () => {
  const gated = gatedDetail([
    finding("f1", { status: "resolved" }),
    finding("f2", { status: "resolved", severity: "minor" }),
    finding("f3", { status: "drafted", severity: "nit" }),
  ]);
  const completion = runRecordSummary(gated, gated.submissions[0]!).completion;
  assert.equal(completion.present, true);
  assert.equal(completion.hasGate, true);
  assert.equal(completion.findingCount, 3);
  assert.equal(completion.openFindings, 1);
  assert.equal(completion.resolvedFindings, 2);
  assert.deepEqual(completion.pullRequest, {
    number: 91,
    url: "https://github.com/owner/repo/pull/91",
    state: "OPEN",
  });
  assert.equal(completion.inspectorRound, 8);
  assert.equal(completion.gate?.label, "Findings");
  assert.equal(completion.blocking, true);
  // No claims on this run, so the sentence counting them says nothing rather than "0 claims".
  assert.equal(completion.claimCount, 0);
  assert.equal(completion.claimSentence, null);
});

test("runRecordSummary offers no Completion record for a run with neither gate nor claim", () => {
  const plain = detail([submission("s1", 1)], []);
  const completion = runRecordSummary(plain, plain.submissions[0]!).completion;
  assert.equal(completion.present, false);
  assert.equal(completion.hasGate, false);
  assert.equal(completion.gate, null);
  assert.equal(completion.pullRequest, null);
  assert.equal(completion.inspectorRound, null);
  assert.equal(completion.blocking, false);
});

test("a gate with no findings is still a Completion record, and a claim with no gate is too", () => {
  // A clean gate: present, countable, and not blocking. This is the case the phase document's
  // "blocking when the gate has not passed" would have got wrong - `gate: "none"` is most of a
  // gated run's life, and a badge there would drag every reader off the worklist.
  const clean = gatedDetail([], {
    summary: { gate: "none", gatePrNumber: 91, round: 1 },
    run: { status: "running", currentPhase: null },
  });
  const cleanCompletion = runRecordSummary(clean, clean.submissions[0]!).completion;
  assert.equal(cleanCompletion.present, true);
  assert.equal(cleanCompletion.findingCount, 0);
  assert.equal(cleanCompletion.openFindings, 0);
  assert.equal(cleanCompletion.resolvedFindings, 0);
  assert.equal(cleanCompletion.blocking, false);

  // Claims with no gate at all: the pane exists for them alone, and nothing about them blocks.
  const claimed = detail([submission("s1", 1)], [], {
    events: [claimEvent(1, "started"), claimEvent(2, "already_claimed")],
  } as unknown as Partial<WorkflowRunDetail>);
  const claimedCompletion = runRecordSummary(claimed, claimed.submissions[0]!).completion;
  assert.equal(claimedCompletion.present, true);
  assert.equal(claimedCompletion.hasGate, false);
  assert.equal(claimedCompletion.claimCount, 2);
  assert.equal(claimedCompletion.blocking, false);
});

test("five claims restating one completion are counted into one sentence", () => {
  const run = detail([submission("s1", 1)], [], {
    events: [
      claimEvent(1, "already_claimed"),
      claimEvent(2, "already_claimed"),
      claimEvent(3, "started"),
      claimEvent(4, "already_claimed"),
      claimEvent(5, "already_claimed"),
    ],
  } as unknown as Partial<WorkflowRunDetail>);
  const completion = runRecordSummary(run, run.submissions[0]!).completion;
  assert.equal(completion.claimCount, 5);
  // The dominant state leads, so the sentence answers "did anything actually start" first, and
  // it counts in `completionClaimOutcome`'s own words rather than in the raw persisted state -
  // the chip on each row says the same thing, and two vocabularies for one record is the drift
  // this consolidation is most able to introduce.
  assert.equal(
    completion.claimSentence,
    "5 claims on this run: 4 already counted, 1 started the run.",
  );

  /*
   * And each state's SENTENCE, once. `completionClaimOutcome` gives every claim a sentence and
   * the card printed it per claim, so four claims sharing a state printed one identical
   * sentence four times. Nothing is dropped: the sentence is a fact about the state.
   */
  assert.deepEqual(completionClaimOutcomeSentences(runCompletionClaims(run)), [
    `already counted: ${completionClaimOutcome("already_claimed").sentence}`,
    `started the run: ${completionClaimOutcome("started").sentence}`,
  ]);
  // A state with no sentence contributes none rather than an empty line.
  assert.deepEqual(
    completionClaimOutcomeSentences([
      { id: 1, completionKind: "prompted", marker: "m", summary: "s", state: "withdrawn" },
    ]),
    [],
  );

  const one = detail([submission("s1", 1)], [], {
    events: [claimEvent(1, "started")],
  } as unknown as Partial<WorkflowRunDetail>);
  assert.equal(
    runRecordSummary(one, one.submissions[0]!).completion.claimSentence,
    "1 claim on this run: 1 started the run.",
  );
});

test("a completion claim event with a payload this build cannot read is skipped", () => {
  const run = detail([submission("s1", 1)], [], {
    events: [
      claimEvent(1, "started"),
      { id: 2, kind: "workflow_completion_claimed", payload: null },
      { id: 3, kind: "workflow_completion_claimed", payload: ["not", "an", "object"] },
      { id: 4, kind: "workflow_completion_claimed", payload: { completionKind: "prompted" } },
      { id: 5, kind: "workflow_round_opened", payload: { state: "started" } },
    ],
  } as unknown as Partial<WorkflowRunDetail>);
  const claims = runCompletionClaims(run);
  assert.equal(claims.length, 1);
  assert.equal(claims[0]!.state, "started");
});

test("a spent gate is blocking because its reconciliation is the decision left to make", () => {
  const spent = spentGateDetail();
  const completion = runRecordSummary(spent, spent.submissions[0]!).completion;
  assert.equal(completion.blocking, true);
  // The spent-gate reconciliation supplies the chip, not the raw gate summary: "Blocked" is
  // what the workflow recorded when it stopped, and "Clean head ready" is what is true now.
  assert.equal(completion.gate?.label, "Clean head ready");
});

test("a completion claim state is never green by accident, and never invents its own words", () => {
  // The LABEL is `completionClaimOutcome`'s, always. This adds a tone and nothing else, so the
  // chip on a row and the sentence counting the rows cannot say two different things.
  for (const state of ["started", "resubmitted", "already_claimed", "blocked", "withdrawn"]) {
    assert.equal(completionClaimStatus(state).label, completionClaimOutcome(state).label);
  }
  assert.equal(completionClaimStatus("started").tone, "passed");
  assert.equal(completionClaimStatus("resubmitted").tone, "passed");
  // Amber, not red: a second claim of one completion is the ordinary, correct answer.
  assert.equal(completionClaimStatus("already_claimed").tone, "waiting");
  // Red: the run turned this claim away and the session was told it had completed anyway.
  assert.equal(completionClaimStatus("blocked").tone, "failed");
  // A state a later daemon writes reads NEUTRAL rather than falling through to the pass tone.
  assert.deepEqual(completionClaimStatus("withdrawn"), { tone: "stopped", label: "withdrawn" });
});

test("the criterion ledger is total over the canonical criteria and sorts the loud ones up", () => {
  const readiness = readinessOf([
    criterion("canon-ok", { matchedClientCriterionId: "c1" }),
    criterion("canon-warn", {
      matchedClientCriterionId: "c2",
      warnings: ["model_proof_class_disagreement"],
    }),
    criterion("canon-unclaimed", { gaps: [] }),
    criterion("canon-gap", { matchedClientCriterionId: "c3", gaps: ["missing_execution"] }),
  ]);
  const rows = runEvidenceCriterionRows({
    coverage: [claim("c1"), claim("c2"), claim("c3")],
    readiness,
  });

  /*
   * Worst first, and record order kept inside each rank - which is what makes this the list to
   * lead with. The claims list cannot be sorted this way at all: its rows are the author's
   * declarations, and three of the four criteria above are not one-to-one with one.
   */
  assert.deepEqual(rows.map((row) => [row.criterionId, row.label, row.tone]), [
    ["canon-gap", "gaps", "failed"],
    ["canon-warn", "warning", "waiting"],
    ["canon-unclaimed", "no author claim", "waiting"],
    ["canon-ok", "satisfied", "completed"],
  ]);
  assert.deepEqual(rows[0]!.gaps, ["missing execution"]);
  assert.deepEqual(rows[1]!.warnings, ["model proof class disagreement"]);
  // The claim is carried onto the criterion's row, so the author's proof class is readable
  // without opening the claims disclosure to hunt for the matching id.
  assert.deepEqual(rows[3]!.claims.map((entry) => entry.clientCriterionId), ["c1"]);
  assert.deepEqual(rows[2]!.claims, []);

  /*
   * CONTESTED, which `matchedClientCriterionId` alone reports as unclaimed.
   *
   * More than one claim answered this criterion, so the reconciliation accepted none of them
   * and recorded the ids instead. A row that read the matched id alone would print "no author
   * claim" over two claims that exist, which is the opposite of what happened.
   */
  const contested = runEvidenceCriterionRows({
    coverage: [claim("c1"), claim("c2")],
    readiness: readinessOf([criterion("canon-two", {
      matchedClientCriterionId: null,
      contestedClientCriterionIds: ["c1", "c2"],
    })]),
  });
  assert.equal(contested[0]!.label, "contested");
  assert.deepEqual(contested[0]!.claims.map((entry) => entry.clientCriterionId), ["c1", "c2"]);

  // A claim named by the contested list carries that word on its OWN row too, so the ledger row
  // and the claim row below cannot describe the same claim two different ways.
  const contestedReadiness = readinessOf([criterion("canon-two", {
    matchedClientCriterionId: null,
    contestedClientCriterionIds: ["c1", "c2"],
  })]);
  assert.equal(evidenceClaimStatus(claim("c1"), contestedReadiness).label, "contested");
  assert.equal(evidenceClaimStatus(claim("c2"), contestedReadiness).label, "contested");
  // A claim nothing named still reads `not reconciled` rather than borrowing the word.
  assert.equal(
    evidenceClaimStatus(claim("c9", { links: [{ clientItemId: "item-a", role: "execution" }] }), contestedReadiness).label,
    "not reconciled",
  );

  /*
   * A readiness row naming a claim this submission's coverage does not carry.
   *
   * The ids survive in the readiness record, so `contestedClientCriterionIds` is non-empty while
   * the claims it names resolve to nothing. Reading the verdict off the ids would label the row
   * `contested` above an empty claim list, naming claims it cannot show.
   */
  const unresolved = runEvidenceCriterionRows({
    coverage: [],
    readiness: readinessOf([criterion("canon-two", {
      matchedClientCriterionId: null,
      contestedClientCriterionIds: ["c1", "c2"],
    })]),
  });
  assert.deepEqual(unresolved[0]!.claims, []);
  assert.equal(unresolved[0]!.label, "no author claim");
  // The same rule for a MATCHED id the coverage does not carry.
  const orphanMatch = runEvidenceCriterionRows({
    coverage: [],
    readiness: readinessOf([criterion("canon-one", { matchedClientCriterionId: "c1" })]),
  });
  assert.equal(orphanMatch[0]!.label, "no author claim");

  // A gap outranks everything: the criterion is contested AND gapped, and the gap is the fact
  // that stops the packet.
  const gappedContest = runEvidenceCriterionRows({
    coverage: [claim("c1")],
    readiness: readinessOf([criterion("canon-two", {
      matchedClientCriterionId: null,
      contestedClientCriterionIds: ["c1"],
      gaps: ["missing_coverage"],
    })]),
  });
  assert.equal(gappedContest[0]!.label, "gaps");

  // No reconciliation, no rows - and the pane falls back to the claims, which is then the only
  // record of the packet there is.
  assert.deepEqual(runEvidenceCriterionRows({ coverage: [claim("c1")], readiness: null }), []);
});

test("a claim row matches its canonical criterion by id, never by the criterion text", () => {
  const linked = claim("c1", { links: [{ clientItemId: "item-a", role: "execution" }] });
  // The author's wording and the canonical wording differ, which is the ordinary case and
  // exactly what matching on text would get wrong.
  const matched = readinessOf([criterion("canon-1", {
    criterion: "The suite passes on a clean checkout",
    matchedClientCriterionId: "c1",
  })]);
  assert.deepEqual(evidenceClaimStatus(linked, matched), {
    label: "linked",
    tone: "completed",
    notes: [],
  });

  const withGaps = readinessOf([criterion("canon-1", {
    matchedClientCriterionId: "c1",
    gaps: ["missing_execution"],
  })]);
  assert.deepEqual(evidenceClaimStatus(linked, withGaps), {
    label: "gaps",
    tone: "failed",
    notes: ["missing execution"],
  });

  const withWarning = readinessOf([criterion("canon-1", {
    matchedClientCriterionId: "c1",
    warnings: ["model_proof_class_disagreement"],
  })]);
  assert.deepEqual(evidenceClaimStatus(linked, withWarning), {
    label: "warning",
    tone: "waiting",
    notes: ["model proof class disagreement"],
  });

  // No criterion accepted this claim, though a reconciliation ran and named the same words. The
  // row states that rather than dressing an unreconciled claim up as a pass.
  const unmatched = readinessOf([criterion("canon-1", {
    criterion: "Criterion c1",
    matchedClientCriterionId: null,
    gaps: ["missing_coverage"],
  })]);
  assert.equal(evidenceClaimStatus(linked, unmatched).label, "not reconciled");
  assert.equal(evidenceClaimStatus(linked, unmatched).tone, "waiting");

  // No reconciliation at all: there is nothing to be unmatched by, and the claim stands.
  assert.equal(evidenceClaimStatus(linked, null).label, "linked");
  // A claim that linked nothing says so whether or not anything reconciled it.
  assert.equal(evidenceClaimStatus(claim("c2"), null).label, "no evidence linked");
  assert.equal(evidenceClaimStatus(claim("c2"), matched).label, "no evidence linked");

  /*
   * MATCHED AND GAPPED, which the ledger must not lose.
   *
   * The reconciliation can accept a claim for a criterion and still record a gap against it -
   * a proof class that does not satisfy the requirement does exactly that. The old pane named
   * only the UNMATCHED gapped criteria in a block of their own and left this one to be found
   * on a claim row; the criterion ledger has a row for every canonical criterion, so both are
   * stated in the same place and the reader does not have to know which list to look in.
   */
  assert.deepEqual(evidenceClaimStatus(linked, withGaps), {
    label: "gaps",
    tone: "failed",
    notes: ["missing execution"],
  });
  const mixed = readinessOf([
    criterion("canon-1", { matchedClientCriterionId: "c1", gaps: ["missing_execution"] }),
    criterion("canon-2", { matchedClientCriterionId: null, gaps: ["missing_coverage"] }),
  ]);
  assert.deepEqual(
    runEvidenceCriterionRows({ coverage: [claim("c1")], readiness: mixed })
      .map((row) => [row.criterionId, row.label]),
    [["canon-1", "gaps"], ["canon-2", "gaps"]],
  );
  const mixedDetail = detail([submission("s1", 1, { readiness: mixed })], [], {
    evidenceCoverage: [{ submissionId: "s1", coverage: [claim("c1")] }],
  });
  assert.equal(
    runRecordSummary(mixedDetail, mixedDetail.submissions[0]!).evidence.gapCount,
    2,
    "both gapped criteria are counted, and both have a row of their own in the ledger",
  );
});

test("frozen images and the claims citing them are matched through the readiness links", () => {
  const images = [image("img-queue"), image("img-switch"), image("img-orphan")];
  const coverage = [
    claim("c1", { links: [{ clientItemId: "item-queue", role: "rendered_output" }] }),
    claim("c2", {
      links: [
        { clientItemId: "item-queue", role: "rendered_output" },
        { clientItemId: "item-switch", role: "state_snapshot" },
      ],
    }),
    // The same picture in two roles from ONE claim is one citation, not two.
    claim("c3", {
      links: [
        { clientItemId: "item-queue", role: "rendered_output" },
        { clientItemId: "item-queue", role: "deliverable" },
      ],
    }),
  ];
  const readiness = readinessOf([
    criterion("canon-1", {
      matchedClientCriterionId: "c1",
      links: [{ clientItemId: "item-queue", evidenceId: "img-queue", role: "rendered_output" }],
    }),
    criterion("canon-2", {
      matchedClientCriterionId: "c2",
      links: [{ clientItemId: "item-switch", evidenceId: "img-switch", role: "state_snapshot" }],
    }),
  ]);
  const citations = runEvidenceCitations({ images, coverage, readiness });

  const queue = citations.citationFor("img-queue");
  assert.equal(queue.clientItemId, "item-queue");
  assert.equal(queue.claims, 3);
  assert.deepEqual(queue.roles, ["rendered_output", "deliverable"]);
  assert.equal(evidenceCitationSentence(queue), "Cited by 3 claims as rendered output and deliverable");

  const switched = citations.citationFor("img-switch");
  assert.equal(switched.claims, 1);
  assert.equal(evidenceCitationSentence(switched), "Cited by 1 claim as state snapshot");

  // An image the readiness result never resolved cannot be tied to a claim by this build, and
  // saying "cited by 0 claims" would be a much stronger statement than "this cannot tell".
  const orphan = citations.citationFor("img-orphan");
  assert.equal(orphan.clientItemId, null);
  assert.equal(orphan.claims, 0);
  assert.equal(evidenceCitationSentence(orphan), null);

  // The other direction: which pictures a claim row carries a copy of.
  assert.deepEqual(citations.byClaim.get("c1")!.map((entry) => entry.id), ["img-queue"]);
  assert.deepEqual(
    citations.byClaim.get("c2")!.map((entry) => entry.id),
    ["img-queue", "img-switch"],
  );
  assert.deepEqual(citations.byClaim.get("c3")!.map((entry) => entry.id), ["img-queue"]);

  // A claim citing nothing this submission froze has no row of thumbnails at all.
  const bare = runEvidenceCitations({
    images,
    coverage: [claim("c4", { links: [{ clientItemId: "item-gone", role: "execution" }] })],
    readiness,
  });
  assert.equal(bare.byClaim.get("c4"), undefined);
  assert.equal(bare.citationFor("img-queue").claims, 0);
  assert.equal(
    evidenceCitationSentence(bare.citationFor("img-queue")),
    "Cited by no frozen claim",
  );

  // Without a reconciliation there is no bridge, and nothing is guessed at.
  const unbridged = runEvidenceCitations({ images, coverage, readiness: null });
  assert.equal(unbridged.byClaim.size, 0);
  assert.equal(unbridged.citationFor("img-queue").clientItemId, null);

  // Total, so a caller never has to decide what an absent entry would have meant: an id this
  // submission froze no image for answers with the uncited record rather than with nothing.
  assert.deepEqual(citations.citationFor("img-never-frozen"), {
    clientItemId: null,
    claims: 0,
    roles: [],
  });
  assert.equal(evidenceCitationSentence(citations.citationFor("img-never-frozen")), null);
});


/**
 * The Evidence pane's decisions, checked without rendering.
 *
 * These rules used to live in arrow functions inline in the pane's JSX, where a coverage report
 * calls them `anonymous_N` and nothing can say whether they were ever exercised. They are the
 * conditions behind four controls a person presses - re-stage, retry, continue despite gaps -
 * and one route a body is fetched from, so each one is a case here rather than a line somebody
 * hopes a browser walked.
 */
test("a re-stage is offered only on bytes this submission captured and still holds", () => {
  const retained = { availability: "retained" as const, inheritedFrom: null };
  assert.equal(restageOffered(retained, true, true), true);
  // No handler, or a binding that can no longer stage, withdraws it.
  assert.equal(restageOffered(retained, true, false), false);
  assert.equal(restageOffered(retained, false, true), false);
  // A pruned body has nothing to stage.
  assert.equal(
    restageOffered({ availability: "pruned", inheritedFrom: null }, true, true),
    false,
  );
  // A carried record is the same digest the capturing submission already offers, so a second
  // button would stage the same bytes twice over and imply this submission captured them.
  assert.equal(
    restageOffered(
      {
        availability: "retained",
        inheritedFrom: { submissionId: "s1", round: 1, repositoryFingerprint: null },
      },
      true,
      true,
    ),
    false,
  );
});

test("a re-stage mints one client item id per image and then reuses it", () => {
  const minted = new Map<string, string>();
  let n = 0;
  const first = restageClientItemId(minted, "image-a", () => `uuid-${++n}`);
  assert.equal(first, "history-uuid-1");
  // Pressed again: the same id, because a second id for the same bytes is a second staged row
  // pointing at one picture.
  assert.equal(restageClientItemId(minted, "image-a", () => `uuid-${++n}`), "history-uuid-1");
  assert.equal(n, 1);
  // A different image gets its own.
  assert.equal(restageClientItemId(minted, "image-b", () => `uuid-${++n}`), "history-uuid-2");
  assert.deepEqual([...minted.keys()], ["image-a", "image-b"]);
});

test("the re-stage control never reads as settled while it is in flight or idle", () => {
  assert.equal(restageLabel(false), "Use in next review");
  assert.equal(restageLabel(true), "Ready for next review");
  // In flight, so not pressable again. Which image is in flight is decided by the caller, which
  // holds a set of them: two staging requests can overlap and neither disables the other.
  assert.equal(restageDisabled(true, false), true);
  // Settled: the daemon accepted it, so there is nothing left to ask for.
  assert.equal(restageDisabled(false, true), true);
  assert.equal(restageDisabled(false, false), false);
});

test("each readiness control says which of the two is in flight, not merely that one is", () => {
  assert.equal(readinessActionLabel("retry", null), "Retry evidence preflight");
  assert.equal(readinessActionLabel("retry", "retry"), "Retrying…");
  // The other action being in flight must not relabel this one.
  assert.equal(readinessActionLabel("retry", "override"), "Retry evidence preflight");
  assert.equal(readinessActionLabel("override", null), "Continue to review");
  assert.equal(readinessActionLabel("override", "override"), "Continuing…");
  assert.equal(readinessActionLabel("override", "retry"), "Continue to review");
});

test("a failed action reports the daemon's own reason, or one that is still true", () => {
  assert.equal(
    evidenceActionError(new Error("Retained bytes could not be staged"), "fallback"),
    "Retained bytes could not be staged",
  );
  // A rejection with nothing readable in it gets the sentence that still holds.
  assert.equal(evidenceActionError("boom", "Could not stage retained image"), "Could not stage retained image");
  assert.equal(evidenceActionError(undefined, "Image body could not be loaded"), "Image body could not be loaded");
});


/**
 * Which pane opens, and what may never move a reader off the one they are on.
 *
 * The amber badge alone does not satisfy "a blocking state cannot hide": a badge on a tab
 * nobody clicks is still one click away from the thing that stopped the run. So the container
 * opens itself on a blocking pane - and an EXPLICIT pane in the address bar overrules that,
 * because a link and the back button have to stay honest.
 */
test("the run record opens on the route's pane, then on a blocking one, then on the worklist", () => {
  const bar = (blocking: string[]) =>
    ["worklist", "deliveries", "intent"].map((id) => ({ id, blocking: blocking.includes(id) }));

  // Nothing blocking: the worklist, which is the primary object and the final fallback.
  assert.equal(initialRunRecordPane(bar([]), null, "worklist"), "worklist");
  // A blocking worklist beats a blocking Deliveries. A run with both an open change and a
  // refused packet must not bury the change.
  assert.equal(initialRunRecordPane(bar(["worklist", "deliveries"]), null, "worklist"), "worklist");
  // With the worklist clean, the first blocking pane in TAB ORDER.
  assert.equal(initialRunRecordPane(bar(["deliveries", "intent"]), null, "worklist"), "deliveries");
  assert.equal(initialRunRecordPane(bar(["intent"]), null, "worklist"), "intent");
  // An explicit pane wins over a blocking one, in both directions.
  assert.equal(initialRunRecordPane(bar(["deliveries"]), "worklist", "worklist"), "worklist");
  assert.equal(initialRunRecordPane(bar(["worklist"]), "intent", "worklist"), "intent");
  // A name this run does not OFFER is ignored for selection and the fallback applies - it is
  // not rewritten out of the address bar, and it does not leave the container drawing nothing.
  const withoutIntent = [
    { id: "worklist", blocking: false },
    { id: "deliveries", blocking: true },
  ];
  assert.equal(initialRunRecordPane(withoutIntent, "intent", "worklist"), "deliveries");
  assert.equal(initialRunRecordPane(
    [{ id: "worklist", blocking: false }],
    "deliveries",
    "worklist",
  ), "worklist");
});

const captureBlockedDetail = (
  gateState: unknown,
  overrides: Partial<WorkflowRunDetail> = {},
): WorkflowRunDetail => detail([submission("s1", 1)], [], {
  summary: { round: 1, maxRepairRounds: 3, gate: "none" },
  run: {
    id: "run",
    status: "blocked",
    currentPhase: "image_evidence_capture",
    gateState,
  },
  ...overrides,
} as unknown as Partial<WorkflowRunDetail>);

test("a capture-blocked run names the item, the cost, and the recovery that works", () => {
  const sentence = runRefusedSentence(captureBlockedDetail({
    error: "Evidence image changed after it was staged; register it again",
    code: "image_changed",
    itemName: "steering-context.png",
    itemClientId: "phase2-steering-disclosure",
  }));
  assert.ok(sentence);
  assert.match(sentence, /steering-context\.png \(registered as phase2-steering-disclosure\)/);
  assert.match(sentence, /Evidence image changed after it was staged; register it again\./);
  assert.match(sentence, /nothing was reviewed and no repair round was spent/);
  assert.match(sentence, /picked up by the next round and not by a resume/);
  assert.match(sentence, /resuming replays the same frozen reservation/);
});

test("a capture phase whose reservation did not fail does not claim resume is futile", () => {
  // `resumeCapture` revives the same submission for all four capture phases; only
  // `image_evidence_capture` refused because of the frozen bytes.
  const sentence = runRefusedSentence(detail([submission("s1", 1)], [], {
    summary: { round: 1, maxRepairRounds: 3 },
    run: {
      status: "blocked",
      currentPhase: "capture_interrupted",
      gateState: { error: "The conversation changed while evidence was being captured" },
    },
  } as unknown as Partial<WorkflowRunDetail>));
  assert.ok(sentence);
  assert.match(sentence, /The conversation changed while evidence was being captured\./);
  assert.match(sentence, /no repair round was spent/);
  assert.match(sentence, /Starting the next round re-reads the session/);
  assert.doesNotMatch(sentence, /frozen reservation/);
});

test("a capture failure with no recorded item degrades to the general sentence", () => {
  // The row a build predating the identity wrote.
  const sentence = runRefusedSentence(captureBlockedDetail({
    error: "Evidence image changed after it was staged; register it again",
    code: "image_changed",
  }));
  assert.ok(sentence);
  assert.doesNotMatch(sentence, /registered as/);
  assert.doesNotMatch(sentence, /It stopped on/);
  assert.match(sentence, /Evidence image changed after it was staged; register it again\./);
  assert.match(sentence, /no repair round was spent/);
  assert.match(sentence, /picked up by the next round and not by a resume/);

  const idOnly = runRefusedSentence(captureBlockedDetail({
    error: "Reserved workflow upload is missing or expired",
    code: "upload_unavailable",
    itemClientId: "att-1",
  }));
  assert.ok(idOnly);
  assert.match(idOnly, /It stopped on att-1: Reserved workflow upload is missing or expired\./);
  assert.match(idOnly, /picked up by the next round and not by a resume/);
});

test("a capture phase with nothing to say stays silent rather than claiming a reason", () => {
  assert.equal(runRefusedSentence(captureBlockedDetail(null)), null);
  assert.equal(runRefusedSentence(captureBlockedDetail({ code: "image_changed" })), null);
  assert.equal(
    runRefusedSentence(detail([submission("s1", 1)], [], {
      summary: { round: 1, maxRepairRounds: 3 },
      run: { status: "blocked", currentPhase: "session_disappeared", gateState: null },
    } as unknown as Partial<WorkflowRunDetail>)),
    null,
  );
});

test("a refused completion claim is promoted only while the run is still blocked", () => {
  const refused = { at: 1_000_000, completionKind: "prompted", summary: "Fixed the diff link" };
  const blocked = captureBlockedDetail(
    { error: "Evidence image changed after it was staged", code: "image_changed" },
    { refusedCompletion: refused },
  );
  const sentence = runRefusedCompletionSentence(blocked, 1_000_000 + 3_600_000);
  assert.ok(sentence);
  assert.match(sentence, /This session finished again 1h ago/);
  assert.match(sentence, /the run was already blocked, so it opened no round/);
  assert.match(sentence, /starting the next round is what picks it up/);

  assert.equal(runRefusedCompletionSentence(captureBlockedDetail({ error: "e" })), null);
  assert.equal(
    runRefusedCompletionSentence(detail([submission("s1", 1)], [], {
      summary: { round: 1, maxRepairRounds: 3 },
      run: { status: "running", currentPhase: "persona_review", gateState: null },
      refusedCompletion: refused,
    } as unknown as Partial<WorkflowRunDetail>)),
    null,
  );
});

test("the header and the claim card cannot disagree about a refused claim", () => {
  // Two surfaces, one daemon behaviour. They frame it differently and only the header carries
  // an age, but what the refusal cost and what clears it belong to `claimForemanCompletion`,
  // so a change there must not be able to reach one surface and miss the other.
  const card = completionClaimOutcome("blocked").sentence ?? "";
  const header = runRefusedCompletionSentence(captureBlockedDetail(
    { error: "Evidence image changed after it was staged", code: "image_changed" },
    { refusedCompletion: { at: 1_000, completionKind: "prompted", summary: "done" } },
  ), 1_000) ?? "";
  for (const shared of [
    "it opened no round and produced no submission",
    "Whatever evidence that turn registered is staged and waiting,"
      + " and starting the next round is what picks it up.",
  ]) {
    assert.ok(card.includes(shared), `the claim card dropped: ${shared}`);
    assert.ok(header.includes(shared), `the header dropped: ${shared}`);
  }
});

test("a completion claim card says what the claim did, not which enum it was stored as", () => {
  const refused = completionClaimOutcome("blocked");
  assert.equal(refused.label, "refused");
  assert.match(refused.sentence ?? "", /opened no round and produced no submission/);
  assert.match(refused.sentence ?? "", /the session was told it had completed anyway/);

  assert.equal(completionClaimOutcome("started").label, "started the run");
  assert.equal(completionClaimOutcome("resubmitted").label, "opened the next round");
  assert.equal(completionClaimOutcome("already_claimed").label, "already counted");

  const unknown = completionClaimOutcome("some_newer_state");
  assert.equal(unknown.label, "some newer state");
  assert.equal(unknown.sentence, null);
});

test("a repair's reused judge pass links to the original round, including through continuation", () => {
  const first = submission("earned-round", 1);
  const repair = submission("reused-round", 2);
  const child = submission("reused-child", 2, { segment: 1, parentSubmissionId: repair.id });
  const earned = passed("earned-attempt", first.id, "persona-node");
  const reused = passed("reused-attempt", repair.id, "persona-node");
  reused.output = { outcome: "pass", reusedPassAttemptId: earned.id };
  const run = detail([first, repair, child], [earned, reused], PIPELINE);
  for (const current of [repair, child]) {
    const pass = inheritedPasses(run, current).get("persona-node")!;
    assert.equal(pass.attempt.id, earned.id);
    assert.equal(pass.submission.id, first.id);
    assert.match(pass.roundLabel, /Round 1/);
  }
  reused.output = { reusedPassAttemptId: "missing" };
  assert.equal(inheritedPasses(run, repair).size, 0);
});

test("a gate completed on a local review says so and points at the Local Inspector attempt", () => {
  const head = "c".repeat(40);
  const tree = "d".repeat(40);
  const base = gatedDetail([]);
  const local = {
    ...base,
    run: { ...base.run, status: "completed", currentPhase: "complete" },
    attempts: [attempt("local-attempt", "s1", "inspect", { output: {
      slot: "inspector", status: "passed", command: null, exitCode: null, output: "", truncatedBytes: 0, artifacts: [],
      timeoutMs: null, note: "Local Inspector found no unresolved issues.",
      localInspector: { status: "passed", publicationTree: tree, baseRef: "refs/remotes/origin/main", mergeBase: null,
        blockingSeverity: "major", findingCount: 0 },
    } as never })],
    inspectorGate: { ...base.inspectorGate!, state: { ...base.inspectorGate!.state, waitReason: null, targetHeadSha: head,
      localReview: { submissionId: "s1", attemptId: "local-attempt", headSha: head, treeOid: tree, baseRef: "refs/remotes/origin/main" } } },
  } as WorkflowRunDetail;
  const view = localReviewGate(local);
  assert.equal(view?.headSha, head);
  assert.equal(view?.outcome?.note, "Local Inspector found no unresolved issues.");
  assert.match(inspectorGateSentence(local), /^Reviewed locally: pull request head cccccccccccc has the tree dddddddddddd/);
  assert.match(inspectorGateSentence(local), /no GitHub review ran and nothing was posted/);
  // The GitHub path carries no local record, and its sentence is unchanged.
  assert.equal(localReviewGate(base), null);
  assert.doesNotMatch(inspectorGateSentence(base), /Reviewed locally/);
});

test("Local Inspector distinguishes unavailable cost from free calls and shows the next wake", () => {
  const progress = { total: 3, reviewed: 2, calls: 5, retries: 1, synthesis: 1, gaps: 1,
    bytes: 3200, tokenBound: 4500, costUsd: null, retryAt: 30000, elapsedMs: 7500,
    deadline: 99999, stop: null, complete: false };
  assert.match(inspectorProgressText(progress), /2 of 3 units reviewed.*Cost unknown.*Next attempt/);
  assert.match(inspectorProgressText({ ...progress, costUsd: 0 }), /\$0\.00 spent/);
});
