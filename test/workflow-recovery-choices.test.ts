/**
 * The session and dashboard derive stopped-run recovery moves from `runNextMove` and
 * `captureAlternativeMove`. The session wording for fresh resubmit describes starting a
 * repair round with no image uploads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkflowNodeAttempt, WorkflowRunDetail, WorkflowVersion } from "../src/shared/workflow.ts";
import { WorkflowActionRequestSchema, workflowActionPath, workflowRunTooLargeResult } from "../src/shared/workflow-mcp.ts";
import {
  captureAlternativeMove,
  recoveryChoicesFor,
  recoveryMarkerIsCurrent,
  recoveryOfferIsStale,
  recoveryKeysIn,
  recoveryNoteText,
  isRecoveryNoteText,
  recoveryQuestionMarker,
  runNextMove,
  spentInspectorGateCondition,
} from "../src/shared/workflow-recovery-moves.ts";
import { captureAlternativeMove as webAlternative, runNextMove as webNext } from "../src/web/workflows/run-actions.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";

function blockedDetail(patch: {
  phase: string;
  round?: number;
  maxRepairRounds?: number;
  live?: boolean;
  inspectorOnly?: boolean;
  gate?: boolean;
  gateState?: unknown;
}): WorkflowRunDetail {
  const round = patch.round ?? 2;
  const maxRepairRounds = patch.maxRepairRounds ?? 5;
  return withWorkflowRecovery({
    summary: {
      id: "run-1", status: "blocked", phase: patch.phase, round, maxRepairRounds,
      workflowName: "Release review", workflowVersion: 2, gatePrNumber: patch.gate ? 91 : null,
    },
    binding: {
      id: "binding-1", workflowVersionId: "version", deliveryMode: patch.live === false ? "preview" : "live",
      state: "active", sessionId: "session-1", sessionName: "Fix the diff link",
    },
    version: {
      completionPolicy: patch.gate
        ? { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "offer_prepare_pr" }
        : { kind: "none" },
    } as WorkflowVersion,
    run: { id: "run-1", status: "blocked", currentPhase: patch.phase, workflowVersionId: "version", gateState: patch.gateState ?? null },
    submissions: [{
      id: "submission-1", round, segment: 0, mode: patch.inspectorOnly ? "inspector_only" : "full_workflow",
      status: "running", triggerSource: "manual", triggerKey: "manual:binding-1:request-1", createdAt: 1,
    }],
    attempts: [], deliveries: [], events: [], externalSource: null,
    inspectorGate: patch.gate
      ? {
        state: {
          prKey: "owner/repo#7", prUrl: "https://github.com/owner/repo/pull/91", targetHeadSha: "failed-head",
          failedHeadSha: "failed-head", enteredAt: 8, lastObservedAt: null, observedHeadSha: "failed-head",
          reviewPosture: null, waitReason: "findings", findingFingerprints: ["historical-finding"],
        },
        inspector: { enabled: true, mode: "live", posture: "live" },
        inspection: {
          key: "owner/repo#7", state: "open", observedState: "OPEN", observedHeadSha: "clean-head-123456789",
          headSha: "clean-head-123456789", reviewPosture: "live", lastError: null, openFindings: 0, resolvedFindings: 1,
        } as never,
        findings: [{ id: "h", prKey: "owner/repo#7", fingerprint: "historical-finding", status: "resolved" }] as never,
      }
      : null,
    resumption: null,
  } as unknown as WorkflowRunDetail);
}

/** A spent, Inspector-only gate whose current Inspector evidence the caller can spoil. */
function spentGate(spoil: (detail: WorkflowRunDetail) => void = () => {}): WorkflowRunDetail {
  const detail = blockedDetail({ phase: "round_limit", round: 6, inspectorOnly: true, gate: true });
  spoil(detail);
  return withWorkflowRecovery(detail);
}

