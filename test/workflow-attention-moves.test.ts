import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_RUN_PHASES, WORKFLOW_RUN_PHASE_STATUSES } from "../src/shared/workflow-lifecycle.ts";
import { workflowCoverage, type WorkflowStageException } from "../src/shared/workflow-stage-exceptions.ts";
import { WorkflowActionRequestSchema } from "../src/shared/workflow-mcp.ts";
import { workflowAttentionMoves, recoveryChoicesFor, recoveryOfferIsStale } from "../src/shared/workflow-recovery-moves.ts";
import { WORKFLOW_LIMITS, type WorkflowRunDetail } from "../src/shared/workflow.ts";
import { attempt, ladderDetail, LADDER_NODE, submission } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";

const ready = { canMessage: true, publishable: true };
function stopped(status: WorkflowRunDetail["run"]["status"], phase: string, need: "hard" | "owed" | "stall" | "failed") {
  const detail = ladderDetail(phase === "delivery_uncertain" ? "uncertain" : "changes");
  Object.assign(detail.run, { status, currentPhase: phase });
  Object.assign(detail.summary, { status, phase, attention: { need, since: 1, cause: phase, stopKey: `run:${phase}:2` } });
  if (phase === "judge_repair_limit") detail.run.gateState = { nodeId: "reviewer", persona: "Judge", maxRounds: 1 };
  return withWorkflowRecovery(detail);
}

