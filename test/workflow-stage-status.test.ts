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
  assert.ok(progress?.stages.every((stage) => stage.tone === "passed"));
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