test("the session's choices carry the dashboard's own labels, explanations and confirmations", () => {
  const detail = spentGate();
  const choices = recoveryChoicesFor(detail)!;
  const primary = runNextMove(detail)!;
  assert.equal(choices.choices[0]!.label, primary.label);
  assert.equal(choices.choices[0]!.explanation, primary.tooltip);
  assert.deepEqual(choices.choices[0]!.confirmation, primary.confirm);
  // The dashboard's re-exports are the same functions, not a copy that could drift.
  assert.deepEqual(webNext(detail), primary);
  assert.deepEqual(webAlternative(detail), captureAlternativeMove(detail));
});

test("the dashboard and session offer the same recovery moves and explain their effects", () => {
  const details = [
    spentGate(),
    blockedDetail({ phase: "round_limit", round: 6 }),
    blockedDetail({ phase: "image_evidence_capture", round: 1, gateState: { error: "x", code: "image_changed" } }),
    blockedDetail({ phase: "unchanged_evidence_exhausted" }),
  ];
  for (const detail of details) {
    const choices = recoveryChoicesFor(detail);
    const dashboard = [webNext(detail), webAlternative(detail)].filter((move) => move !== null);
    assert.deepEqual(
      choices?.choices.map((choice) => [choice.id, choice.explanation, choice.confirmation?.body]) ?? [],
      dashboard.map((move) => [move.id, move.tooltip, move.confirm?.body]),
      detail.run.currentPhase,
    );
  }
});

test("a clean exact Inspector head is offered as adoption; any doubt keeps the ordinary grant", () => {
  assert.equal(recoveryChoicesFor(spentGate())!.choices[0]!.label, "Adopt clean Inspector head");
  const cases: Array<[string, (detail: WorkflowRunDetail) => void]> = [
    ["dirty", (d) => {
      d.inspectorGate!.inspection!.openFindings = 1;
      d.inspectorGate!.findings = [...d.inspectorGate!.findings, { id: "o", prKey: "owner/repo#7", fingerprint: "o", status: "open" } as never];
    }],
    ["stale", (d) => { d.inspectorGate!.inspection!.headSha = "older-head"; }],
    ["unreviewed", (d) => { d.inspectorGate!.inspection!.headSha = null; }],
    ["closed", (d) => { d.inspectorGate!.inspection!.observedState = "CLOSED" as never; }],
    ["mismatched", (d) => { d.inspectorGate!.inspection!.key = "owner/repo#9"; }],
    ["non-live", (d) => { d.inspectorGate!.inspection!.reviewPosture = "dry-run" as never; }],
    ["unavailable", (d) => { d.inspectorGate!.inspection = null; }],
  ];
  for (const [name, spoil] of cases) {
    const detail = spentGate(spoil);
    assert.notEqual(spentInspectorGateCondition(detail)?.kind, "clean_exact_head", name);
    const choice = recoveryChoicesFor(detail)!.choices[0]!;
    assert.match(choice.label, /^Grant \d+ more rounds$/, name);
  }
});

test("fresh resubmit offers an MCP request even when the dashboard opens its evidence composer", () => {
  const stops = [
    { phase: "command_action_required", round: 6, maxRepairRounds: 6 },
    { phase: "image_evidence_capture", round: 1,
      gateState: { error: "Evidence image changed after it was staged", code: "image_changed" } },
    { phase: "capture_error", round: 2, live: false,
      gateState: { code: "repository_capture_unavailable", error: "repository inputs during sealing" } },
  ];
  for (const stop of stops) {
    const detail = blockedDetail(stop);
    const choices = recoveryChoicesFor(detail)!;
    const resubmit = choices.choices[0]!;
    assert.equal(resubmit.kind, "resubmit", stop.phase);
    assert.equal(resubmit.label, `Start repair round ${stop.round + 1} without image uploads`);
    assert.equal(resubmit.confirmation?.captureEvidence, true, stop.phase);
    assert.equal(resubmit.confirmation?.title, resubmit.label);
    assert.equal(resubmit.confirmation?.confirmLabel, `Start round ${stop.round + 1}`);
    if (stop.live === false) assert.equal(webNext(detail)?.label, "Preview fresh evidence");
    assert.equal(resubmit.mode, "session", stop.phase);
    assert.deepEqual(resubmit.request, {
      action: "resubmit", runId: detail.run.id,
      parameters: {
        requestId: resubmit.request.parameters.requestId,
        resubmitUnchanged: true,
        expectedSubmissionId: "submission-1",
      },
    });
    const parsed = WorkflowActionRequestSchema.parse(resubmit.request);
    assert.equal(parsed.action, "resubmit");
    assert.deepEqual(parsed.parameters.evidence, []);
    assert.deepEqual(choices.ask?.options.map(option => option.label), [resubmit.label, "Leave blocked"]);
    assert.equal(recoveryMarkerIsCurrent(detail, choices.key), true);
  }
});

