import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_RUN_PHASES, WORKFLOW_RUN_PHASE_STATUSES } from "../src/shared/workflow-lifecycle.ts";
import { WorkflowActionRequestSchema } from "../src/shared/workflow-mcp.ts";
import { workflowAttentionMoves, recoveryChoicesFor, recoveryOfferIsStale } from "../src/shared/workflow-recovery-moves.ts";
import type { WorkflowRunDetail } from "../src/shared/workflow.ts";
import { ladderDetail } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";

const ready = { canMessage: true, publishable: true };
function stopped(status: WorkflowRunDetail["run"]["status"], phase: string, need: "hard" | "owed" | "stall" | "failed") {
  const detail = ladderDetail(phase === "delivery_uncertain" ? "uncertain" : "changes");
  Object.assign(detail.run, { status, currentPhase: phase });
  Object.assign(detail.summary, { status, phase, attention: { need, since: 1, cause: phase, stopKey: `run:${phase}:2` } });
  if (phase === "judge_repair_limit") detail.run.gateState = { nodeId: "reviewer", persona: "Judge", maxRounds: 1 };
  return withWorkflowRecovery(detail);
}

test("every blocked phase retains the offer's ids, labels, order and valid typed requests", () => {
  for (const phase of WORKFLOW_RUN_PHASES) {
    if (!WORKFLOW_RUN_PHASE_STATUSES[phase].includes("blocked")) continue;
    const detail = stopped("blocked", phase, "hard");
    const legacy = recoveryChoicesFor(detail)?.choices ?? [];
    const moves = workflowAttentionMoves(detail, ready);
    const pair = ({ id, label }: { id: string; label: string }) => [id, label];
    assert.deepEqual(moves.slice(0, legacy.length).map(pair), legacy.map(pair), phase);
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
});

test("owed, stalled and failed stops use one ordered list, with no moves without a verdict", () => {
  const ids = (d: WorkflowRunDetail) => workflowAttentionMoves(d, ready).map(m => m.id);
  assert.deepEqual(ids(ladderDetail("changes")), []);
  const owed = stopped("waiting_for_session", "persona_feedback", "owed");
  const expectedSubmissionId = owed.summary.recovery?.resubmit?.expectedSubmissionId;
  assert.ok(expectedSubmissionId);
  const resubmitId = `resubmit:${expectedSubmissionId}`;
  assert.deepEqual(ids(owed), [resubmitId, "continue", "push", "cancel-and-publish"]);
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
