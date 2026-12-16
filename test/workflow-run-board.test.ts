import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowRunDetail } from "../src/shared/workflow.ts";
import { WorkflowRunBoardSchema, workflowRunBoard } from "../src/shared/workflow-run-board.ts";
import { workflowStageProgress } from "../src/shared/workflow-stage-status.ts";
import { LADDER_NODE, attempt, ladderDetail, submission } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";

/** A run blocked because one reviewer ran out of infrastructure retries. */
function erroredDetail(): WorkflowRunDetail {
  const detail = ladderDetail("reviewing");
  detail.summary = { ...detail.summary, status: "blocked", phase: "infrastructure_error" };
  detail.run = { ...detail.run, status: "blocked", currentPhase: "infrastructure_error" };
  detail.submissions = detail.submissions.map((s) => ({ ...s, status: "failed" as const }));
  detail.attempts = detail.attempts.map((a) => a.nodeId === LADDER_NODE.evidence
    ? { ...a, state: "error" as const, verdict: null, error: "provider timed out" }
    : a);
  return withWorkflowRecovery(detail);
}

/** A run on its second round, the first of which asked for changes. */
function twoRounds(): WorkflowRunDetail {
  const detail = ladderDetail("reviewing");
  const first = submission({ id: "round-1", round: 1, status: "completed", completedAt: 5 });
  const earlier = detail.attempts.map((a) => ({
    ...a,
    id: a.id + "-r1",
    submissionId: first.id,
    state: "completed" as const,
    ...(a.nodeId === LADDER_NODE.docs ? { verdict: { ...(a.verdict as object), verdict: "fail", summary: "Docs are missing." } as never } : {}),
  }));
  detail.submissions = [first, ...detail.submissions];
  detail.attempts = [...earlier, ...detail.attempts];
  return withWorkflowRecovery(detail);
}

test("the board is one round per submission round, oldest first, and parses as its schema", () => {
  const board = workflowRunBoard(twoRounds());
  assert.deepEqual(board.rounds.map((round) => [round.submissionId, round.round, round.label]),
    [["round-1", 1, "Round 1"], ["submission", 2, "Round 2"]]);
  assert.equal(board.round, 2);
  assert.equal(board.maxRounds, 5);
  assert.equal(board.workflow, ladderDetail("reviewing").summary.workflowName);
  WorkflowRunBoardSchema.parse(board);
});

test("each round's stages and steps are the dashboard walk's, so a history round keeps its own verdicts", () => {
  const board = workflowRunBoard(twoRounds());
  const [first, second] = board.rounds;
  const docsIn = (round: typeof first) => round!.stages.flatMap((stage) => stage.steps).find((step) => step.nodeId === LADDER_NODE.docs);
  assert.equal(docsIn(first)?.tone, "failed");
  assert.equal(docsIn(first)?.summary, "Docs are missing.");
  assert.equal(docsIn(second)?.tone, "waiting");
  // The latest round reads exactly as the inbox's stage meter reads it.
  const progress = workflowStageProgress(twoRounds())!;
  assert.deepEqual(second!.stages.map((stage) => [stage.name, stage.tone]), progress.stages.map((stage) => [stage.name, stage.tone]));
  assert.equal(second!.current, progress.current);
});

test("a stage lists every parallel step with its attempt", () => {
  const board = workflowRunBoard(ladderDetail("reviewing"));
  const reviewers = board.rounds.at(-1)!.stages[2]!;
  assert.deepEqual(reviewers.steps.map((step) => step.nodeId), [LADDER_NODE.risk, LADDER_NODE.evidence, LADDER_NODE.docs]);
  assert.deepEqual(reviewers.steps.map((step) => step.tone), ["passed", "running", "waiting"]);
  assert.equal(reviewers.steps[1]!.attemptId, `attempt-${LADDER_NODE.evidence}`);
});

