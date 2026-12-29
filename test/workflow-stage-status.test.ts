import { projectInboxStageLedger, redactStageEvidence } from "../src/server/workflows/stage-ledger.ts";
import { CommandArtifactReadError } from "../src/server/workflows/command-artifacts.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { reviewerStatus, stageStatus, walkWorkflowStages, workflowStageLedger, workflowStageProgress } from "../src/shared/workflow-stage-status.ts";
import { workflowLadderStages } from "../src/web/workflows/WorkflowLadderPeek.tsx";
import { LADDER_NODE, attempt, ladderDetail, submission } from "./helpers/workflow-ladder.ts";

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

test("A continuation waits for a re-enabled check whose prior pass was synthetic", () => {
  const detail = stopped(continuation(STAGE_THREE, (id) => id === LADDER_NODE.typecheck ? {
    output: { disabled: true, status: "passed", slot: "typecheck", exitCode: 0,
      command: null, output: "", truncatedBytes: 0, note: "Disabled for this run." },
  } : {}));
  const member = () => ledgerOf(detail).stages[0]?.members.find(({ nodeId }) => nodeId === LADDER_NODE.typecheck);
  detail.run.disabledNodeIds = [LADDER_NODE.typecheck];
  assert.equal(member()?.tone, "skipped");
  detail.run.disabledNodeIds = [];
  assert.equal(member()?.tone, "waiting");
  assert.equal(member()?.skipReason, null);
  assert.equal(ledgerOf(detail).progress?.current, 0);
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
  const ledger = ledgerOf(stopped(detail));
  assert.deepEqual(ledger.progress, { completed: 3, current: null, total: 3 });
  assert.equal(ledger.stages[2]?.status, "Complete with skips");
  assert.deepEqual(ledger.stages[2]?.members.map(({ tone }) => tone), progress?.stages[2]?.members.map(({ tone }) => tone));
});