test("every blocked phase retains the offer's ids, order and valid typed requests", () => {
  for (const phase of WORKFLOW_RUN_PHASES) {
    if (!WORKFLOW_RUN_PHASE_STATUSES[phase].includes("blocked")) continue;
    const detail = stopped("blocked", phase, "hard");
    const legacy = recoveryChoicesFor(detail)?.choices ?? [];
    const moves = workflowAttentionMoves(detail, ready);
    assert.deepEqual(moves.slice(0, legacy.length).map(move => move.id), legacy.map(choice => choice.id), phase);
    assert.equal(moves.at(-1)?.label, "Cancel and open PR");
    for (const move of moves) {
      if (move.request) WorkflowActionRequestSchema.parse(move.request);
      else assert.match(move.link!, /^#\/settings\//);
    }
  }
});

test("judge, delivery, settings, grant and evidence moves carry the dashboard inputs", () => {
  const moves = (phase: string) => workflowAttentionMoves(stopped("blocked", phase, "hard"), ready);
  assert.equal(moves("judge_repair_limit")[0]!.request?.action, "set-nodes-disabled");
  assert.deepEqual(moves("delivery_uncertain").filter(m => m.request?.action === "resolve-delivery").map(m => m.label),
    ["Mark delivered", "Discard and send new round"]);
  assert.ok(moves("inspector_disabled").some(move => move.link === "#/settings/trust"));
  assert.equal(moves("stale_capture")[0]!.input, "evidence-packet");
  const grant = ladderDetail("spent-clean");
  grant.summary.attention = { need: "hard", since: 1, cause: "spent", stopKey: recoveryChoicesFor(grant)!.key };
  assert.equal(workflowAttentionMoves(grant, ready)[0]!.input, "grant-count");
  // What a move does is said whether or not the stage ledger preview is on.
  for (const stageLedger of [false, true]) {
    for (const detail of [stopped("blocked", "command_action_required", "hard"), grant]) {
      const { label, explanation } = workflowAttentionMoves(detail, { ...ready, stageLedger })[0]!;
      assert.ok(explanation, `${label}, stage ledger ${stageLedger}`);
    }
  }
});

test("owed, stalled and failed stops use one ordered list, with no moves without a verdict", () => {
  const ids = (d: WorkflowRunDetail) => workflowAttentionMoves(d, ready).map(m => m.id);
  assert.deepEqual(ids(ladderDetail("changes")), []);
  const owed = stopped("waiting_for_session", "persona_feedback", "owed");
  const expectedSubmissionId = owed.summary.recovery?.resubmit?.expectedSubmissionId;
  assert.ok(expectedSubmissionId);
  const resubmitId = `resubmit:${expectedSubmissionId}`;
  assert.deepEqual(ids(owed), [resubmitId, "continue", "push", "cancel-and-publish"]);
  // Each message says what it asks for here, so no reader of the moves has to word it.
  assert.deepEqual(workflowAttentionMoves(owed, ready).filter(m => m.request?.action === "inbox-message").map(m => [m.label, m.explanation]), [
    ["Continue", "Asks the session to carry on with this step."],
    ["Tell it to push", "Asks the session to push its commits."],
  ]);
  const request = workflowAttentionMoves(owed, ready)[0]?.request;
  assert.equal(request?.action, "resubmit");
  assert.equal(request.parameters.resubmitUnchanged, true);
  assert.equal(request.parameters.expectedSubmissionId, expectedSubmissionId);
  owed.summary.attention!.need = "stall";
  assert.deepEqual(ids(owed), ["continue", "push", resubmitId, "cancel-and-publish"]);
  const readiness = stopped("waiting_for_evidence_readiness", "evidence_readiness", "stall");
  readiness.submissions.at(-1)!.status = "waiting_for_evidence_readiness";
  assert.deepEqual(ids(readiness), ["retry-evidence-readiness", "override-evidence-readiness", "cancel-and-publish"]);
  const failed = stopped("failed", "failed_outcome", "failed");
  assert.deepEqual(workflowAttentionMoves(failed, ready).map(m => m.label), ["Run again", "Tell it to open a PR"]);
});

test("plain cancel is only a label and the request expires with this stop", () => {
  const detail = stopped("waiting_for_session", "persona_feedback", "owed");
  for (const facts of [{ ...ready, publishable: false }, { ...ready, canMessage: false }]) {
    const list = workflowAttentionMoves(detail, facts);
    if (!facts.canMessage) assert.ok(!list.some(m => m.request?.action === "inbox-message"));
    const move = list.at(-1)!;
    assert.equal(move.label, "Cancel run");
    assert.equal(move.request?.action, "cancel-and-publish");
    assert.deepEqual(Object.keys(move.request!.parameters), ["requestId"]);
    const parameters = move.request!.parameters;
    assert.ok("requestId" in parameters);
    const { requestId } = parameters;
    assert.equal(recoveryOfferIsStale(detail, requestId), false);
    detail.summary.attention!.stopKey += "-next";
    assert.equal(recoveryOfferIsStale(detail, requestId), true);
  }
});

function optionalCommandStop() {
  const detail = stopped("blocked", "infrastructure_error", "hard");
  detail.version = structuredClone(detail.version!);
  const target = detail.version.graph.nodes.find(node => node.id === LADDER_NODE.test)!;
  assert.equal(target.kind, "check");
  target.optionalForRecovery = true;
  detail.stageExceptionFreshnessKnown = true;
  const submission = detail.submissions.at(-1)!;
  submission.status = "failed";
  const timeout = attempt(target.id, { state: "error", verdict: null, failureKind: "command_timeout" });
  detail.attempts = [timeout, attempt(LADDER_NODE.typecheck, { state: "error", verdict: null, failureKind: "command_timeout" })];
  detail.run.gateState = { nodeId: target.id, failedAttemptId: timeout.id, attempts: 1 };
  return { detail, target, submission, timeout };
}

test("scoped offers bind the typed current failure to one optional member of a parallel stage", () => {
  const { detail, target, submission, timeout } = optionalCommandStop();
  const choose = () => workflowAttentionMoves(detail, { ...ready, stageLedger: true })
    .filter(move => move.request?.action === "skip-stage");
  const [move] = choose();
  assert.equal(choose().length, 1);
  assert.equal(move?.skipStage?.nodeId, target.id);
  assert.equal(WorkflowActionRequestSchema.parse(move?.request).action, "skip-stage");
  assert.ok(workflowAttentionMoves(detail, { ...ready, stageLedger: true }).some(move => move.id === "start-next-round"));
  assert.ok(workflowAttentionMoves(detail, ready).every(move => move.request?.action !== "skip-stage"));

  detail.run.maxRepairRounds = submission.round - 1;
  assert.match(choose()[0]?.explanation ?? "", /grants one repair round/);
  target.optionalForRecovery = false;
  assert.deepEqual(choose(), []);
  target.optionalForRecovery = true;
  timeout.failureKind = null;
  assert.deepEqual(choose(), []);
  timeout.failureKind = "command_timeout";
  timeout.submissionId = "previous-round";
  assert.deepEqual(choose(), []);
  timeout.submissionId = submission.id;
  detail.run.gateState = { nodeId: LADDER_NODE.checksJoin, failedAttemptId: timeout.id, attempts: 1 };
  assert.deepEqual(choose(), []);
});

test("scoped exception offers disclose exactly the legal grant at the repair-round ceiling", () => {
  const max = WORKFLOW_LIMITS.repairRoundsMax;
  const cases = [
    { name: "spent last already-authorized round", budget: max, round: max, grant: 0 },
    { name: "one grant reaches the ceiling", budget: max - 1, round: max, grant: 1 },
    { name: "one grant exceeds the ceiling", budget: max, round: max + 1, grant: undefined },
    { name: "one grant cannot cover the deficit", budget: max - 2, round: max, grant: undefined },
  ];
  for (const { name, budget, round, grant } of cases) {
    const { detail, submission } = optionalCommandStop();
    detail.run.maxRepairRounds = detail.summary.maxRepairRounds = budget;
    submission.round = detail.summary.round = round;
    const offers = workflowAttentionMoves(detail, { ...ready, stageLedger: true })
      .filter(move => move.request?.action === "skip-stage");
    assert.equal(offers.length, grant === undefined ? 0 : 1, name);
    const request = offers[0]?.request;
    assert.equal(request?.action === "skip-stage" ? request.parameters.grant : undefined, grant, name);
    if (request?.action === "skip-stage") assert.equal(request.parameters.expectedRound, round + 1, name);
  }
});

test("a provider error is eligible on an optional judge, but an adverse verdict still requires repair", () => {
  const detail = stopped("blocked", "infrastructure_error", "hard");
  detail.version = structuredClone(detail.version!);
  detail.stageExceptionFreshnessKnown = true;
  detail.submissions.at(-1)!.status = "failed";
  const node = detail.version.graph.nodes.find(node => node.id === LADDER_NODE.evidence)!;
  assert.equal(node.kind, "persona");
  node.optionalForRecovery = true;
  const failed = attempt(node.id, { state: "error", verdict: null, failureKind: "judge_provider" });
  detail.attempts = [failed];
  detail.run.gateState = { nodeId: node.id, failedAttemptId: failed.id, attempts: 1 };
  const skips = () => workflowAttentionMoves(detail, { ...ready, stageLedger: true })
    .filter(move => move.request?.action === "skip-stage");
  assert.equal(skips().length, 1);
  detail.attempts.unshift(attempt(node.id, { id: "earlier-finding", submissionId: "prior",
    runner: "claude", verdict: { verdict: "fail" }, finishedAt: 1 }));
  assert.deepEqual(skips(), []);
  const laterPass = attempt(node.id, { id: "later-pass", submissionId: "prior", runner: "claude",
    output: { reusedPassAttemptId: "historical-pass" }, finishedAt: 2 });
  detail.attempts.push(laterPass);
  assert.deepEqual(skips(), [], "carried proof cannot clear a newer finding");
  laterPass.output = null;
  assert.equal(skips().length, 1, "a later earned pass clears the finding");
  detail.attempts.pop();
  detail.attempts.shift();
  failed.verdict = { verdict: "fail" };
  assert.deepEqual(skips(), []);
  failed.verdict = null;
  detail.version = null;
  assert.deepEqual(skips(), []);
});


test("legacy routing passes remain skipped after re-enable, until a later round earns verification", () => {
  const detail = ladderDetail("reviewing");
  detail.run.disabledNodeIds = [];
  detail.attempts = [
    attempt(LADDER_NODE.risk, { output: { disabled: true, outcome: "pass" } }),
    attempt(LADDER_NODE.evidence, { output: { reusedPassAttemptId: "earned-in-prior-round" } }),
  ];
  assert.deepEqual(workflowCoverage(detail)?.counts, { earned: 0, carried: 1, failed: 0, skipped: 1, unrun: 4 });
  assert.deepEqual(workflowCoverage(detail)?.omitted, [{ name: "Code Risk Reviewer", nodeId: LADDER_NODE.risk }]);
  detail.submissions.push(submission({ id: "next", round: 3 }));
  detail.attempts.push(attempt(LADDER_NODE.risk, { submissionId: "next", runner: "claude" }));
  assert.deepEqual(workflowCoverage(detail)?.omitted, []);
  assert.equal(workflowCoverage(detail)?.counts.earned, 1);
});

test("coverage requires an executed result for earned proof and counts reused judge passes separately", () => {
  const detail = ladderDetail("reviewing");
  const syntheticJudge = attempt(LADDER_NODE.risk);
  const syntheticCommand = attempt(LADDER_NODE.typecheck, { output: { status: "passed" } });
  const reused = attempt(LADDER_NODE.evidence, { output: { reusedPassAttemptId: "historical-pass" } });
  detail.attempts = [syntheticJudge, syntheticCommand, reused];
  const counts = () => workflowCoverage(detail)?.counts;
  assert.deepEqual(counts(), { earned: 0, carried: 1, failed: 0, skipped: 0, unrun: 5 });

  syntheticJudge.runner = "claude";
  syntheticCommand.output = { status: "passed", slot: "typecheck", command: ["npm", "run", "typecheck"],
    exitCode: 0, output: "ok", truncatedBytes: 0, note: "Passed." };
  assert.deepEqual(counts(), { earned: 2, carried: 1, failed: 0, skipped: 0, unrun: 3 });
});

test("a continuation retains a scoped omission until the member produces a genuine result", () => {
  const detail = ladderDetail("reviewing");
  const root = detail.submissions.at(-1)!;
  const member = LADDER_NODE.typecheck;
  const requestId = "scoped-command-exception";
  detail.stageExceptions = [{ requestId, failedRound: root.round - 1 } as WorkflowStageException];
  const continuation = submission({ id: "after-action", round: root.round, segment: root.segment + 1, parentSubmissionId: root.id });
  detail.submissions.push(continuation);
  const omitted = attempt(member, { submissionId: root.id, output: { disabled: true, stageExceptionRequestId: requestId } });
  const unconfigured = attempt(member, { id: "unconfigured", submissionId: continuation.id, output: { status: "skipped" } });
  detail.attempts = [omitted, unconfigured];
  const coverage = () => workflowCoverage(detail);
  assert.deepEqual(coverage()?.omitted, [{ nodeId: member, name: "Command · typecheck", failedRound: root.round - 1 }]);
  assert.equal(coverage()?.counts.earned, 0);
  assert.equal(coverage()?.counts.skipped, 1);

  const verified = attempt(member, { id: "verified", attempt: 2, submissionId: continuation.id, output: {
    status: "passed", slot: "typecheck", command: ["npm", "run", "typecheck"], exitCode: 0, output: "ok", truncatedBytes: 0, note: "Passed.",
  } });
  detail.attempts.push(verified);
  assert.deepEqual(coverage()?.omitted, []);
  assert.equal(coverage()?.counts.earned, 1);
});