test("an earlier round is history: it marks the stage it stopped at and offers no rerun", () => {
  const board = workflowRunBoard(twoRounds());
  // Round 1's reviewers asked for changes, so the round stopped at its third stage.
  assert.equal(board.rounds[0]!.current, 2);
  const passed = ladderDetail("gate");
  passed.submissions = [submission({ id: "round-1", round: 1, status: "completed" }), ...passed.submissions];
  passed.attempts = [...passed.attempts.map((a) => ({ ...a, id: a.id + "-r1", submissionId: "round-1" })), ...passed.attempts];
  assert.equal(workflowRunBoard(withWorkflowRecovery(passed)).rounds[0]!.current, null, "a round that passed stopped nowhere");
  assert.ok(board.rounds[0]!.stages.flatMap((stage) => stage.steps).every((step) => !step.rerun));
});

test("only an errored step of the round the run is on can be rerun, and only while the run offers a retry", () => {
  const board = workflowRunBoard(erroredDetail());
  assert.equal(board.actions.retry, true);
  const steps = board.rounds.at(-1)!.stages.flatMap((stage) => stage.steps);
  const errored = steps.find((step) => step.nodeId === LADDER_NODE.evidence)!;
  assert.equal(errored.errored, true);
  assert.equal(errored.error, "provider timed out");
  assert.equal(errored.rerun, true);
  assert.match(board.statusLine, /^Blocked: /, "a blocked run says why, in the lifecycle's own words");
  assert.deepEqual(steps.filter((step) => step.rerun).map((step) => step.nodeId), [LADDER_NODE.evidence]);

  const healthy = workflowRunBoard(ladderDetail("reviewing"));
  assert.equal(healthy.actions.retry, false);
  assert.ok(healthy.rounds.flatMap((round) => round.stages).flatMap((stage) => stage.steps).every((step) => !step.rerun));
});

test("the run's actions are the daemon's recovery offers", () => {
  const spent = workflowRunBoard(ladderDetail("spent-clean"));
  assert.equal(spent.actions.grantRounds !== null, ladderDetail("spent-clean").run.recovery!.operations.includes("grant-rounds"));
  const changes = ladderDetail("changes");
  assert.equal(workflowRunBoard(changes).actions.cancel, changes.run.recovery!.operations.includes("cancel"));
});

test("an Inspector-only round is drawn as a round with no stages", () => {
  const board = workflowRunBoard(ladderDetail("spent-clean"));
  const last = board.rounds.at(-1)!;
  assert.match(last.label, /GitHub Inspector/);
  assert.deepEqual(last.stages, []);
  assert.equal(last.current, null);
});

test("a check's retained output is offered stderr first; pruned output is not", () => {
  const detail = ladderDetail("reviewing");
  const artifact = (id: string, kind: "stdout" | "stderr", availability: "retained" | "pruned") => ({
    id, kind, availability, retainedBytes: 10, observedBytes: 10, droppedBytes: 0, sha256: "x", captureState: "complete" as const, unavailableReason: null,
  });
  detail.attempts = detail.attempts.map((a) => a.nodeId === LADDER_NODE.test
    ? { ...a, commandArtifacts: [artifact("out", "stdout", "retained"), artifact("err", "stderr", "retained"), artifact("old", "stdout", "pruned")] }
    : a);
  const step = workflowRunBoard(detail).rounds.at(-1)!.stages.flatMap((stage) => stage.steps).find((s) => s.nodeId === LADDER_NODE.test)!;
  assert.deepEqual(step.outputs, [{ artifactId: "err", kind: "stderr" }, { artifactId: "out", kind: "stdout" }]);
});

test("a step with no attempt in the round has no attempt id", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.filter((a) => a.nodeId !== LADDER_NODE.docs);
  detail.attempts.push(attempt(LADDER_NODE.risk, { id: "unused", submissionId: "elsewhere" }));
  const docs = workflowRunBoard(detail).rounds.at(-1)!.stages.flatMap((stage) => stage.steps).find((s) => s.nodeId === LADDER_NODE.docs)!;
  assert.equal(docs.attemptId, null);
  assert.equal(docs.rerun, false);
});