test("a runnable choice carries a request the action route accepts, with a stable idempotency key", () => {
  const detail = blockedDetail({ phase: "round_limit", round: 6 });
  const first = recoveryChoicesFor(detail)!.choices[0]!;
  assert.equal(first.mode, "session");
  const request = (first as { request: unknown }).request;
  const parsed = WorkflowActionRequestSchema.safeParse(request);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  assert.deepEqual(request, (recoveryChoicesFor(detail)!.choices[0] as { request: unknown }).request);
  const next = recoveryChoicesFor(blockedDetail({ phase: "round_limit", round: 7 }));
  const nextId = (next?.choices[0] as unknown as { request?: { parameters: { requestId: string } } } | undefined)
    ?.request?.parameters.requestId;
  assert.notEqual((request as { parameters: { requestId: string } }).parameters.requestId, nextId, "a new stop is a new intent");
});

test("a run that is not stopped, or offers no move, has no choices", () => {
  assert.equal(recoveryChoicesFor(blockedDetail({ phase: "inspector_findings" })), null);
  const running = blockedDetail({ phase: "round_limit", round: 6 });
  running.run.status = "running";
  assert.equal(recoveryChoicesFor(running), null);
});

test("a Persona cool-off suppresses session choices until Retry can target the current failure", () => {
  const previous = { nodeId: "review", failedAttemptId: "timed-out-attempt", error: "Timed out", transport: "timeout" };
  const detail = blockedDetail({ phase: "infrastructure_error", gateState: { ...previous, retryAt: 300_000 } });
  detail.submissions[0]!.status = "failed";
  const attempt = { id: previous.failedAttemptId, nodeId: previous.nodeId, submissionId: "submission-1", attempt: 1, state: "error" } as WorkflowNodeAttempt;
  detail.attempts.push(attempt);
  detail.summary.infrastructureFailure = { cause: "Reviewer timed out", retryAt: 300_000 };
  const cooling = withWorkflowRecovery(detail);
  assert.equal(cooling.summary.recovery?.primary, "retry");
  assert.equal(recoveryChoicesFor(cooling), null);
  assert.equal(recoveryChoicesFor(cooling, true), null);

  const current = { ...attempt, id: "current-failure", attempt: 2 };
  cooling.attempts.push(current);
  cooling.run.gateState = { nodeId: current.nodeId, failedAttemptId: current.id, error: "Provider refused the call" };
  cooling.summary.infrastructureFailure = { cause: "Reviewer could not finish. Provider refused the call", retryAt: null };
  const manual = withWorkflowRecovery(cooling);
  for (const inboxCards of [false, true]) {
    const choices = recoveryChoicesFor(manual, inboxCards);
    const choice = choices?.choices.find(option => option.kind === "retry");
    assert.equal(choice?.mode, "session");
    assert.equal(choice.label, "Retry the failed call");
    const request = WorkflowActionRequestSchema.parse(choice.request);
    assert.equal(request.action, "retry");
    assert.equal(request.runId, detail.run.id);
    assert.equal(request.parameters.nodeAttemptId, current.id);
    assert.equal(choices?.ask === null, inboxCards);
  }
});

test("choices stay small enough for the MCP result ceiling", () => {
  const size = JSON.stringify(recoveryChoicesFor(spentGate())).length;
  assert.ok(size < 16_000, `recoveryChoices serialized to ${size} bytes`);
});

