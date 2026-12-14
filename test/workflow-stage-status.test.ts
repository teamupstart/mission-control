import assert from "node:assert/strict";
import test from "node:test";
import { walkWorkflowStages, workflowStageProgress } from "../src/shared/workflow-stage-status.ts";
import { workflowLadderStages } from "../src/web/workflows/WorkflowLadderPeek.tsx";
import { LADDER_NODE, attempt, ladderDetail } from "./helpers/workflow-ladder.ts";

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

test("Each stage's steps are its members, named and toned the way the dashboard's ladder shows them", () => {
  let compared = 0;
  for (const state of ["reviewing", "changes", "gate", "spent-clean", "uncertain"] as const) {
    const detail = ladderDetail(state);
    const dashboard = workflowLadderStages(detail.summary, detail);
    if (!dashboard) continue;
    compared += 1;
    const daemon = workflowStageProgress(detail);
    assert.deepEqual(
      daemon?.stages.map((stage) => stage.steps.map((step) => [step.name, step.tone, step.label, step.reason])),
      dashboard.map((stage) => stage.members.map((member) => [member.name, member.status.tone, member.status.label, member.status.tooltip ?? null])),
      state,
    );
  }
  assert.ok(compared >= 2, "the comparison ran on real stage lists");
  assert.ok(workflowStageProgress(ladderDetail("reviewing"))!.stages.some((stage) => stage.steps.length > 0), "the fixture has steps to compare");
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

test("Each stage lists its members in order, with a name, a kind and a tone", () => {
  const progress = workflowStageProgress(ladderDetail("reviewing"));
  const walk = walkWorkflowStages(ladderDetail("reviewing"));
  assert.deepEqual(
    progress?.stages.map((stage) => stage.members.length),
    walk?.stages?.map((stage) => stage.members.length),
  );
  assert.ok(progress?.stages.every((stage) => stage.members.length > 0));
  for (const member of progress?.stages.flatMap((stage) => stage.members) ?? []) {
    assert.ok(member.name.length > 0);
    assert.ok(["reviewer", "check", "action"].includes(member.kind));
  }
  assert.equal(progress?.stages[1]?.members[0]?.name, "Intent Conformance Judge");
  assert.equal(progress?.stages[1]?.members[0]?.kind, "reviewer");
  assert.ok(progress?.stages[0]?.members.some((member) => member.kind === "check" && member.name.startsWith("Command")));
});

test("A stage carried from an earlier round reports the stage and every member as skipped", () => {
  const detail = continuation(new Set([LADDER_NODE.evidence, LADDER_NODE.docs]));
  const progress = workflowStageProgress(detail);
  const carried = progress?.stages.filter((stage) => stage.tone === "skipped") ?? [];
  assert.ok(carried.length > 0, "a stage was carried");
  for (const stage of carried) {
    assert.ok(stage.members.every((member) => member.tone === "skipped"));
  }
});

test("A member that did not run reports skipped, and so does a stage whose every member did not run", () => {
  const detail = continuation(STAGE_THREE, (nodeId) => nodeId === LADDER_NODE.intent
    ? { output: { outcome: "pass", judgeRepairSkip: 7 } }
    : {});
  const progress = workflowStageProgress(detail);
  assert.equal(progress?.stages[1]?.members[0]?.tone, "skipped");
  assert.equal(progress?.stages[1]?.tone, "skipped");
  assert.deepEqual(progress?.stages.map((stage) => stage.tone), ["skipped", "skipped", "passed"]);
});

test("A stage mixing a carried member with fresh passes keeps its member tones and reads as the fold does", () => {
  const detail = continuation(new Set([LADDER_NODE.evidence, LADDER_NODE.docs]));
  const stage = workflowStageProgress(detail)?.stages[2];
  assert.deepEqual(stage?.members.map((member) => member.tone), ["skipped", "passed", "passed"]);
  // The same fold the dashboard reads: a carried member is not a pass, so the stage stays waiting.
  assert.equal(stage?.tone, "waiting");
});

/** The ladder's run, over a graph shaped like No-Mistakes Review v19: 3, 2, 3, 3 and 1 members. */
function v19Detail() {
  const detail = ladderDetail("gate");
  let n = 0;
  const id = () => `30000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const session = detail.version!.graph.nodes.find((node) => node.kind === "session")!;
  const end = detail.version!.graph.nodes.find((node) => node.kind === "end")!;
  const nodes: NonNullable<typeof detail.version>["graph"]["nodes"] = [session];
  const edges: NonNullable<typeof detail.version>["graph"]["edges"] = [];
  const edge = (source: string, sourcePort: "submitted" | "pass" | "fail" | "complete", target: string,
    targetPort: "activate" | "result" | "return_for_changes" | "terminal") =>
    edges.push({ id: id(), source, sourcePort, target, targetPort } as never);
  let previous: { id: string; port: "submitted" | "pass" | "complete" } = { id: session.id, port: "submitted" };
  const waves: Array<Array<{ slot: "test" | "lint" | "typecheck" } | { name: string }>> = [
    [{ slot: "test" }, { slot: "lint" }, { slot: "typecheck" }],
    [{ name: "Intent" }, { name: "Scope" }],
    [{ name: "Risk" }, { name: "Evidence" }, { name: "Docs" }],
    [{ name: "Security" }, { name: "Style" }, { name: "Design" }],
  ];
  for (const wave of waves) {
    const joinId = id();
    const members = wave.map((spec) => {
      const nodeId = id();
      nodes.push("slot" in spec
        ? { id: nodeId, kind: "check", slot: spec.slot, position: { x: 0, y: 0 } }
        : { id: nodeId, kind: "persona", position: { x: 0, y: 0 },
          persona: { sourcePersonaId: `p-${spec.name}`, sourceRevision: 1, name: spec.name, description: "", guidanceMarkdown: "x", runner: null, model: null } });
      edge(previous.id, previous.port, nodeId, "activate");
      edge(nodeId, "pass", joinId, "result");
      edge(nodeId, "fail", joinId, "result");
      return nodeId;
    });
    assert.equal(members.length, wave.length);
    nodes.push({ id: joinId, kind: "all_pass", position: { x: 0, y: 0 } });
    edge(joinId, "fail", session.id, "return_for_changes");
    previous = { id: joinId, port: "pass" };
  }
  const actionId = id();
  nodes.push({
    id: actionId, kind: "session_action", position: { x: 0, y: 0 },
    action: { sourceSessionActionId: "action-pr", sourceRevision: 1, name: "Open pull request", description: "",
      promptMarkdown: "x", requiredSkillId: null, completion: { kind: "pull_request" } },
  } as never);
  edge(previous.id, previous.port, actionId, "activate");
  nodes.push(end);
  edge(actionId, "complete", end.id, "terminal");
  detail.version = { ...detail.version!, graph: { nodes, edges } };
  detail.attempts = [];
  return detail;
}

test("A No-Mistakes Review v19 shaped run reports 5 stages with 3, 2, 3, 3 and 1 members", () => {
  const progress = workflowStageProgress(v19Detail());
  assert.equal(progress?.stages.length, 5);
  assert.deepEqual(progress?.stages.map((stage) => stage.members.length), [3, 2, 3, 3, 1]);
  assert.deepEqual(progress?.stages[0]?.members.map((m) => [m.name, m.kind]), [
    ["Command · test", "check"], ["Command · lint", "check"], ["Command · typecheck", "check"],
  ]);
  assert.deepEqual(progress?.stages[1]?.members.map((m) => [m.name, m.kind]), [["Intent", "reviewer"], ["Scope", "reviewer"]]);
  assert.deepEqual(progress?.stages[4]?.members.map((m) => [m.name, m.kind]), [["Open pull request", "action"]]);
  assert.equal(progress?.stages[4]?.name, "Open pull request");
  assert.deepEqual(progress?.stages.map((stage) => stage.tone), Array(5).fill("waiting"));
  for (const member of progress?.stages.flatMap((stage) => stage.members) ?? []) {
    assert.equal(member.tone, "waiting", member.name);
  }
});

test("A v19 shaped run reads a check, a reviewer and the action at their own tones", () => {
  const detail = v19Detail();
  const nodes = detail.version!.graph.nodes;
  const check = (slot: string) => nodes.find((node) => node.kind === "check" && node.slot === slot)!.id;
  const reviewer = (name: string) =>
    nodes.find((node) => node.kind === "persona" && "persona" in node && node.persona.name === name)!.id;
  const action = nodes.find((node) => node.kind === "session_action")!.id;
  const live = { state: "running" as const, verdict: null, finishedAt: null };
  detail.attempts = [
    attempt(check("test")),
    attempt(check("lint"), live),
    attempt(reviewer("Intent"), { persona: { sourcePersonaId: "p-Intent", sourceRevision: 1, name: "Intent", description: "", guidanceMarkdown: "x", runner: null, model: null } }),
    attempt(action, live),
  ];
  const progress = workflowStageProgress(detail);
  assert.deepEqual(progress?.stages[0]?.members.map((member) => member.tone), ["passed", "running", "waiting"]);
  assert.equal(progress?.stages[0]?.tone, "running");
  assert.equal(progress?.stages[1]?.members[0]?.tone, "passed");
  assert.equal(progress?.stages[4]?.members[0]?.tone, "running");
  assert.equal(progress?.stages[4]?.members[0]?.tone, progress?.stages[4]?.tone);
});

test("A cancelled member reports stopped, not a waiting one that will still run", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.map((attempt) => attempt.nodeId === LADDER_NODE.docs
    ? { ...attempt, state: "cancelled" as const, verdict: null }
    : attempt);
  const members = workflowStageProgress(detail)?.stages[2]?.members;
  assert.equal(members?.find((member) => member.name === "Documentation Steward")?.tone, "stopped");
});
