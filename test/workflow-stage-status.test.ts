import assert from "node:assert/strict";
import test from "node:test";
import { walkWorkflowStages, workflowStageProgress } from "../src/shared/workflow-stage-status.ts";
import { workflowLadderStages } from "../src/web/workflows/WorkflowLadderPeek.tsx";
import { LADDER_NODE, ladderDetail } from "./helpers/workflow-ladder.ts";

const STAGE_THREE = new Set<string>([LADDER_NODE.risk, LADDER_NODE.evidence, LADDER_NODE.docs]);

test("A run part way through reads passed, running, waiting, and is on the running stage", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts
    .filter((attempt) => !STAGE_THREE.has(attempt.nodeId))
    .map((attempt) => attempt.nodeId === LADDER_NODE.intent
      ? { ...attempt, state: "running" as const, verdict: null, finishedAt: null }
      : attempt);
  const progress = workflowStageProgress(detail);
  assert.deepEqual(progress?.stages.map((stage) => stage.tone), ["passed", "running", "waiting"]);
  assert.equal(progress?.current, 1);
});

test("A stage that asked for changes is the stage the run is on", () => {
  const progress = workflowStageProgress(ladderDetail("changes"));
  assert.deepEqual(progress?.stages.map((stage) => stage.tone), ["passed", "passed", "failed"]);
  assert.equal(progress?.current, 2);
});

test("A run whose every stage passed is on none of them", () => {
  const progress = workflowStageProgress(ladderDetail("gate"));
  assert.deepEqual(progress?.stages.map((stage) => stage.tone), ["passed", "passed", "passed"]);
  assert.equal(progress?.current, null);
});

test("Each stage is named the way the dashboard names it", () => {
  const progress = workflowStageProgress(ladderDetail("reviewing"));
  assert.deepEqual(progress?.stages.map((stage) => stage.name), ["Stage 1", "Intent Conformance Judge", "Stage 3"]);
});

test("An Inspector-only round runs no stage, so there is no stage progress to show", () => {
  const detail = ladderDetail("gate");
  const prior = detail.submissions[0]!;
  detail.submissions = [prior, { ...prior, id: "inspector-only", round: prior.round + 1, mode: "inspector_only" }];
  assert.equal(workflowStageProgress(detail), null);
  assert.equal(walkWorkflowStages(detail)?.stages, null);
});

test("A run with no published version has no stages", () => {
  assert.equal(workflowStageProgress({ ...ladderDetail("reviewing"), version: null }), null);
});

test("The daemon's stage tones are the dashboard's, wherever the dashboard draws a stage list", () => {
  let compared = 0;
  for (const state of ["reviewing", "changes", "gate", "spent-clean", "uncertain"] as const) {
    const detail = ladderDetail(state);
    // The Board trades its stage list for the Inspector gate or a delivery rung in some states.
    const dashboard = workflowLadderStages(detail.summary, detail);
    if (!dashboard) continue;
    compared += 1;
    const daemon = workflowStageProgress(detail);
    assert.deepEqual(
      daemon?.stages.map((stage) => [stage.name, stage.tone]),
      dashboard?.map((stage) => [stage.name, stage.status.tone]),
      state,
    );
  }
  assert.ok(compared >= 2, "the comparison ran on real stage lists");
});

/** A finished round split into a first segment and a continuation that re-ran only `rerun`. */
function continuation(rerun: ReadonlySet<string>, patchFirst: (nodeId: string) => object = () => ({})) {
  const detail = ladderDetail("gate");
  const first = detail.submissions[0]!;
  const next = { ...first, id: "continuation", segment: 1, parentSubmissionId: first.id };
  detail.attempts = detail.attempts.flatMap((attempt) => {
    const patched = { ...attempt, ...patchFirst(attempt.nodeId) };
    return rerun.has(attempt.nodeId)
      ? [patched, { ...attempt, id: attempt.id + "-again", submissionId: next.id }]
      : [patched];
  });
  detail.submissions = [first, next];
  return detail;
}

test("A continuation recovers the outcome of a check the earlier segment skipped", () => {
  const detail = continuation(STAGE_THREE, (nodeId) => nodeId === LADDER_NODE.typecheck
    ? { output: { status: "skipped", slot: "typecheck", command: [], exitCode: null, output: "", truncatedBytes: 0, note: "none configured" } }
    : {});
  const walk = walkWorkflowStages(detail);
  const typecheck = walk?.stages?.[0]?.members.find((member) => member.member.nodeId === LADDER_NODE.typecheck);
  assert.equal(typecheck?.outcome?.status, "skipped");
  assert.equal(typecheck?.status.skipKind, "unconfigured_check");
});

test("A child evidence segment shows a judge skipped at its repair limit in the parent", () => {
  const detail = continuation(STAGE_THREE, (nodeId) => nodeId === LADDER_NODE.intent
    ? { output: { outcome: "pass", judgeRepairSkip: 7 } }
    : {});
  const walk = walkWorkflowStages(detail);
  assert.equal(walk?.submission.id, "continuation");
  const judge = walk?.stages?.flatMap((stage) => stage.members)
    .find((member) => member.member.nodeId === LADDER_NODE.intent);
  assert.ok(judge);
  assert.equal(judge.attempt, undefined);
  assert.deepEqual(judge.status, {
    tone: "stopped",
    label: "Skipped",
    tooltip: "This judge reached its repair limit.",
    skipKind: "judge_repair_limit",
    degraded: true,
  });
});

test("A stage mixing a carried pass with a fresh pass is finished, not the stage the run is on", () => {
  const detail = continuation(new Set([LADDER_NODE.evidence, LADDER_NODE.docs]));
  const progress = workflowStageProgress(detail);
  assert.equal(progress?.stages[2]?.tone, "waiting");
  assert.equal(progress?.current, null);
});

test("A stage whose queued reviewers were cancelled is not the stage the run is on", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.map((attempt) => attempt.nodeId === LADDER_NODE.evidence
    || attempt.nodeId === LADDER_NODE.docs
    ? { ...attempt, state: "cancelled" as const, verdict: null }
    : attempt);
  assert.equal(workflowStageProgress(detail)?.current, null);
});

test("A run that can no longer move has no stage still to run", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.filter((attempt) => !STAGE_THREE.has(attempt.nodeId));
  assert.equal(workflowStageProgress(detail)?.current, 2);
  detail.run = { ...detail.run, status: "cancelled" };
  assert.equal(workflowStageProgress(detail)?.current, null);
});