test("the question marker round-trips so a stale question can be found", () => {
  const choices = recoveryChoicesFor(spentGate())!;
  assert.deepEqual(recoveryKeysIn(choices.ask!.context), [choices.key]);
  assert.equal(recoveryKeysIn(`Pick one.\n\n${recoveryQuestionMarker("run-1:round_limit:6")}`)[0], "run-1:round_limit:6");
  assert.deepEqual(recoveryKeysIn(`about ${recoveryQuestionMarker("run-1:round_limit:6")} here`), [], "quoted inline, it is not a marker");
});

test("the too-large fallback keeps choices when present and never throws on a body that is not JSON", () => {
  const kept = JSON.parse(workflowRunTooLargeResult(JSON.stringify({ recoveryChoices: { key: "k" }, big: "x" })));
  assert.equal(kept.code, "workflow_run_detail_too_large");
  assert.deepEqual(kept.recoveryChoices, { key: "k" });
  for (const body of ["not json {", "", "null", JSON.stringify({ big: "x" })]) {
    const plain = JSON.parse(workflowRunTooLargeResult(body));
    assert.equal(plain.code, "workflow_run_detail_too_large");
    assert.equal("recoveryChoices" in plain, false, body);
  }
});

test("an offer made while the head read clean is stale once the verdict changes, and its marker no longer matches", () => {
  const clean = spentGate();
  const offered = recoveryChoicesFor(clean)!;
  const cleanRequest = (offered.choices[0] as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  assert.equal(recoveryOfferIsStale(clean, cleanRequest), false, "current while the verdict holds");
  assert.ok(recoveryMarkerIsCurrent(clean, offered.key));

  // A push: the dashboard now offers the ordinary grant for the same run, phase, round and move.
  const pushed = spentGate((d) => { d.inspectorGate!.inspection!.headSha = "older-head"; });
  assert.match(recoveryChoicesFor(pushed)!.choices[0]!.label, /^Grant \d+ more rounds$/);
  assert.equal(recoveryOfferIsStale(pushed, cleanRequest), true, "the clean-head request cannot raise the budget now");
  assert.equal(recoveryMarkerIsCurrent(pushed, offered.key), false, "its question is obsolete");
  assert.notEqual(recoveryChoicesFor(pushed)!.key, offered.key);

  // Once the run is no longer stopped it offers nothing, so an unaccepted request is refused: a
  // grant made under the old stop must not reach a budget write on a run that has moved on.
  const moved = spentGate();
  moved.run.status = "waiting_for_new_head";
  assert.equal(recoveryOfferIsStale(moved, cleanRequest), true);
  // Replay of a request the run did accept still reaches its recorded result.
  moved.events = [...moved.events, { id: "e2", kind: "repair_rounds_granted", payload: { requestId: cleanRequest, rounds: 2 } } as never];
  assert.equal(recoveryOfferIsStale(moved, cleanRequest), false);
});

test("every runnable choice reaches the route its dashboard move names", () => {
  for (const detail of [spentGate(), blockedDetail({ phase: "round_limit", round: 6 }), blockedDetail({ phase: "unchanged_evidence_exhausted" })]) {
    for (const move of [runNextMove(detail), captureAlternativeMove(detail)]) {
      if (!move) continue;
      const choice = recoveryChoicesFor(detail)!.choices.find((c) => c.id === move.id)!;
      if (choice.mode !== "session") continue;
      assert.equal(workflowActionPath(choice.request as never), move.path, move.id);
    }
  }
});

test("a request the run already accepted is a retry, not a stale offer, even though the grant changed the offer", () => {
  const clean = spentGate();
  const requestId = (recoveryChoicesFor(clean)!.choices[0] as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  // The grant landed: its event carries the id, and the verdict no longer reads clean.
  const granted = spentGate((d) => {
    d.inspectorGate!.inspection!.headSha = "older-head";
    d.events = [...d.events, { id: "e1", kind: "repair_rounds_granted", payload: { requestId, rounds: 2 } } as never];
  });
  assert.equal(recoveryOfferIsStale(granted, requestId), false, "the retry reaches the recorded result");
  const never = spentGate((d) => { d.inspectorGate!.inspection!.headSha = "older-head"; });
  assert.equal(recoveryOfferIsStale(never, requestId), true, "an unaccepted request under an old verdict is still refused");
});

test("a request left over from an earlier stop cannot act on a later stop with the same verdict tag", () => {
  const first = spentGate();
  const choice = recoveryChoicesFor(first)!.choices.find((c) => c.mode === "session")!;
  assert.equal(choice.mode, "session");
  const requestId = (choice as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  assert.equal(recoveryOfferIsStale(first, requestId), false, "current for the stop it was made under");

  // The operator retried from Runs, and the run blocked again in a later round. Both offers carry
  // an empty verdict tag, so only the run, phase and round in the id tell them apart.
  const later = spentGate((d) => { d.summary.round += 1; });
  assert.ok(recoveryChoicesFor(later) !== null);
  assert.equal(recoveryOfferIsStale(later, requestId), true);
});

test("a request id that only contains an accepted id does not count as accepted", () => {
  const clean = spentGate();
  const requestId = (recoveryChoicesFor(clean)!.choices[0] as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  const longer = spentGate((d) => {
    d.inspectorGate!.inspection!.headSha = "older-head";
    d.events = [...d.events, { id: "e3", kind: "repair_rounds_granted", payload: { requestId: `${requestId}-and-more` } } as never];
  });
  assert.equal(recoveryOfferIsStale(longer, requestId), true, "a longer recorded id is not this request");
});

test("a second failure in the same phase and round gets a new retry id, and a lost response keeps the same one", () => {
  const retryId = (detail: WorkflowRunDetail) => {
    const choice = recoveryChoicesFor(detail)!.choices.find((c) => c.id === "retry")!;
    assert.equal(choice.mode, "session");
    return (choice as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  };
  const failed = (attempts: number) => {
    const d = blockedDetail({ phase: "infrastructure_error", round: 2 });
    d.submissions[0]!.status = "failed" as never;
    d.attempts = Array.from({ length: attempts }, (_, i) =>
      ({ id: `a${i}`, nodeId: `n${i}`, state: "error", submissionId: "submission-1" })) as never;
    return withWorkflowRecovery(d);
  };
  assert.equal(retryId(failed(1)), retryId(failed(1)), "the same stop resends the same id");
  assert.notEqual(retryId(failed(1)), retryId(failed(2)), "a new failure is a new intent");
});

test("a judge's repair-limit pause lists the dashboard's Skip judge move as dashboard only", () => {
  const paused = blockedDetail({ phase: "judge_repair_limit", gateState: { nodeId: "review", persona: "Review judge", maxRounds: 7 } });
  const choices = recoveryChoicesFor(paused);
  assert.ok(choices, "the pause offers the session something to say");
  const skip = choices.choices.find((c) => c.id === "skip-judge")!;
  assert.equal(skip.label, "Skip judge and continue");
  assert.equal(skip.mode, "dashboard-only");
  assert.equal("request" in skip, false);
  assert.equal(choices.ask, null);
  assert.match(choices.instructions, /Skip judge and continue/);
  assert.match(choices.instructions, /#\/runs\/run-1/);
  const note = recoveryNoteText(choices, paused.summary.workflowName);
  assert.doesNotMatch(note, /request_input/);
  assert.ok(isRecoveryNoteText(note));
});

test("a re-armed session packet refused again gets a new retry id", () => {
  const refused = (updatedAt: number) => {
    const d = blockedDetail({ phase: "infrastructure_error", round: 2 });
    d.submissions[0]!.status = "failed" as never;
    d.attempts = [{ id: "a0", nodeId: "n0", state: "error", submissionId: "submission-1" }] as never;
    d.deliveries = [{ id: "d0", state: "refused", updatedAt }] as never;
    return withWorkflowRecovery(d);
  };
  const retryId = (d: WorkflowRunDetail) => {
    const c = recoveryChoicesFor(d)!.choices.find((x) => x.id === "retry")!;
    assert.equal(c.mode, "session");
    return (c as { request: { parameters: { requestId: string } } }).request.parameters.requestId;
  };
  assert.equal(retryId(refused(100)), retryId(refused(100)), "a lost response resends the same id");
  assert.notEqual(retryId(refused(100)), retryId(refused(200)), "the same attempt refused again is a new intent");
});