test("A stage whose queued reviewers were cancelled is not the stage the run is on", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.map((attempt) => attempt.nodeId === LADDER_NODE.evidence
    || attempt.nodeId === LADDER_NODE.docs
    ? { ...attempt, state: "cancelled" as const, verdict: null }
    : attempt);
  const progress = workflowStageProgress(detail);
  assert.equal(progress?.current, null);
  const ledger = ledgerOf(stopped(detail));
  assert.deepEqual(ledger.progress, { completed: 2, current: null, total: 3 });
  assert.deepEqual(ledger.stages[2]?.members.map(({ tone }) => tone), progress?.stages[2]?.members.map(({ tone }) => tone));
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

function stopped(detail = ladderDetail("changes")) {
  detail.summary.attention = { need: "hard", stopKey: "stop", since: 10, cause: "Review stopped" };
  return detail;
}

const ledgerOf = (detail: ReturnType<typeof ladderDetail>) =>
  workflowStageLedger(detail, { redact: redactStageEvidence, readArtifact: () => ({ state: "unavailable" }) })!;

test("Ledger distinguishes parallel timeout and non-zero results and ignores event pagination", () => {
  const detail = stopped();
  detail.run.status = "blocked";
  detail.run.currentPhase = "command_action_required";
  detail.run.gateState = { nodeId: LADDER_NODE.typecheck, attempts: 2, error: "Command needs action" };
  detail.attempts = [
    attempt(LADDER_NODE.typecheck, {
      attempt: 2, state: "error", verdict: null, output: { commandTimeoutMs: 600_000 },
      error: "The command reached its limit at /Users/operator/private/project.",
    }),
    attempt(LADDER_NODE.test, { verdict: null, output: {
      status: "failed", slot: "test", command: ["npm", "test"], exitCode: 7,
      output: `Earlier output fragment
Expected 4, got 2. token=fixture-value
${"error ".repeat(160)}`,
      truncatedBytes: 8, note: "Assertions failed.",
    } }),
  ];
  detail.events = [];
  detail.nextEventAfter = 200;
  const ledger = ledgerOf(detail);
  assert.deepEqual(ledger.progress, { completed: 0, current: 0, total: 3 });
  assert.equal(ledger.stages[0]?.status, "Blocked");
  const tones = workflowStageProgress(detail)?.stages[0]?.members.map(({ tone }) => tone);
  assert.deepEqual(tones, ["failed", "failed"]);
  assert.deepEqual(ledger.stages[0]?.members.map(({ tone }) => tone), tones);
  const failures = ledger.stages[0]?.members.map((member) => member.failure);
  assert.equal(failures?.[0]?.reason, "timeout");
  assert.equal(failures?.[0]?.attribution, "recorded");
  assert.equal(failures?.[0]?.verdict, null);
  assert.equal(failures?.[0]?.exitCode, null);
  assert.equal(failures?.[1]?.reason, "command_failed");
  assert.equal(failures?.[1]?.exitCode, 7);
  assert.equal(failures?.[1]?.evidence.truncated, true);
  assert.deepEqual(failures?.[1]?.evidence, { state: "unavailable", excerpt: null, truncated: true });
  assert.doesNotMatch(JSON.stringify(ledger), /fixture-value|\/Users\/operator/);
});

for (const { phase, reason, status, error, nextStep } of [
  {
    phase: "command_action_required",
    reason: "command_action_required",
    status: "Action required",
    error: "The configured executable could not be started.",
    nextStep: "Resolve the recorded execution problem before retrying.",
  },
  {
    phase: "check_cleanup_unresolved",
    reason: "cleanup_unresolved",
    status: "Cleanup unresolved",
    error: "The check's worktree lease could not be released.",
    nextStep: "Resolve the check’s worktree lease before retrying.",
  },
] as const) {
  test(`Ledger identifies ${phase} from the recorded stop on the current attempt`, () => {
    const detail = stopped();
    const checked = attempt(LADDER_NODE.typecheck, { state: "error", verdict: null, error });
    detail.run.status = "blocked";
    detail.run.currentPhase = phase;
    detail.run.gateState = { nodeId: checked.nodeId, attempts: checked.attempt, error, failedAttemptId: checked.id };
    detail.attempts = [checked];

    const stage = ledgerOf(detail).stages[0];
    assert.equal(stage?.status, "Blocked");
    const member = stage?.members.find(({ nodeId }) => nodeId === checked.nodeId);
    assert.ok(member?.failure);
    assert.equal(member.status, status);
    assert.equal(member.tone, "failed");
    assert.deepEqual(member.attempt, { id: checked.id, number: checked.attempt });
    const { failure } = member;
    assert.equal(failure.reason, reason);
    assert.equal(failure.attribution, "recorded");
    assert.equal(failure.timeoutMs, null);
    assert.equal(failure.nextStep, nextStep);
  });
}

function commandExcerpt(output: string, truncatedBytes: number) {
  const detail = stopped();
  detail.attempts = [attempt(LADDER_NODE.test, { verdict: null, output: {
    status: "failed", slot: "test", command: ["npm", "test"], exitCode: 1,
    output, truncatedBytes, note: "Assertions failed.",
  } })];
  const member = ledgerOf(detail).stages[0]?.members.find(({ nodeId }) => nodeId === LADDER_NODE.test);
  assert.ok(member?.failure);
  return member.failure.evidence;
}

for (const length of [599, 600, 601]) {
  test(`Ledger redacts and bounds an otherwise complete ${length}-character excerpt`, () => {
    const prefix = "token=[redacted] ";
    const suffix = "x".repeat(length - prefix.length);
    const result = commandExcerpt("token=fixture-credential-that-exceeds-the-marker " + suffix, 0);
    const expected = (prefix + suffix).slice(0, 600);
    assert.deepEqual(result, { state: "available", excerpt: expected, truncated: length > 600 });
  });
}

test("Dropped command bytes mark historical output without redaction context unavailable", () => {
  assert.deepEqual(commandExcerpt("One failed check.", 0), {
    state: "available", excerpt: "One failed check.", truncated: false,
  });
  assert.deepEqual(commandExcerpt("One failed check.", 8), {
    state: "unavailable", excerpt: null, truncated: true,
  });
  assert.deepEqual(commandExcerpt("", 0), { state: "empty", excerpt: null, truncated: false });
  assert.deepEqual(commandExcerpt("", 8), { state: "unavailable", excerpt: null, truncated: true });
});

test("A credential at the leading cut of a command tail is omitted before redaction", () => {
  const droppedPrefix = "token=";
  const fixtureValue = "fixture-command-credential";
  const output = `${droppedPrefix}${fixtureValue}\r\nAssertion failed at /Users/operator/build`;
  const retained = output.slice(droppedPrefix.length);
  assert.deepEqual(commandExcerpt(retained, droppedPrefix.length), {
    state: "unavailable", excerpt: null, truncated: true,
  });
  assert.deepEqual(commandExcerpt(fixtureValue, droppedPrefix.length), {
    state: "unavailable", excerpt: null, truncated: true,
  });
});

test("Truncation inside a multiline block uses a retained prefix or withholds the excerpt", () => {
  const diagnostic = "Assertion failed at /Users/operator/build";
  for (const header of ["-----BEGIN PRIVATE KEY-----", "Environment:"]) {
    const prefix = `${diagnostic}\n${header}\n`;
    const tail = "fixture-sensitive-fragment-one\nfixture-sensitive-fragment-two";
    const stream = prefix + tail;
    assert.deepEqual(commandExcerpt(tail, prefix.length), {
      state: "unavailable", excerpt: null, truncated: true,
    }, header);

    const detail = stopped();
    const artifact = {
      id: "check-stdout", kind: "stdout" as const, availability: "retained" as const,
      captureState: "complete" as const, retainedBytes: stream.length, observedBytes: stream.length,
      droppedBytes: 0, sha256: null, unavailableReason: null,
    };
    detail.attempts = [attempt(LADDER_NODE.test, { verdict: null, commandArtifacts: [artifact], output: {
      status: "failed", slot: "test", command: ["npm", "test"], exitCode: 1,
      output: tail, truncatedBytes: prefix.length, note: "Assertions failed.",
    } })];
    const ledger = projectInboxStageLedger({
      readCommandOutput({ cursor }, audience) {
        assert.equal(cursor, undefined, "read from the start of the artifact");
        assert.equal(audience, "session");
        return { artifact, text: stream, nextCursor: null };
      },
    }, detail, "session");
    const member = ledger?.stages[0]?.members.find(({ nodeId }) => nodeId === LADDER_NODE.test);
    assert.deepEqual(member?.failure?.evidence, {
      state: "available", excerpt: "Assertion failed at [path]\n[redacted]", truncated: true,
    }, header);
  }
});

test("Ledger shows an adverse judge verdict independently of a sibling execution error", () => {
  const detail = stopped();
  const judged = detail.attempts.find(({ nodeId }) => nodeId === LADDER_NODE.evidence)!;
  const peer = detail.attempts.find(({ nodeId }) => nodeId === LADDER_NODE.docs)!;
  Object.assign(peer, { state: "error", verdict: null, error: "Provider lost its connection" });
  const failures = ledgerOf(detail).stages.flatMap(({ members }) => members)
    .filter(({ failure }) => failure);
  assert.deepEqual(failures.map(({ nodeId, failure }) => [nodeId, failure?.reason, failure?.verdict]), [
    [judged.nodeId, "judge_finding", "fail"], [peer.nodeId, "execution_error", null],
  ]);
  assert.equal(failures[0]?.failure?.nextStep, "Render the away state");
});

test("The ledger highlights the recorded stop ahead of another stage with a failing member", () => {
  const detail = stopped();
  const command = detail.attempts.find(({ nodeId }) => nodeId === LADDER_NODE.typecheck)!;
  Object.assign(command, { state: "error", verdict: null, error: "Command could not start" });
  detail.run.status = "blocked";
  detail.run.currentPhase = "judge_repair_limit";
  detail.run.gateState = { nodeId: LADDER_NODE.evidence, persona: "Test Evidence Auditor", maxRounds: 2 };

  assert.equal(workflowStageProgress(detail)?.current, 0);
  const ledger = ledgerOf(detail);
  assert.equal(ledger.progress?.current, 2);
  assert.equal(ledger.stages[2]?.members.find(({ nodeId }) => nodeId === LADDER_NODE.evidence)?.failure?.attribution, "recorded");
});

test("Ledger never attributes earlier failures to the latest submission and handles graphless history", () => {
  const detail = stopped();
  detail.submissions.push(submission({ id: "new", round: 3 }));
  assert.equal(ledgerOf(detail).stages.flatMap(({ members }) => members).some((member) => member.failure), false);
  detail.version = null;
  detail.attempts.push(attempt(LADDER_NODE.test, { submissionId: "new", state: "error", error: "Execution refused", verdict: null }));
  const ledger = ledgerOf(detail);
  assert.equal(ledger.progress, null);
  assert.equal(ledger.unplaced.length, 1);
  assert.equal(ledger.unplaced[0]?.failure?.description, "Execution refused");
  detail.run.status = "blocked";
  detail.run.currentPhase = "command_action_required";
  detail.run.gateState = { nodeId: LADDER_NODE.test, attempts: 1, error: "Prior failure", failedAttemptId: "old-attempt" };
  assert.equal(ledgerOf(detail).unplaced[0]?.failure?.attribution, "current_attempt");
});

test("Graphless evidence uses the recorded session action's lifecycle labels", () => {
  const detail = stopped(v19Detail());
  const action = detail.version?.graph.nodes.find(node => node.kind === "session_action");
  assert.ok(action && "action" in action);
  detail.version = null;
  const recorded = attempt(action.id, { sessionAction: action.action, verdict: null });
  detail.attempts = [recorded];
  assert.equal(ledgerOf(detail).unplaced[0]?.status, "Complete");
  detail.attempts = [{ ...recorded, state: "error", error: "Could not reach the session" }];
  const failed = ledgerOf(detail).unplaced[0];
  assert.equal(failed?.status, "Could not run");
  assert.equal(failed?.failure?.reason, "execution_error");
});

test("Ledger reports carried passes by their source round and keeps skip provenance", () => {
  const detail = stopped(continuation(STAGE_THREE, (id) => id === LADDER_NODE.typecheck
    ? { output: { status: "skipped", slot: "typecheck", command: null, exitCode: null, output: "", truncatedBytes: 0, note: "none configured" } }
    : {}));
  const members = ledgerOf(detail).stages.flatMap(({ members }) => members);
  assert.match(members.find(({ nodeId }) => nodeId === LADDER_NODE.test)?.carriedFrom ?? "", /Round 3/);
  assert.match(members.find(({ nodeId }) => nodeId === LADDER_NODE.typecheck)?.skipReason ?? "", /configures nothing/);
});

test("Only the artifact reader can expose a retained reference, scoped to the run, attempt and audience", () => {
  const detail = stopped();
  const base = { kind: "stdout" as const, retainedBytes: 100, observedBytes: 100, droppedBytes: 0,
    sha256: null, captureState: "complete" as const, availability: "retained" as const, unavailableReason: null };
  const checked = attempt(LADDER_NODE.typecheck, { state: "error", verdict: null, error: "Execution refused",
    commandArtifacts: ["allowed", "empty", "corrupt", "stale", "restricted", "missing"].map(id => ({ id, ...base })) });
  detail.attempts = [checked];
  const ledger = projectInboxStageLedger({
    readCommandOutput(input, audience) {
      assert.equal(audience, "session");
      assert.equal(input.runId, detail.run.id);
      assert.equal(input.attemptId, checked.id);
      if (input.artifactId === "corrupt") throw new CommandArtifactReadError("command_output_encoding", "", 409);
      if (input.artifactId === "stale") throw new CommandArtifactReadError("command_output_pruned", "", 410);
      if (input.artifactId === "restricted") throw new CommandArtifactReadError("command_output_operator_only", "", 409);
      if (input.artifactId === "missing") return null;
      const empty = input.artifactId === "empty";
      return { artifact: { ...base, id: input.artifactId, retainedBytes: empty ? 0 : 100 },
        text: empty ? "" : `Assertion at /Users/operator/build
export API_KEY=secret-fixture
extra partial`,
        nextCursor: empty ? null : "continuation" };
    },
  }, detail, "session");
  const failure = ledger?.stages[0]?.members[0]?.failure;
  assert.deepEqual(failure?.artifacts.map(({ state, id }) => [state, id]), [
    ["available", "allowed"], ["empty", null], ["corrupt", null], ["stale", null],
    ["unavailable", null], ["unavailable", null],
  ]);
  assert.match(failure?.evidence.excerpt ?? "", /Assertion at \[path\]/);
  assert.doesNotMatch(failure?.evidence.excerpt ?? "", /secret-fixture|extra partial/);
  assert.equal(failure?.evidence.truncated, true);
});

for (const { name, captureState, droppedBytes, truncated } of [
  { name: "a complete capture", captureState: "complete", droppedBytes: 0, truncated: false },
  { name: "a partial capture with no dropped bytes", captureState: "partial", droppedBytes: 0, truncated: true },
  { name: "dropped bytes in a complete capture", captureState: "complete", droppedBytes: 8, truncated: true },
] as const) {
  test(`Ledger reports the expected truncation for ${name} even when the retained artifact is empty`, () => {
    const detail = stopped();
    for (const text of ["Assertion at /Users/operator/build", ""]) {
      const artifact = {
        id: "check-output", kind: "stdout" as const, retainedBytes: text.length,
        observedBytes: text.length + droppedBytes, droppedBytes, sha256: null,
        captureState, availability: "retained" as const, unavailableReason: null,
      };
      const checked = attempt(LADDER_NODE.typecheck, {
        state: "error", verdict: null, error: "Execution refused", commandArtifacts: [artifact],
      });
      detail.attempts = [checked];
      const ledger = projectInboxStageLedger({
        readCommandOutput: () => ({ artifact, text, nextCursor: null }),
      }, detail, "operator");

      const member = ledger?.stages[0]?.members.find(({ nodeId }) => nodeId === checked.nodeId);
      assert.ok(member?.failure);
      assert.deepEqual(member.failure.evidence, { state: "available", excerpt: text ? "Assertion at [path]" : "Execution refused", truncated });
      assert.deepEqual(member.failure.artifacts, [{ kind: "stdout", state: text ? "available" : "empty", id: text ? artifact.id : null }]);
    }
  });
}

test("Complete stdout supplies the excerpt while partial stderr still marks the evidence truncated", () => {
  const detail = stopped();
  const stdout = "Assertion failed at /Users/operator/build";
  const stderr = "Additional assertion context";
  const capture = { availability: "retained" as const, droppedBytes: 0, sha256: null, unavailableReason: null };
  const artifacts = [
    { ...capture, id: "check-stdout", kind: "stdout" as const, retainedBytes: stdout.length, observedBytes: stdout.length, captureState: "complete" as const },
    { ...capture, id: "check-stderr", kind: "stderr" as const, retainedBytes: stderr.length, observedBytes: stderr.length, captureState: "partial" as const },
  ];
  const checked = attempt(LADDER_NODE.typecheck, {
    state: "error", verdict: null, error: "Execution refused", commandArtifacts: artifacts,
  });
  detail.attempts = [checked];
  const ledger = projectInboxStageLedger({
    readCommandOutput({ artifactId }) {
      const artifact = artifacts.find(({ id }) => id === artifactId);
      assert.ok(artifact);
      return { artifact, text: artifact.kind === "stdout" ? stdout : stderr, nextCursor: null };
    },
  }, detail, "operator");

  const member = ledger?.stages[0]?.members.find(({ nodeId }) => nodeId === checked.nodeId);
  assert.ok(member?.failure);
  assert.deepEqual(member.failure.evidence, { state: "available", excerpt: "Assertion failed at [path]", truncated: true });
  assert.deepEqual(member.failure.artifacts, [
    { kind: "stdout", state: "available", id: "check-stdout" },
    { kind: "stderr", state: "available", id: "check-stderr" },
  ]);
});

test("An artifact without a complete line preserves its reference and leaves other evidence readable", () => {
  const detail = stopped();
  const metadata = { availability: "retained" as const, captureState: "complete" as const,
    retainedBytes: 5000, observedBytes: 5000, droppedBytes: 0, sha256: null, unavailableReason: null };
  const stdout = { ...metadata, id: "stdout", kind: "stdout" as const };
  const stderr = { ...metadata, id: "stderr", kind: "stderr" as const };
  const checked = attempt(LADDER_NODE.typecheck, {
    state: "error", verdict: null, error: "Execution refused", commandArtifacts: [stdout, stderr],
  });
  detail.attempts = [checked];
  const failure = (withStderr: boolean) => projectInboxStageLedger({
    readCommandOutput({ artifactId }) {
      if (artifactId === stdout.id) return { artifact: stdout, text: "x".repeat(4096), nextCursor: "more" };
      return withStderr ? { artifact: stderr, text: "Check failed here", nextCursor: null } : null;
    },
  }, detail, "operator")?.stages[0]?.members.find(({ nodeId }) => nodeId === checked.nodeId)?.failure;
  assert.deepEqual(failure(true)?.evidence, { state: "available", excerpt: "Check failed here", truncated: true });
  assert.deepEqual(failure(false)?.evidence, { state: "available", excerpt: "Execution refused", truncated: true });
  assert.deepEqual(failure(true)?.artifacts[0], { kind: "stdout", id: stdout.id, state: "available" });
});

test("Stage evidence normalizes directional formatting before matching sensitive headers", () => {
  assert.equal(redactStageEvidence("Build stopped\nsys\u202atem prompt:\nfixture-sensitive-row"), "Build stopped\n[redacted]");
});

test("Stage evidence preserves carriage-return line boundaries for prompt redaction", () => {
  const expected = "Build stopped\n[redacted]";
  assert.equal(redactStageEvidence("Build stopped\rsystem prompt:\rfixture-prompt-body"), expected);
  assert.equal(redactStageEvidence("Build stopped\r\nsystem prompt:\r\nfixture-prompt-body"), expected);
});

function inspectorDetail(inspectorAttempt: Partial<ReturnType<typeof attempt>>, slot: "inspector" | "coderabbit" = "inspector") {
  const detail = stopped(ladderDetail("changes"));
  const inspectorNodeId = "30000000-0000-4000-8000-000000000901";
  const session = detail.version!.graph.nodes.find((node) => node.kind === "session")!;
  const end = detail.version!.graph.nodes.find((node) => node.kind === "end")!;
  detail.version = {
    ...detail.version!,
    graph: {
      nodes: [
        session,
        { id: inspectorNodeId, kind: "check", slot, position: { x: 200, y: 0 } },
        end,
      ],
      edges: [
        { id: "e-submit", source: session.id, sourcePort: "submitted", target: inspectorNodeId, targetPort: "activate" },
        { id: "e-pass", source: inspectorNodeId, sourcePort: "pass", target: end.id, targetPort: "terminal" },
        { id: "e-fail", source: inspectorNodeId, sourcePort: "fail", target: session.id, targetPort: "return_for_changes" },
      ] as never,
    },
  };
  detail.attempts = [attempt(inspectorNodeId, { persona: null, ...inspectorAttempt })];
  return detail;
}

test("Walk and stage ledger report Local Inspector blocking findings and evidence requests as Changes requested", () => {
  for (const scenario of [
    {
      name: "blocking findings",
      note: "Local Inspector found issues at major severity or above.",
      localStatus: "failed" as const,
      findingCount: 1,
      title: "Repair the blocking Local Inspector findings",
      rationale: "src/app.ts:42 major: Missing null check.",
    },
    {
      name: "needs more evidence",
      note: "Local Inspector needs more evidence from the implementing session.",
      localStatus: "blocked" as const,
      findingCount: 0,
      title: "Provide the evidence Local Inspector needs",
      rationale: "Show the compatibility test for dynamic callers.",
    },
  ]) {
    const detail = inspectorDetail({
      state: "completed",
      verdict: {
        verdict: "fail",
        summary: scenario.note,
        confidence: 1,
        requestedChanges: [{
          title: scenario.title,
          rationale: scenario.rationale,
          evidence: [{ kind: "check", path: "att-inspector", quote: scenario.rationale }],
        }],
      },
      output: {
        slot: "inspector",
        status: "failed",
        command: null,
        exitCode: null,
        output: scenario.rationale,
        truncatedBytes: 0,
        artifacts: [],
        timeoutMs: 1_200_000,
        note: scenario.note,
        localInspector: {
          status: scenario.localStatus,
          blockingSeverity: "major",
          findingCount: scenario.findingCount,
          publicationTree: "a".repeat(40),
          baseRef: "refs/remotes/origin/main",
          mergeBase: "b".repeat(40),
        },
      },
    });
    const walk = walkWorkflowStages(detail);
    assert.equal(walk?.stages?.[0]?.status.label, "Changes requested", scenario.name);
    assert.equal(walk?.stages?.[0]?.status.changesRequested, true, scenario.name);
    assert.equal(walk?.stages?.[0]?.members[0]?.status.label, "Changes requested", scenario.name);

    const ledger = ledgerOf(detail);
    assert.equal(ledger.stages[0]?.status, "Changes requested", scenario.name);
    assert.equal(ledger.stages[0]?.members[0]?.status, "Changes requested", scenario.name);
    assert.equal(ledger.stages[0]?.members[0]?.failure?.reason, "judge_finding", scenario.name);
    assert.equal(ledger.stages[0]?.members[0]?.failure?.nextStep, scenario.title, scenario.name);
  }
});

test("Walk and stage ledger keep genuine Local Inspector errors as failures", () => {
  const detail = inspectorDetail({
    state: "error",
    verdict: null,
    error: "Local Inspector requires permission to read the submitted worktree.",
    output: {
      localInspector: {
        status: "blocked",
        blockingSeverity: "major",
        findingCount: 0,
        publicationTree: null,
        baseRef: null,
        mergeBase: null,
      },
    },
  });
  detail.run.status = "blocked";
  detail.run.currentPhase = "command_action_required";
  detail.run.gateState = {
    nodeId: detail.attempts[0]!.nodeId,
    attempts: detail.attempts[0]!.attempt,
    error: detail.attempts[0]!.error,
    failedAttemptId: detail.attempts[0]!.id,
  };
  const walk = walkWorkflowStages(detail);
  assert.equal(walk?.stages?.[0]?.status.label, "Failed");
  assert.equal(walk?.stages?.[0]?.status.changesRequested, undefined);
  assert.equal(walk?.stages?.[0]?.members[0]?.status.label, "Command failed to run");

  const ledger = ledgerOf(detail);
  assert.equal(ledger.stages[0]?.status, "Blocked");
  assert.equal(ledger.stages[0]?.members[0]?.status, "Action required");
  assert.equal(ledger.stages[0]?.members[0]?.failure?.reason, "command_action_required");
});

test("Stage ledger marks change-request-only Persona stages as Changes requested and mixed stages with errors as Blocked", () => {
  const changesOnly = stopped(ladderDetail("changes"));
  assert.equal(ledgerOf(changesOnly).stages[2]?.status, "Changes requested");

  const mixed = stopped(ladderDetail("changes"));
  const peer = mixed.attempts.find(({ nodeId }) => nodeId === LADDER_NODE.docs)!;
  Object.assign(peer, { state: "error", verdict: null, error: "Provider lost its connection" });
  assert.equal(ledgerOf(mixed).stages[2]?.status, "Blocked");
});

test("a recorded CodeRabbit change request folds like a judge, and a failed command wins a mixed stage", () => {
  const output = {
    slot: "coderabbit",
    status: "failed",
    command: ["coderabbit", "review"],
    exitCode: 2,
    output: "",
    truncatedBytes: 0,
    note: "One verified blocking finding.",
  };
  const detail = inspectorDetail({
    state: "completed",
    verdict: {
      verdict: "fail", confidence: 1, summary: output.note,
      requestedChanges: [{ title: "Verify the finding", rationale: output.note, evidence: [{ kind: "check", path: "att-review", quote: output.note }] }],
    },
    output: { ...output, changesRequested: true },
  }, "coderabbit");
  const stage = walkWorkflowStages(detail)?.stages?.[0];
  assert.ok(stage);
  assert.equal(stage.status.label, "Changes requested");
  const check = stage.members[0]!.status;
  assert.deepEqual(check, reviewerStatus("fail"));
  assert.equal(stageStatus([check, reviewerStatus("fail")]).label, "Changes requested");
  assert.equal(stageStatus([check, { label: "Failed", tone: "failed" }]).label, "Failed");
  assert.equal(ledgerOf(detail).stages[0]?.status, "Changes requested");
  assert.equal(ledgerOf(detail).stages[0]?.members[0]?.failure?.reason, "judge_finding");

  detail.attempts[0]!.output = output;
  assert.equal(walkWorkflowStages(detail)?.stages?.[0]?.status.label, "Failed");
  assert.equal(ledgerOf(detail).stages[0]?.status, "Blocked");
});

test("a CodeRabbit execution error keeps its cause and folds to Failed in the Inbox", () => {
  const error = "Error: CodeRabbit reported a rate limit. Open Settings > Setup.";
  const detail = inspectorDetail({
    state: "error", verdict: null, error, output: { codeRabbitExecutionError: true, review: { status: "incomplete" } },
  }, "coderabbit");
  detail.run.status = "blocked";
  detail.run.currentPhase = "command_action_required";
  detail.run.gateState = {
    nodeId: detail.attempts[0]!.nodeId,
    attempts: detail.attempts[0]!.attempt,
    error,
    failedAttemptId: detail.attempts[0]!.id,
  };
  const stage = ledgerOf(detail).stages[0];
  assert.equal(stage?.status, "Failed");
  assert.equal(stage.members[0]?.status, "Command failed to run");
  assert.equal(stage.members[0]?.failure?.reason, "command_action_required");
  assert.equal(stage.members[0]?.failure?.description, error);

  detail.attempts[0]!.output = { review: { status: "incomplete" } };
  const historical = ledgerOf(detail).stages[0];
  assert.equal(historical?.status, "Blocked");
  assert.equal(historical.members[0]?.status, "Action required");
  assert.equal(historical.members[0]?.failure?.description, error);
});
