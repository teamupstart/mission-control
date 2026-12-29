import { execFileSync } from "node:child_process";
import { on } from "node:events";
import { deferred } from "./helpers/deferred.ts";
/**
 * The Command run budget, driven through the ENGINE rather than through `runCheck` alone.
 *
 * `test/workflow-check-node.test.ts` already pins the decision at the unit boundary, where
 * `runsSpent` is a number a test hands in. That leaves the part an operator actually feels
 * unproved: whether the count the engine computes from the durable attempt rows agrees with
 * it round after round. The budget is spent by rows written in EARLIER submissions of the
 * same run, so nothing short of a second round can say whether the count is right - a unit
 * test asserting "1 is spent when the cap is 1" would pass just as happily against an engine
 * that recounted from zero on every round, which is the defect this file exists to catch.
 *
 * Every case fakes the execution seam (`checkDeps.execute`) and asserts the CALL LOG, because
 * "the command did not run" is the whole feature; a status assertion alone would pass against
 * an engine that ran the suite and then labelled the result `budget_spent`.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { LlmRunner, LlmRunnerId } from "../src/shared/llm.ts";
import type {
  PersonaExecutionView,
  PublishedWorkflowGraph,
  WorkflowCheckSlot,
  WorkflowCommandView,
  WorkflowContextSnapshot,
  WorkflowJudgeRepairPolicy,
} from "../src/shared/workflow.ts";
import { emptyWorkflowCommandView } from "../src/shared/workflow.ts";
import { workflowRunAttention } from "../src/shared/workflow-attention.ts";
import { workflowStageLedger } from "../src/shared/workflow-stage-status.ts";
import { gitIn, seedGitHistory } from "./helpers/git-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-check-run-budget-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { WorkflowEngine, personaCheckEvidence } = await import("../src/server/workflows/engine.ts");
const { createCheckScheduler } = await import("../src/server/workflows/checks.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { readWorkflowContextRaw } = await import("../src/server/workflows/context.ts");
const { noteKeyFor } = await import("../src/server/registry.ts");
const { CheckLeaseManager, CheckLeaseStore } = await import("../src/server/workflows/check-lease.ts");
const { CheckRuntime } = await import("../src/server/workflows/check-runtime.ts");
const { checkRuntimeSupport } = await import("../src/server/workflows/check-identity.ts");
const { verifyPinnedBase } = await import("../src/server/dispatcher.ts");
const { getWorktreesConfig, setWorktreesConfig } = await import("../src/server/worktrees/config.ts");

/** Session → p1 (Persona) and gate (Check) → Join → End, with the usual repair route back. */
const budgetGraph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    {
      id: "p1",
      kind: "persona",
      persona: {
        sourcePersonaId: "p1",
        sourceRevision: 1,
        name: "Reviewer",
        description: "",
        guidanceMarkdown: "REVIEW",
        runner: "claude",
        model: "fake-model",
      },
      position: { x: 200, y: 0 },
    },
    { id: "gate", kind: "check", slot: "test", position: { x: 200, y: 200 } },
    { id: "join", kind: "all_pass", position: { x: 450, y: 100 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 700, y: 0 } },
  ],
  edges: [
    { id: "s-p1", source: "session", sourcePort: "submitted", target: "p1", targetPort: "activate" },
    { id: "s-gate", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
    { id: "p1-pass", source: "p1", sourcePort: "pass", target: "join", targetPort: "result" },
    { id: "p1-fail", source: "p1", sourcePort: "fail", target: "join", targetPort: "result" },
    { id: "gate-pass", source: "gate", sourcePort: "pass", target: "join", targetPort: "result" },
    { id: "gate-fail", source: "gate", sourcePort: "fail", target: "join", targetPort: "result" },
    { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

const context: WorkflowContextSnapshot = {
  primaryGoal: { rawPrompt: "REPAIR THE THING", refined: null, sourceNoteKey: "note-1" },
  humanDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "abc",
    diffFingerprint: "diff",
    diff: "patch",
    diffTruncated: false,
    workingTreeDirty: false,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: null,
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
  },
  compaction: { status: "fallback", runner: null, model: null, error: null },
};

/**
 * The same graph with a SECOND check node on the same slot, both activated by the Session.
 *
 * The shape an operator reaches by gating on the test suite in two stages, and the one that
 * proves the budget belongs to the Command rather than to whichever node asked first: with a
 * limit of one, these two share a single execution inside one round.
 */
const twoGateGraph: PublishedWorkflowGraph = {
  nodes: [
    ...budgetGraph.nodes,
    { id: "gate2", kind: "check", slot: "test", position: { x: 200, y: 320 } },
  ],
  edges: [
    ...budgetGraph.edges,
    { id: "s-gate2", source: "session", sourcePort: "submitted", target: "gate2", targetPort: "activate" },
    { id: "gate2-pass", source: "gate2", sourcePort: "pass", target: "join", targetPort: "result" },
    { id: "gate2-fail", source: "gate2", sourcePort: "fail", target: "join", targetPort: "result" },
  ],
};

function seedVersion(id: string, graph: PublishedWorkflowGraph = budgetGraph): void {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`workflow-${id}`, `Review ${id}`, `review-${id}`, defaults, `version-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`version-${id}`, `workflow-${id}`, JSON.stringify(graph), defaults);
}

/** A run parked at its first submission, ready for the engine to activate. */
function seedSubmission(
  id: string,
  maxRepairRounds = 5,
  graph: PublishedWorkflowGraph = budgetGraph,
  judgeRepairPolicy?: WorkflowJudgeRepairPolicy,
): InstanceType<typeof WorkflowStore> {
  seedVersion(id, graph);
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: `binding-${id}`,
    workflowVersionId: `version-${id}`,
    noteKey: `note-${id}`,
    sessionId: `session-${id}`,
    sessionAgent: "claude",
    sessionName: id,
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds,
    judgeRepairPolicy,
    now: 1,
  });
  store.createInitialSubmission(
    { id: `run-${id}`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: `manual:${id}:request`, now: 2 },
    {
      id: `submission-${id}`,
      triggerSource: "manual",
      triggerKey: `manual:${id}:request`,
      context: {},
      evidence: {},
      now: 2,
    },
  );
  store.updateSubmissionCapture(`submission-${id}`, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: `fingerprint-${id}`,
    status: "running",
  }, 3);
  return store;
}

/** The next round of an already-running run, produced by the writer production uses. */
function repairRound(
  store: InstanceType<typeof WorkflowStore>,
  id: string,
  round: number,
  now = 10 * round,
): string {
  const submissionId = `submission-${id}-r${round}`;
  store.createRepairSubmission({
    id: submissionId,
    runId: `run-${id}`,
    round,
    triggerSource: "manual",
    triggerKey: `manual:${id}:round-${round}`,
    context: {},
    evidence: {},
    now,
  });
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: `fingerprint-${id}-r${round}`,
    status: "running",
  }, now + 1);
  return submissionId;
}

/**
 * A reviewer whose verdict the test chooses per call, so a round can be made to fail and
 * park the run without the Check ever being the reason it did.
 */
const scriptedRunner = (verdicts: () => "pass" | "fail") => (id: LlmRunnerId): LlmRunner => ({
  id,
  label: id,
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    return verdicts() === "pass"
      ? JSON.stringify({
          verdict: "pass",
          summary: "Approved",
          approvalDetails: { reason: "Intent is met", evidence: [] },
          confidence: 0.9,
        })
      : JSON.stringify({
          verdict: "fail",
          summary: "Needs repair",
          requestedChanges: [{
            basis: "substantive",
            title: "Fix it",
            rationale: "Intent is not met",
            evidence: [{ kind: "goal", quote: "REPAIR THE THING" }],
          }],
          confidence: 0.8,
        });
  },
});

const passingExecution = (snapshot: { runner: LlmRunnerId | null; model: string | null }): PersonaExecutionView => ({
  runner: { id: snapshot.runner ?? "claude", source: "config", unknown: null },
  model: { id: snapshot.model ?? "fake-model", source: "config" },
});

const checkPolicy = () => ({
  liveEnabled: false,
  repoAllowlist: ["/repo"],
  kindWorkflowDefaults: { ship: null },
  retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
  checksEnabled: true,
  skipPassedJudges: true,
  autoTrustRepos: false,
  checkConcurrency: 2,
});

/** The catalog reader the engine injects, over one configured `test` Command. */
const catalogFor = (maxRuns: number) => (slot: WorkflowCheckSlot): WorkflowCommandView => ({
  ...emptyWorkflowCommandView(slot),
  maxRuns,
  overrides: slot === "test" ? [{ repoRoot: "/repo", command: ["npm", "test"] }] : [],
});

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for workflow engine");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The gate's raw outcome for one submission, which is what run detail reads back. */
function gateOutcome(
  store: InstanceType<typeof WorkflowStore>,
  submissionId: string,
  nodeId = "gate",
): Record<string, unknown> {
  const attempt = store.latestAttemptForNode(submissionId, nodeId);
  assert.ok(attempt?.output, `no ${nodeId} outcome in ${submissionId}`);
  return attempt.output as Record<string, unknown>;
}

test("the default budget of one runs the command in round 1 and records budget_spent in round 2", async () => {
  const store = seedSubmission("default");
  const commands: string[][] = [];
  let round = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    // Round one fails so the run parks and a second round exists at all; round two passes so
    // the assertion below is about a graph that ADVANCED past a gate that never ran.
    runnerFor: scriptedRunner(() => (++round === 1 ? "fail" : "pass")),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      execute: async (input: { command: string[] }) => {
        commands.push(input.command);
        return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-default");
  await waitFor(() => store.getRun("run-default")?.status === "waiting_for_session");
  assert.deepEqual(commands, [["npm", "test"]]);
  assert.equal(gateOutcome(store, "submission-default").status, "passed");

  const second = repairRound(store, "default", 2);
  engine.activateSubmission(second);
  await waitFor(() => store.getRun("run-default")?.status === "completed");
  await engine.stop();

  // The executor was never asked a second time. This is the assertion the feature is for.
  assert.deepEqual(commands, [["npm", "test"]]);
  const outcome = gateOutcome(store, second);
  assert.equal(outcome.status, "budget_spent");
  assert.equal(outcome.exitCode, null);
  // The argv it declined to spend time on is retained, so an operator can see what the cap
  // stopped rather than only that something was stopped.
  assert.deepEqual(outcome.command, ["npm", "test"]);
  assert.match(String(outcome.note), /already ran/);
  // And the graph advanced: a pass receipt on the gate edge, and the run reached its End.
  const attempt = store.listAttempts(second).find((item) => item.nodeId === "gate")!;
  assert.equal(attempt.state, "completed");
  assert.equal((attempt.verdict as Record<string, unknown>).verdict, "pass");
  assert.equal(
    store.listReceipts(second).filter((receipt) => receipt.edgeId === "gate-pass").length,
    1,
  );
  assert.equal(store.getRun("run-default")?.currentPhase, "complete");
});

test("a reattached review executes an exhausted check again on the same tree", async t => {
  const store = seedSubmission("reattach");
  let executions = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: scriptedRunner(() => "fail"), resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(), workflowCommand: catalogFor(1),
    checkDeps: () => ({ execute: async () => {
      executions++;
      return { kind: "exited" as const, exitCode: 0, output: "OK", truncatedBytes: 0 };
    } }),
  });
  engine.start();
  t.after(() => engine.stop());
  engine.activateSubmission("submission-reattach");
  await waitFor(() => store.getRun("run-reattach")?.status === "waiting_for_session");
  assert.equal(store.checkRunsSpent("run-reattach", "test", null), 1);
  const binding = store.getBinding("binding-reattach")!;
  assert.ok(store.reattachBinding(binding.id, { ...binding, sessionId: binding.sessionId! }));
  assert.equal(store.checkRunsSpent("run-reattach", "test", null), 0);
  assert.deepEqual(store.listCheckAttemptsWithExecutionClaim("run-reattach", "gate", "test"), []);
  const next = repairRound(store, "reattach", 2);
  engine.activateSubmission(next);
  await waitFor(() => store.getRun("run-reattach")?.status === "waiting_for_session");
  assert.equal(executions, 2);
  assert.equal(gateOutcome(store, next).status, "passed");
});

test("disabled checks bypass occupied capacity before scheduling, in the queue and during backoff", async () => {
  const store = seedSubmission("early");
  const scheduler = createCheckScheduler(1);
  const slot = await occupyCheckSlot(scheduler);
  let executions = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    checkSchedule: scheduler, runnerFor: scriptedRunner(() => "pass"), resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(), workflowCommand: catalogFor(1),
    checkDeps: () => ({ execute: async () => { executions++; throw new Error("unexpected execution"); } }),
  });
  store.setRunDisabledNodes("run-early", ["gate"]);
  engine.start();
  try {
    engine.activateSubmission("submission-early");
    await waitFor(() => store.getRun("run-early")?.status === "completed", 1000);
    for (const id of ["queued", "backoff"]) {
      seedSubmission(id);
      if (id === "backoff") store.insertAttempt({
        id, submissionId: "submission-backoff", nodeId: "gate", attempt: 1, state: "retry_wait",
        retryAt: Date.now() + 60_000, persona: null, inputFingerprint: id, now: Date.now(),
      });
      engine.activateSubmission("submission-" + id);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(scheduler.snapshot().depth, id === "queued" ? 1 : 0);
      store.setRunDisabledNodes("run-" + id, ["gate"]);
      engine.wake();
      await waitFor(() => store.getRun("run-" + id)?.status === "completed", 1000);
      assert.equal(scheduler.snapshot().depth, 0);
    }
    for (const id of ["early", "queued", "backoff"]) {
      const gate = store.latestAttemptForNode("submission-" + id, "gate");
      assert.deepEqual(gate?.output, { outcome: "pass", disabled: true });
      assert.equal(store.listEvents("run-" + id).filter(e => e.kind === "disabled_node_auto_passed").length, 1);
    }
  } finally {
    slot.release();
    await slot.done;
    await engine.stop();
  }
  assert.equal(executions, 0);
});

test("disabling a running check preserves the actual command outcome", async () => {
  const store = seedSubmission("already-running");
  const hold = deferred();
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: scriptedRunner(() => "pass"), resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(), workflowCommand: catalogFor(1),
    checkDeps: () => ({ execute: async () => {
      await hold.promise;
      return { kind: "exited", exitCode: 0, output: "actual result", truncatedBytes: 0 };
    } }),
  });
  engine.start();
  try {
    const submissionId = "submission-already-running";
    engine.activateSubmission(submissionId);
    await waitFor(() => store.latestAttemptForNode(submissionId, "gate")?.state === "running");
    store.setRunDisabledNodes("run-already-running", ["gate"]);
    engine.wake();
    hold.resolve();
    await waitFor(() => store.getRun("run-already-running")?.status === "completed");
    assert.equal(gateOutcome(store, submissionId).status, "passed");
    assert.ok(!store.listEvents("run-already-running").some(event => event.kind === "disabled_node_auto_passed"));
  } finally {
    hold.resolve();
    await engine.stop();
  }
});

test("a repair-round gate with a spent budget bypasses occupied command capacity", async () => {
  // The dashboard symptom this pins: a repair round showed test as Queued behind unrelated
  // Commands for several minutes, then changed to budget_spent without ever executing. Once
  // an earlier round has spent this Command's allowance, no scarce execution slot is needed
  // to decide the next gate, so an occupied slot must not delay the graph.
  const store = seedSubmission("occupied");
  const checkSchedule = createCheckScheduler(1);
  let round = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    checkSchedule,
    runnerFor: scriptedRunner(() => (++round === 1 ? "fail" : "pass")),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      checkoutSubpath: async () => null,
      execute: async () => ({
        kind: "exited" as const,
        exitCode: 0,
        output: "42 passing\n",
        truncatedBytes: 0,
      }),
    }),
  });
  engine.start();
  engine.activateSubmission("submission-occupied");
  await waitFor(() => store.getRun("run-occupied")?.status === "waiting_for_session");

  let releaseCapacity!: () => void;
  let markOccupied!: () => void;
  const capacityReleased = new Promise<void>((resolve) => {
    releaseCapacity = resolve;
  });
  const capacityOccupied = new Promise<void>((resolve) => {
    markOccupied = resolve;
  });
  const occupant = checkSchedule(async () => {
    markOccupied();
    await capacityReleased;
  });
  await capacityOccupied;

  const second = repairRound(store, "occupied", 2);
  try {
    engine.activateSubmission(second);
    // The immediate Persona is a deterministic event-loop boundary: by the time it settles,
    // an ungated budget decision has had every microtask it needs. The old behavior leaves
    // only the Check queued here until capacity is released below.
    await waitFor(() => store.listAttempts(second).some((item) =>
      item.nodeId === "p1" && item.state === "completed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      store.listAttempts(second).find((item) => item.nodeId === "gate")?.state,
      "completed",
    );
    assert.equal(gateOutcome(store, second).status, "budget_spent");
  } finally {
    releaseCapacity();
    await occupant;
    await engine.stop();
  }
});

test("a budget of two runs the command in both rounds", async () => {
  const store = seedSubmission("two");
  const commands: string[][] = [];
  let round = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => (++round === 1 ? "fail" : "pass")),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(2),
    checkDeps: () => ({
      execute: async (input: { command: string[] }) => {
        commands.push(input.command);
        return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-two");
  await waitFor(() => store.getRun("run-two")?.status === "waiting_for_session");

  const second = repairRound(store, "two", 2);
  engine.activateSubmission(second);
  await waitFor(() => store.getRun("run-two")?.status === "completed");
  await engine.stop();

  assert.equal(commands.length, 2, "a cap of two must let the second round run the command");
  assert.equal(gateOutcome(store, "submission-two").status, "passed");
  assert.equal(gateOutcome(store, second).status, "passed");
});

test("granting repair rounds moves the budget epoch so the next round runs the command again", async () => {
  // One repair round, so round two is the last the run can afford and the grant has something
  // real to revive - the operator's escape hatch is only reachable from a spent run.
  const store = seedSubmission("grant", 1);
  const commands: string[][] = [];
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: scriptedRunner(() => "fail"),
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => checkPolicy(),
      workflowCommand: catalogFor(1),
      checkDeps: () => ({
        execute: async (input: { command: string[] }) => {
          commands.push(input.command);
          return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
        },
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-grant");
  await waitFor(() => store.getRun("run-grant")?.status === "waiting_for_session");
  assert.equal(commands.length, 1);

  const second = repairRound(store, "grant", 2);
  manager.engine.activateSubmission(second);
  await waitFor(() => store.getRun("run-grant")?.status === "waiting_for_session"
    && store.listAttempts(second).some((item) => item.nodeId === "join" && item.state === "completed"));
  assert.equal(commands.length, 1, "round two spent the budget round one used");
  assert.equal(gateOutcome(store, second).status, "budget_spent");

  // Park the run the way a run that has run out of rounds parks, through the one writer of
  // that block rather than by hand, so the grant below meets the preconditions it ships with.
  store.blockForRoundLimit(store.getRun("run-grant")!, 40);
  const granted = manager.grantRepairRounds("run-grant", { requestId: "grant-1", rounds: 2 }, 41);
  assert.equal(granted.ok, true);
  assert.equal(store.getRun("run-grant")?.checkBudgetEpochRound, 3);

  const third = repairRound(store, "grant", 3);
  manager.engine.activateSubmission(third);
  await waitFor(() => store.listAttempts(third).some((item) => item.nodeId === "gate" && item.state === "completed"));
  await manager.stop();

  assert.equal(commands.length, 2, "the grant must buy the gate a fresh run, not just a round");
  assert.equal(gateOutcome(store, third).status, "passed");
});

test("a round in which the command never ran does not consume budget", async () => {
  // Proved through the engine rather than against the store, because the honest version of
  // this question is whether the ENGINE's count skips a round that produced a passing,
  // completed attempt without spawning anything. The catalog is what changes between rounds:
  // round one has no command configured for this machine, exactly as a fresh install does,
  // and the operator configures one before round two.
  const store = seedSubmission("skip");
  const commands: string[][] = [];
  let configured = false;
  let round = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => (++round <= 2 ? "fail" : "pass")),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: (slot: WorkflowCheckSlot) =>
      configured ? catalogFor(1)(slot) : emptyWorkflowCommandView(slot),
    checkDeps: () => ({
      execute: async (input: { command: string[] }) => {
        commands.push(input.command);
        return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-skip");
  await waitFor(() => store.getRun("run-skip")?.status === "waiting_for_session");
  assert.deepEqual(commands, [], "an unconfigured slot must never reach the executor");
  assert.equal(gateOutcome(store, "submission-skip").status, "skipped");

  configured = true;
  const second = repairRound(store, "skip", 2);
  engine.activateSubmission(second);
  await waitFor(() => store.getRun("run-skip")?.status === "waiting_for_session"
    && store.listAttempts(second).some((item) => item.nodeId === "join" && item.state === "completed"));
  // The defect this catches: counting attempts instead of executions would have made round
  // one's skip spend the whole budget, and the newly configured command would never run.
  assert.equal(commands.length, 1);
  assert.equal(gateOutcome(store, second).status, "passed");

  // And the one execution that did happen still spends the budget of one.
  const third = repairRound(store, "skip", 3);
  engine.activateSubmission(third);
  await waitFor(() => store.getRun("run-skip")?.status === "completed");
  await engine.stop();
  assert.equal(commands.length, 1);
  assert.equal(gateOutcome(store, third).status, "budget_spent");
});

test("two check nodes on one Command share its budget inside a single round", async () => {
  // The budget is stored with the Command and reads as "the test suite runs once per run", so
  // a graph that gates on `test` twice must execute it once BETWEEN them. Counting per node
  // would run it twice under a limit of one, which is the setting not being enforced at the
  // level it is configured at.
  //
  // Both gates are activated by the same Session receipt and run concurrently, so this is also
  // the race: they ask within microseconds of each other and neither has finished when the
  // other asks. Only a claim recorded at the moment it is answered can refuse the second.
  const store = seedSubmission("shared", 5, twoGateGraph);
  const commands: string[][] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      execute: async (input: { command: string[] }) => {
        commands.push(input.command);
        // A real suite is slow, and holding both gates inside the window where neither has
        // finished is exactly the overlap a per-node count would have let through.
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-shared");
  await waitFor(() => store.getRun("run-shared")?.status === "completed");
  await engine.stop();

  assert.equal(commands.length, 1, "one Command, one allowance, however many nodes name it");
  const outcomes = [
    gateOutcome(store, "submission-shared", "gate").status,
    gateOutcome(store, "submission-shared", "gate2").status,
  ].sort();
  assert.deepEqual(outcomes, ["budget_spent", "passed"], "one ran, the other was skipped");
  // And the run still completed: a shared budget must not turn the second gate into a block.
  assert.equal(store.getRun("run-shared")?.status, "completed");
});

test("a sibling CodeRabbit gate waits for the final reservation and its connection retry", async () => {
  const id = "coderabbit-shared-refund";
  const submissionId = `submission-${id}`;
  const graph: PublishedWorkflowGraph = {
    ...twoGateGraph,
    nodes: twoGateGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node),
  };
  const store = seedSubmission(id, 5, graph);
  const yaml = { source: ".coderabbit.yaml" as const, enabled: true, state: "enabled" as const, digest: "a".repeat(64), diagnostic: "enabled" };
  const evidence = { ...context.evidence, coderabbit: yaml };
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence),
    fingerprint: id, status: "running",
  }, 4);
  const comparison = store.freezeCodeRabbitComparison(submissionId, {
    interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
    baseRef: "main", severity: "major", maxRuns: 1, timeoutMs: 2700000, ruleRevision: 1, empty: false, error: null,
  });
  let release!: () => void;
  const reservationHeld = new Promise<void>((resolve) => { release = resolve; });
  const executions: string[] = [];
  let now = Date.now();
  const engine = new WorkflowEngine(store, () => {}, {
    now: () => now,
    checkConcurrency: 2,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: ({ nodeId }) => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async () => {
        executions.push(nodeId);
        const disconnect = executions.length === 1;
        if (disconnect) await reservationHeld;
        return {
          kind: "exited", exitCode: disconnect ? 1 : 0, output: "", truncatedBytes: 0,
          review: {
            comparison, status: disconnect ? "incomplete" : "complete",
            counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
            titles: [], diagnostic: disconnect ? "WebSocket closed" : "Complete review",
            ...(disconnect ? { retryableConnection: true as const } : {}),
          },
        };
      },
    }),
  });
  engine.start();
  engine.activateSubmission(submissionId);
  try {
    await waitFor(() => executions.length === 1);
    const first = executions[0]!;
    const sibling = first === "gate" ? "gate2" : "gate";
    assert.equal(store.latestAttemptForNode(submissionId, sibling)?.state, "queued");
    release();
    await waitFor(() => store.latestAttemptForNode(submissionId, first)?.state === "retry_wait");
    const retry = store.latestAttemptForNode(submissionId, first)!;
    assert.equal(store.latestAttemptForNode(submissionId, sibling)?.state, "queued");
    assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 0);
    now = retry.retryAt!;
    engine.wake();
    await waitFor(() => store.getRun(`run-${id}`)?.status === "completed");
    assert.deepEqual(executions, [first, first]);
    assert.equal(store.latestAttemptForNode(submissionId, first)?.id, retry.id);
    assert.equal((store.getAttempt(retry.id)?.output as { status?: string })?.status, "passed");
    assert.equal(gateOutcome(store, submissionId, sibling).status, "budget_spent");
    assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 1);
  } finally {
    release();
    await engine.stop();
  }
});

test("an action-required Command blocks without retrying and resumes only after explicit retry", async () => {
  const store = seedSubmission("action-required");
  let authorized = false;
  let executions = 0;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: scriptedRunner(() => "pass"),
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => ({
        ...checkPolicy(),
        checksEnabled: authorized,
      }),
      workflowCommand: (slot: WorkflowCheckSlot) => ({
        ...catalogFor(1)(slot),
        onUnavailable: "block",
      }),
      checkDeps: () => ({
        execute: async () => {
          executions += 1;
          return {
            kind: "exited" as const,
            exitCode: 0,
            output: "passed after operator action\n",
            truncatedBytes: 0,
          };
        },
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-action-required");
  await waitFor(() => store.getRun("run-action-required")?.status === "blocked");

  const blocked = store.getRun("run-action-required")!;
  assert.equal(blocked.currentPhase, "command_action_required");
  assert.equal(executions, 0, "authorization refusal must not launch the Command");
  const firstGate = store.listAttempts("submission-action-required")
    .find((attempt) => attempt.nodeId === "gate")!;
  assert.equal(firstGate.state, "error");
  assert.equal(
    store.listAttempts("submission-action-required")
      .some((attempt) => attempt.nodeId === "gate" && attempt.state === "retry_wait"),
    false,
    "action-required is not an infrastructure auto-retry",
  );

  authorized = true;
  const retried = manager.retry("run-action-required", {
    requestId: "operator-corrected-command",
    nodeAttemptId: firstGate.id,
  }, 20);
  assert.equal(retried.ok, true);
  await waitFor(() => store.getRun("run-action-required")?.status === "completed");
  await manager.stop();

  assert.equal(executions, 1);
  const gateAttempts = store.listAttempts("submission-action-required")
    .filter((attempt) => attempt.nodeId === "gate")
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(gateAttempts.map((attempt) => attempt.state), ["error", "completed"]);
});

test("installing a missing executable lets an action-required Command retry under the same allowance", async () => {
  const store = seedSubmission("missing-executable");
  let executableAvailable = false;
  let executions = 0;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: scriptedRunner(() => "pass"),
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => checkPolicy(),
      workflowCommand: (slot: WorkflowCheckSlot) => ({
        ...catalogFor(1)(slot),
        onUnavailable: "block",
        onBudgetExhausted: "block",
      }),
      checkDeps: () => ({
        execute: async () => {
          executions += 1;
          return executableAvailable
            ? {
                kind: "exited" as const,
                exitCode: 0,
                output: "passed after install\n",
                truncatedBytes: 0,
              }
            : { kind: "unavailable" as const, note: "npm is missing" };
        },
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-missing-executable");
  await waitFor(() => store.getRun("run-missing-executable")?.status === "blocked");

  const firstGate = store.listAttempts("submission-missing-executable")
    .find((attempt) => attempt.nodeId === "gate")!;
  assert.equal(firstGate.state, "error");
  assert.equal(executions, 1);
  assert.equal(
    openDb().prepare(`SELECT check_run_slot FROM workflow_node_attempts WHERE id = ?`)
      .get(firstGate.id)?.check_run_slot,
    null,
    "the unavailable executable kept a durable run reservation",
  );

  executableAvailable = true;
  const retried = manager.retry("run-missing-executable", {
    requestId: "operator-installed-executable",
    nodeAttemptId: firstGate.id,
  }, 20);
  assert.equal(retried.ok, true);
  await waitFor(() => store.getRun("run-missing-executable")?.status === "completed");
  await manager.stop();

  assert.equal(executions, 2, "the corrected retry never reached the executor");
  assert.equal(gateOutcome(store, "submission-missing-executable").status, "passed");
});


test("CodeRabbit retries when the lease settles before its withheld result reaches the engine", async () => {
  const root = realpathSync(mkdtempSync(join(home, "coderabbit-settled-")));
  const [base, head] = seedGitHistory(root, {
    branch: "feature",
    config: { "commit.gpgsign": "false" },
    later: [{ files: { "keep.txt": "changed\n" }, message: "change" }],
  });
  gitIn(root, "update-ref", "refs/remotes/origin/main", base!);
  gitIn(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const graph: PublishedWorkflowGraph = {
    ...budgetGraph,
    nodes: budgetGraph.nodes.map(node => node.kind === "check" ? { ...node, slot: "coderabbit" } : node),
  };
  const id = "coderabbit-cleanup-settled";
  const runId = `run-${id}`;
  const submissionId = `submission-${id}`;
  const store = seedSubmission(id, 5, graph);
  const db = openDb();
  db.prepare("UPDATE workflow_bindings SET session_cwd = ?, session_repo_root = ? WHERE id = ?")
    .run(root, root, `binding-${id}`);
  const snapshot = { ...context, evidence: { ...context.evidence, headSha: head!,
    coderabbit: { source: ".coderabbit.yaml", digest: "a".repeat(64), enabled: true, state: "enabled", diagnostic: "enabled" },
  } };
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson(snapshot), evidence: workflowJson(snapshot.evidence), fingerprint: id, status: "running",
  }, Date.now());
  const leaseRows = new CheckLeaseStore(db);
  const leases = new CheckLeaseManager(db);
  const executions: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    workflowPolicy: () => ({ ...checkPolicy(), repoAllowlist: [root] }),
    workflowCommand: catalogFor(1),
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    unresolvedCheckLease: (submission, node) => leases.unresolvedLeaseForNode(submission, node),
    retryBaseMs: 1,
    checkDeps: ({ attemptId, nodeId }) => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async (request) => {
        executions.push(attemptId);
        if (executions.length === 1) {
          leaseRows.insertHeld({
            attemptId, submissionId, nodeId, provider: "mission", leaseId: "fixture-lease",
            repoRoot: root, leasePath: join(root, "fixture-worktree"), holderToken: "fixture-lease", now: Date.now(),
          });
          leaseRows.setState(attemptId, "returning", Date.now());
          assert.equal(leases.unresolvedLeaseForNode(submissionId, nodeId), true);
          // Model the reclaimer's terminal write before the executor delivers the result.
          leaseRows.setState(attemptId, "returned", Date.now());
          return { kind: "infrastructure", cleanupFailed: true, reason: "Pooled worktree hand-back timed out" };
        }
        return { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0, review: {
          comparison: request.coderabbit!, status: "complete", counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
          titles: [], diagnostic: "Complete review",
        } };
      },
    }),
  });
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    await waitFor(() => ["blocked", "completed"].includes(store.getRun(runId)!.status), 60_000);
    assert.equal(store.getRun(runId)!.status, "completed");
    assert.deepEqual(store.listSubmissions(runId).map(({ id, round }) => ({ id, round })), [{ id: submissionId, round: 1 }]);
    const attempts = store.listAttempts(submissionId).filter(attempt => attempt.nodeId === "gate");
    assert.deepEqual(attempts.map(attempt => attempt.state), ["error", "completed"]);
    assert.deepEqual(executions, attempts.map(attempt => attempt.id));
    assert.equal(leaseRows.get(executions[0]!)?.cleanupState, "returned");
    assert.equal(attempts[0]?.verdict, null);
    assert.equal(store.checkRunsSpent(runId, "coderabbit", null), 1);
    assert.equal((attempts[1]!.output as { status: string }).status, "passed");
    const events = store.listEvents(runId).map(event => event.kind);
    assert.equal(events.filter(kind => kind === "persona_retry_scheduled").length, 1);
    assert.ok(!events.includes("check_cleanup_unresolved") && !events.includes("command_action_required"));
  } finally {
    await engine.stop();
  }
});

// These fixtures exhaust the Command allowance while the judge continues reviewing.
const longCommandBudgetJudgePolicy: WorkflowJudgeRepairPolicy = { maxRounds: 20, exhaustion: "skip" };

test("CodeRabbit returns the allowance after hand-back failure and skips only after ten charged executions", { timeout: 300_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(home, "coderabbit-engine-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "file"), "base"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base); git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "feature"); writeFileSync(join(root, "file"), "changed"); git("commit", "-qam", "change");
  const graph: PublishedWorkflowGraph = { ...budgetGraph, nodes: budgetGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node) };
  const id = "coderabbit-ten";
  const store = seedSubmission(id, 20, graph, longCommandBudgetJudgePolicy);
  openDb().prepare("UPDATE workflow_bindings SET session_cwd = ?, session_repo_root = ? WHERE id = ?").run(root, root, `binding-${id}`);
  const yaml = { source: ".coderabbit.yaml" as const, digest: "a".repeat(64), enabled: true, state: "enabled" as const, diagnostic: "enabled" };
  const capture = (submissionId: string) => {
    const next = { ...context, evidence: { ...context.evidence, headSha: git("rev-parse", "HEAD"), coderabbit: yaml } };
    store.updateSubmissionCapture(submissionId, { context: workflowJson(next), evidence: workflowJson(next.evidence), fingerprint: submissionId, status: "running" }, Date.now());
  };
  capture(`submission-${id}`);
  let executions = 0, probes = 0;
  let unresolvedLease = true;
  const comparisons: import("../src/shared/workflow.ts").CodeRabbitComparison[] = [];
  const registry = new Registry();
  // A comparison performs five sequential Git reads, each with its own production
  // deadline. Await the published state instead of imposing a five-second deadline
  // on their combined duration. The test signal still bounds a stalled engine.
  const waitForState = async (status: "blocked" | "waiting_for_session") => {
    const changes = on(registry, "event", { signal: t.signal });
    try {
      do {
        const current = store.getRun(`run-${id}`);
        if (current?.status === status) return;
        assert.notEqual(current?.status, "blocked", JSON.stringify(current));
      } while (!(await changes.next()).done);
    } finally {
      await changes.return?.();
    }
  };
  const manager = new WorkflowManager(registry, store, { engine: {
    workflowPolicy: () => ({ ...checkPolicy(), repoAllowlist: [root] }), workflowCommand: (slot) => emptyWorkflowCommandView(slot),
    runnerFor: scriptedRunner(() => "fail"), resolveExecution: passingExecution,
    unresolvedCheckLease: () => unresolvedLease,
    retryBaseMs: 1,
    checkDeps: () => ({
      codeRabbitProbe: async () => { probes++; return { command: "/fake/coderabbit", env: {}, error: null }; },
      execute: async (request) => {
        executions++; comparisons.push(request.coderabbit!);
        if (executions === 1) return { kind: "infrastructure", cleanupFailed: true, reason: "Pooled worktree hand-back timed out" };
        const incomplete = executions === 2;
        return { kind: "exited", exitCode: incomplete ? 1 : 2, output: "", truncatedBytes: 0,
          review: { comparison: request.coderabbit!, status: incomplete ? "incomplete" : "complete", counts: { critical: 0, major: 1, minor: 0, trivial: 0, info: 0, none: 0 }, titles: ["Verify claim"], diagnostic: incomplete ? "Incomplete coverage" : "Complete findings" } };
      },
    }),
  } });
  manager.engine.start(); manager.engine.activateSubmission(`submission-${id}`);
  try {
    await waitForState("blocked");
    const first = store.latestAttemptForNode(`submission-${id}`, "gate")!;
    assert.equal(first.verdict, null);
    assert.match(first.error!, /hand-back timed out/);
    assert.doesNotMatch(first.error!, /Settings > Setup/);
    assert.equal((first.output as { review: { remainingRuns: number } }).review.remainingRuns, 10);
    assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 0);
    assert.equal(store.getRun(`run-${id}`)!.currentPhase, "check_cleanup_unresolved");
    assert.equal(manager.retry(`run-${id}`, { requestId: "retry-hand-back", nodeAttemptId: first.id }).ok, false);
    manager.engine.resumeClearedCheckCleanup();
    assert.equal(store.latestAttemptForNode(`submission-${id}`, "gate")!.id, first.id);
    unresolvedLease = false;
    manager.engine.resumeClearedCheckCleanup();
    await waitForState("blocked");
    assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 1, "an incomplete vendor execution still spends allowance");
    const incomplete = store.latestAttemptForNode(`submission-${id}`, "gate")!;
    assert.equal(incomplete.verdict, null);
    assert.equal(store.getRun(`run-${id}`)!.currentPhase, "command_action_required");
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    assert.ok(manager.retry(`run-${id}`, { requestId: "retry-incomplete", nodeAttemptId: incomplete.id }).ok);
    await waitForState("waiting_for_session");
    assert.equal(comparisons[2]!.baseTip, base, "retry must ignore moved base ref");
    assert.equal(comparisons[2]!.head, comparisons[0]!.head);
    for (let round = 2; round <= 10; round++) {
      writeFileSync(join(root, "file"), `repair ${round}`); git("commit", "-qam", `repair ${round}`);
      const next = repairRound(store, id, round); capture(next); manager.engine.activateSubmission(next);
      await waitForState("waiting_for_session");
      assert.equal(gateOutcome(store, next).status, round === 10 ? "budget_spent" : "failed");
    }
    assert.equal(executions, 11); assert.equal(probes, 11);
    assert.notEqual(comparisons.at(-1)!.head, comparisons[0]!.head, "new repairs capture their new committed head");
    assert.equal(comparisons.at(-1)!.baseTip, comparisons[0]!.head, "new submission resolves the moved local ref");
    assert.ok(String(gateOutcome(store, `submission-${id}-r10`).warning).includes("allowance exhausted"));
  } finally { await manager.stop(); }
});


for (const maxRuns of [10, 2, 3]) test(
  maxRuns === 3 ? "CodeRabbit cannot reuse an older pass after a newer incomplete review"
    : `CodeRabbit reuses a clean comparison with an allowance of ${maxRuns}`,
  { timeout: 300_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(home, "coderabbit-engine-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "file"), "base"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base); git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "feature"); writeFileSync(join(root, "file"), "changed"); git("commit", "-qam", "change");
  const graph: PublishedWorkflowGraph = {
    ...budgetGraph,
    nodes: budgetGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node),
    // Match No-Mistakes: the Persona starts after the CodeRabbit outcome is available.
    edges: [
      ...budgetGraph.edges.filter((edge) => edge.id !== "s-p1"),
      { id: "gate-review-pass", source: "gate", sourcePort: "pass", target: "p1", targetPort: "activate" },
      { id: "gate-review-fail", source: "gate", sourcePort: "fail", target: "p1", targetPort: "activate" },
    ],
  };
  const id = `coderabbit-budget-${maxRuns}`;
  const store = seedSubmission(id, 20, graph, longCommandBudgetJudgePolicy);
  openDb().prepare("UPDATE workflow_bindings SET session_cwd = ?, session_repo_root = ? WHERE id = ?").run(root, root, `binding-${id}`);
  const yaml = { source: ".coderabbit.yaml" as const, digest: "a".repeat(64), enabled: true, state: "enabled" as const, diagnostic: "enabled" };
  const capture = (submissionId: string, description = "Original PR description") => {
    const next = { ...context, evidence: {
      ...context.evidence,
      headSha: git("rev-parse", "HEAD"),
      coderabbit: yaml,
      transcript: [{ role: "assistant" as const, content: `Updated PR description: ${description}` }],
    } };
    store.updateSubmissionCapture(submissionId, { context: workflowJson(next), evidence: workflowJson(next.evidence), fingerprint: submissionId, status: "running" }, Date.now());
  };
  capture(`submission-${id}`);
  let executions = 0, probes = 0;
  let checksEnabled = true;
  const comparisons: import("../src/shared/workflow.ts").CodeRabbitComparison[] = [];
  const registry = new Registry();
  // A comparison performs five sequential Git reads, each with its own production
  // deadline. Await the published state instead of imposing a five-second deadline
  // on their combined duration. The test signal still bounds a stalled engine.
  const waitForState = async (status: "blocked" | "waiting_for_session") => {
    const changes = on(registry, "event", { signal: t.signal });
    try {
      do {
        const current = store.getRun(`run-${id}`);
        if (current?.status === status) return;
        assert.notEqual(current?.status, status === "blocked" ? "waiting_for_session" : "blocked", JSON.stringify(current));
      } while (!(await changes.next()).done);
    } finally {
      await changes.return?.();
    }
  };
  const manager = new WorkflowManager(registry, store, { engine: {
    workflowPolicy: () => ({ ...checkPolicy(), repoAllowlist: [root], checksEnabled }),
    workflowCommand: (slot) => ({ ...emptyWorkflowCommandView(slot), maxRuns }),
    runnerFor: scriptedRunner(() => "fail"), resolveExecution: passingExecution,
    checkDeps: () => ({
      codeRabbitProbe: async () => { probes++; return { command: "/fake/coderabbit", env: {}, error: null }; },
      execute: async (request) => {
        executions++; comparisons.push(request.coderabbit!);
        const clean = executions === 2;
        const incomplete = executions === 1 || (maxRuns === 3 && executions === 3);
        return { kind: "exited", exitCode: incomplete ? 1 : clean ? 0 : 2, output: "", truncatedBytes: 0,
          review: { comparison: request.coderabbit!, status: incomplete ? "incomplete" : "complete", counts: { critical: 0, major: clean ? 0 : 1, minor: 0, trivial: 0, info: 0, none: 0 }, titles: clean ? [] : ["Verify claim"], diagnostic: incomplete ? "Incomplete coverage" : "Complete findings" } };
      },
    }),
  } });
  manager.engine.start(); manager.engine.activateSubmission(`submission-${id}`);
  try {
    await waitForState("blocked");
    assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 1, "an incomplete vendor execution still spends allowance");
    const first = store.listAttempts(`submission-${id}`).find(a => a.nodeId === "gate")!;
    assert.equal(first.verdict, null); assert.equal(store.getRun(`run-${id}`)!.currentPhase, "command_action_required");
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    assert.ok(manager.retry(`run-${id}`, { requestId: "retry-incomplete", nodeAttemptId: first.id }).ok);
    await waitForState("waiting_for_session");
    assert.equal(comparisons[1]!.baseTip, base, "retry must ignore moved base ref");
    assert.equal(comparisons[1]!.head, comparisons[0]!.head);
    const source = store.listAttempts(`submission-${id}`).find(a => a.nodeId === "gate" && a.state === "completed")!;
    git("update-ref", "refs/remotes/origin/main", base);
    for (const round of [2, 3]) {
      const next = repairRound(store, id, round, Date.now());
      capture(next, `Clarified verification in round ${round}`);
      assert.equal(git("rev-parse", "HEAD"), comparisons[1]!.head);
      assert.equal(git("status", "--porcelain"), "");
      const denyBeforeRetry = maxRuns === 3 && round === 3;
      if (denyBeforeRetry) checksEnabled = false;
      manager.engine.activateSubmission(next);
      if (denyBeforeRetry) {
        await waitForState("blocked");
        const refused = store.listAttempts(next).find(a => a.nodeId === "gate")!;
        assert.match(refused.error ?? "", /Workflow Commands are switched off/);
        assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 2, "policy denial spends no execution");
        checksEnabled = true;
        assert.ok(manager.retry(`run-${id}`, { requestId: "retry-after-policy-denial", nodeAttemptId: refused.id }).ok);
      }
      await waitForState("waiting_for_session");
      assert.equal(executions, 2, "A PR-description-only repair must not execute CodeRabbit again");
      assert.equal(probes, 2);
      const attempts = store.listAttempts(next);
      const gate = attempts.find(a => a.nodeId === "gate" && a.state === "completed")!;
      const outcome = gate.output as Record<string, unknown>;
      assert.equal(outcome.status, "passed");
      assert.equal((outcome.review as { remainingRuns: number }).remainingRuns, maxRuns - 2);
      assert.equal(outcome.command, null);
      assert.match(String(outcome.note), new RegExp(source.id));
      const [evidence] = personaCheckEvidence(graph, "p1", attempts, store.listReceipts(next), comparisons[1]!.head);
      assert.equal(evidence?.status, "passed");
      assert.equal(evidence?.note, outcome.note);
      assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 2);
      const submittedAt = store.getSubmission(next)!.createdAt;
      const codeRabbitFinishedAt = gate.finishedAt;
      const persona = attempts.find((attempt) => attempt.nodeId === "p1");
      assert.equal(persona?.state, "completed");
      assert.ok(codeRabbitFinishedAt && persona.startedAt && persona.finishedAt);
      assert.ok(submittedAt <= codeRabbitFinishedAt && codeRabbitFinishedAt <= persona.startedAt);
      assert.ok(persona.startedAt <= persona.finishedAt);
      t.diagnostic(JSON.stringify({
        round,
        head: comparisons[1]!.head,
        submittedAt: new Date(submittedAt).toISOString(),
        codeRabbit: { outcome: outcome.status, reusedAttemptId: source.id, finishedAt: new Date(codeRabbitFinishedAt).toISOString(), newExecutions: executions - 2 },
        persona: { runner: "scripted fixture", startedAt: new Date(persona.startedAt).toISOString(), finishedAt: new Date(persona.finishedAt).toISOString() },
        submissionToPersonaCompletionMs: persona.finishedAt - submittedAt,
      }));
    }
    if (maxRuns === 2) {
      writeFileSync(join(root, "file"), "new source change");
      git("commit", "-qam", "new source change");
      const next = repairRound(store, id, 4); capture(next); manager.engine.activateSubmission(next);
      await waitForState("waiting_for_session");
      assert.equal(gateOutcome(store, next).status, "budget_spent");
      assert.equal(executions, 2);
      return;
    }
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    if (maxRuns === 3) {
      const changedBase = repairRound(store, id, 4);
      capture(changedBase);
      manager.engine.activateSubmission(changedBase);
      await waitForState("blocked");
      assert.equal(comparisons[2]!.head, comparisons[1]!.head);
      assert.notEqual(comparisons[2]!.baseTip, comparisons[1]!.baseTip);
      const incomplete = store.listAttempts(changedBase).find(a => a.nodeId === "gate")!;
      assert.match(incomplete.error ?? "", /Incomplete coverage/);
      assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), maxRuns);

      // Restore comparison A. The intervening incomplete review must take precedence over
      // both the original clean review and the passes that reused it.
      git("update-ref", "refs/remotes/origin/main", base);
      const restored = repairRound(store, id, 5);
      capture(restored);
      assert.equal(git("rev-parse", "HEAD"), comparisons[1]!.head);
      assert.equal(git("rev-parse", "refs/remotes/origin/main"), comparisons[1]!.baseTip);
      manager.engine.activateSubmission(restored);
      await waitForState("blocked");
      const attempts = store.listAttempts(restored);
      const gate = attempts.find(a => a.nodeId === "gate")!;
      assert.equal(gate.state, "error");
      assert.equal(gate.verdict, null);
      assert.match(gate.error ?? "", /review remains incomplete and its execution allowance is exhausted/);
      assert.equal(store.getRun(`run-${id}`)?.currentPhase, "command_action_required");
      assert.ok(!attempts.some(a => a.nodeId === "p1"), "the Persona cannot advance on the older pass");
      assert.equal(executions, 3);
      assert.equal(probes, 3);
      t.diagnostic(`Restored comparison A after incomplete comparison B: ${gate.error} No Persona started. ${executions}/${maxRuns} executions spent.`);
      return;
    }
    for (let round = 4; round <= 12; round++) {
      if (round >= 6) {
        writeFileSync(join(root, "file"), `repair ${round}`);
        git("commit", "-qam", `repair ${round}`);
      }
      const next = repairRound(store, id, round); capture(next); manager.engine.activateSubmission(next);
      await waitForState("waiting_for_session");
      assert.equal(gateOutcome(store, next).status, round === 12 ? "budget_spent" : "failed");
    }
    assert.equal(comparisons[2]!.head, comparisons[1]!.head, "a moved base requires a fresh review at the same head");
    assert.equal(comparisons[2]!.baseTip, comparisons[1]!.head);
    assert.deepEqual(comparisons[3], comparisons[2], "findings cannot be bypassed by resubmitting the same comparison");
    assert.equal(executions, 10); assert.equal(probes, 10);
    assert.notEqual(comparisons.at(-1)!.head, comparisons[0]!.head, "new repairs capture their new committed head");
    assert.equal(comparisons.at(-1)!.baseTip, comparisons[0]!.head, "new submission resolves the moved local ref");
    assert.ok(String(gateOutcome(store, `submission-${id}-r12`).warning).includes("allowance exhausted"));
  } finally { await manager.stop(); }
});


test("a ship task's uncommitted submission reaches CodeRabbit pinned to a snapshot of its work", async () => {
  // The Coral failure, end to end: a ship task hands its work to No-Mistakes before it commits,
  // so the real capture records a dirty tree on the base commit. CodeRabbit refused that
  // submission with "Submission contains uncommitted changes ... Open Settings > Setup", which
  // no retry or Setup change could ever clear, and the other Commands checked the base.
  const root = realpathSync(mkdtempSync(join(home, "coderabbit-ship-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, ".coderabbit.yaml"), "reviews: {auto_review: {enabled: true}}\n");
  writeFileSync(join(root, "tasks.go"), "package app // base\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base); git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "task/coral-task-list");
  writeFileSync(join(root, "tasks.go"), "package app // task list read\n");
  writeFileSync(join(root, "task_list.go"), "package app // new, untracked\n");

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "coral-ship", agent: "claude", name: "coral", nameSource: "process",
    cwd: root, gitBranch: "task/coral-task-list", gitRoot: root, repoRoot: root, pid: 1, tty: "ttys-coral", terminals: [], startedAt: 1,
  } as import("../src/server/discovery/correlate.ts").DiscoveredSession]);
  const session = registry.getSession("coral-ship")!;
  const graph: PublishedWorkflowGraph = { ...budgetGraph, nodes: budgetGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node) };
  const captured = (await readWorkflowContextRaw(registry, { id: "coral-binding", sessionId: session.id, noteKey: noteKeyFor(session) } as never, [], [], null, graph)).context;
  assert.equal(captured.evidence.workingTreeDirty, true);
  assert.equal(git("rev-parse", "HEAD"), base, "capture must not commit the task's work");

  const id = "coderabbit-ship";
  const store = seedSubmission(id, 5, graph);
  openDb().prepare("UPDATE workflow_bindings SET session_cwd = ?, session_repo_root = ? WHERE id = ?").run(root, root, `binding-${id}`);
  store.updateSubmissionCapture(`submission-${id}`, { context: workflowJson(captured), evidence: workflowJson(captured.evidence), fingerprint: id, status: "running" }, Date.now());
  const requests: import("../src/server/workflows/checks.ts").CheckExecutionRequest[] = [];
  const manager = new WorkflowManager(new Registry(), store, { engine: {
    workflowPolicy: () => ({ ...checkPolicy(), repoAllowlist: [root] }), workflowCommand: (slot) => emptyWorkflowCommandView(slot),
    runnerFor: scriptedRunner(() => "pass"), resolveExecution: passingExecution,
    checkDeps: () => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async (request) => {
        requests.push(request);
        return { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0,
          review: { comparison: request.coderabbit!, status: "complete", counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 }, titles: [], diagnostic: "Complete review" } };
      },
    }),
  } });
  manager.engine.start(); manager.engine.activateSubmission(`submission-${id}`);
  try {
    await waitFor(() => ["completed", "blocked", "failed"].includes(store.getRun(`run-${id}`)?.status ?? ""));
    const gate = store.listAttempts(`submission-${id}`).find(a => a.nodeId === "gate")!;
    assert.equal(store.getRun(`run-${id}`)?.status, "completed",
      `CodeRabbit stage did not complete: phase ${store.getRun(`run-${id}`)?.currentPhase}, gate ${gate.state}: ${gate.error}`);
    assert.equal(requests.length, 1);
    const pinned = requests[0]!.headSha!;
    assert.notEqual(pinned, base, "CodeRabbit must review the task's work, not the base commit");
    assert.equal(requests[0]!.coderabbit!.head, pinned);
    assert.equal(requests[0]!.coderabbit!.mergeBase, base);
    assert.deepEqual(requests[0]!.command.slice(-3), ["--committed", "--base-commit", base]);
    // The committed range CodeRabbit reviews is exactly the task's uncommitted work.
    assert.deepEqual(git("diff", "--name-only", base, pinned).split("\n"), ["task_list.go", "tasks.go"]);
    assert.equal(git("show", `${pinned}:tasks.go`), "package app // task list read");
    assert.equal(git("rev-parse", "HEAD"), base);
  } finally { await manager.stop(); }
});

test("typecheck, lint and test really execute in a lease of the snapshot and see the uncommitted work", { skip: !checkRuntimeSupport().supported }, async () => {
  // No stub executor: the daemon's own CheckRuntime leases a detached Git worktree at the pinned
  // commit and runs each configured argv as a real process. Each command reports what its tree
  // holds and FAILS when the task's work is absent - which is exactly what the base commit
  // the gates used to be pinned to looks like.
  // The git hand-back deletes through the native addon, which a single-file run does not build.
  ensureNativeStateLockAddon();
  const previousWorktrees = getWorktreesConfig().enabled;
  setWorktreesConfig({ enabled: false });
  const root = realpathSync(mkdtempSync(join(home, "commands-real-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "check.mjs"), [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { execFileSync } from "node:child_process";',
    'const slot = process.argv[2];',
    'const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();',
    'const tasks = readFileSync("tasks.go", "utf8").trim();',
    'const list = existsSync("task_list.go") ? readFileSync("task_list.go", "utf8").trim() : "MISSING";',
    'console.log(`${slot}: HEAD=${head} tasks.go="${tasks}" task_list.go="${list}"`);',
    'if (list === "MISSING" || !tasks.includes("task list read")) { console.log(`${slot}: FAIL - submitted work absent`); process.exit(1); }',
    'console.log(`${slot}: PASS - checked the submitted work`);',
  ].join("\n") + "\n");
  writeFileSync(join(root, "tasks.go"), "package app // base\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "task/coral-task-list");
  writeFileSync(join(root, "tasks.go"), "package app // task list read\n");
  writeFileSync(join(root, "task_list.go"), "package app // new, untracked\n");

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "commands-real", agent: "claude", name: "coral", nameSource: "process",
    cwd: root, gitBranch: "task/coral-task-list", gitRoot: root, repoRoot: root, pid: 1, tty: "ttys-real", terminals: [], startedAt: 1,
  } as import("../src/server/discovery/correlate.ts").DiscoveredSession]);
  const session = registry.getSession("commands-real")!;
  const slots = ["typecheck", "lint", "test"] as const;
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      ...slots.map((slot, i) => ({ id: `gate-${slot}`, kind: "check" as const, slot, position: { x: 200, y: 120 * i } })),
      { id: "join", kind: "all_pass", position: { x: 450, y: 100 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 700, y: 0 } },
    ],
    edges: [
      ...slots.flatMap((slot) => [
        { id: `s-${slot}`, source: "session", sourcePort: "submitted", target: `gate-${slot}`, targetPort: "activate" },
        { id: `${slot}-pass`, source: `gate-${slot}`, sourcePort: "pass", target: "join", targetPort: "result" },
        { id: `${slot}-fail`, source: `gate-${slot}`, sourcePort: "fail", target: "join", targetPort: "result" },
      ] as const),
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const captured = (await readWorkflowContextRaw(registry, { id: "real-binding", sessionId: session.id, noteKey: noteKeyFor(session) } as never, [], [], null, graph)).context;
  const snapshot = captured.evidence.reviewCommit!;
  assert.notEqual(snapshot, base);

  const id = "commands-real";
  const store = seedSubmission(id, 5, graph);
  const db = openDb();
  db.prepare("UPDATE workflow_bindings SET session_cwd = ?, session_repo_root = ? WHERE id = ?").run(root, root, `binding-${id}`);
  store.updateSubmissionCapture(`submission-${id}`, { context: workflowJson(captured), evidence: workflowJson(captured.evidence), fingerprint: id, status: "running" }, Date.now());
  const runtime = new CheckRuntime(new CheckLeaseManager(db, { verifyBase: verifyPinnedBase }), { leaseStore: new CheckLeaseStore(db), timeoutMs: 60_000 });
  // Composed as the daemon composes it: no check node is retried while its earlier lease is unresolved.
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      workflowPolicy: () => ({ ...checkPolicy(), repoAllowlist: [root] }),
      workflowCommand: (slot) => ({ ...emptyWorkflowCommandView(slot), overrides: [{ repoRoot: root, command: [process.execPath, "check.mjs", slot] }] }),
      runnerFor: scriptedRunner(() => "pass"), resolveExecution: passingExecution,
    },
    checkDeps: (attempt) => ({ execute: runtime.executorFor(attempt) }),
    unresolvedCheckLease: (submissionId, nodeId) => runtime.unresolvedLeaseForNode(submissionId, nodeId),
    checkCleanupAttention: (submissionId, nodeId) => runtime.cleanupAttentionForNode(submissionId, nodeId),
  });
  manager.engine.start(); manager.engine.activateSubmission(`submission-${id}`);
  try {
    await waitFor(() => ["completed", "blocked", "failed", "waiting_for_session"].includes(store.getRun(`run-${id}`)?.status ?? ""), 60_000);
    const run = store.getRun(`run-${id}`);
    const errors = store.listAttempts(`submission-${id}`).filter((attempt) => attempt.error).map((attempt) => `${attempt.nodeId}: ${attempt.error}`);
    assert.equal(run?.status, "completed", `run ${run?.status} in ${run?.currentPhase}; attempt errors: ${JSON.stringify(errors)}`);
    for (const slot of slots) {
      const outcome = gateOutcome(store, `submission-${id}`, `gate-${slot}`);
      // Printed so the focused run's retained output shows what each real command saw.
      console.log(`[${slot}] status=${outcome.status} exit=${outcome.exitCode} argv=${JSON.stringify(outcome.command)}\n${String(outcome.output).trim()}`);
      assert.equal(outcome.status, "passed", `${slot} did not pass: ${outcome.output}`);
      assert.equal(outcome.exitCode, 0);
      assert.match(String(outcome.output), new RegExp(`${slot}: HEAD=${snapshot} tasks\\.go="package app // task list read" task_list\\.go="package app // new, untracked"`));
    }
    assert.equal(git("rev-parse", "HEAD"), base, "the leases never touched the task's checkout");
    assert.deepEqual(db.prepare("SELECT attempt_id FROM workflow_check_leases WHERE cleanup_state IN ('held', 'returning')").all(), []);
  } finally { await manager.stop(); setWorktreesConfig({ enabled: previousWorktrees }); }
});

/** A host-suspend clock a test flips: while `asleep`, every attempt overlapped a sleep. */
function scriptedSleep(): { clock: { mark(): { at: number; suspendedMs: number }; suspendedMsSince(): number }; asleep: boolean } {
  const state = {
    asleep: false,
    clock: {
      mark: () => ({ at: 0, suspendedMs: 0 }),
      suspendedMsSince: () => (state.asleep ? 17 * 60_000 : 0),
    },
  };
  return state;
}

/** The engine over the one-run `test` Command, with the host's sleep and the clock scripted. */
function sleepEngine(
  store: InstanceType<typeof WorkflowStore>,
  sleep: ReturnType<typeof scriptedSleep>,
  now: () => number,
  execute: () => Promise<unknown>,
): InstanceType<typeof WorkflowEngine> {
  return new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    now,
    hostSuspend: sleep.clock,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({ execute: execute as never }),
  });
}

const CHECK_TIMEOUT = "the check command did not finish within 600000ms and its process group was terminated";

test("a check that times out across host sleeps is retried on the same budgets and passes (#1734)", async () => {
  const store = seedSubmission("check-sleep");
  const sleep = scriptedSleep();
  sleep.asleep = true;
  let clock = 5_000_000;
  let runs = 0;
  // More sleeps than the node has infrastructure attempts (3), on a Command allowed one run.
  const sleeps = 4;
  const engine = sleepEngine(store, sleep, () => clock, async () => {
    runs++;
    if (runs <= sleeps) return { kind: "infrastructure" as const, reason: CHECK_TIMEOUT };
    return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
  });
  engine.start();
  try {
    engine.activateSubmission("submission-check-sleep");
    for (let excused = 1; excused <= sleeps; excused++) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-check-sleep", "gate");
        return latest?.attempt === excused + 1 && latest.state === "retry_wait";
      });
      assert.equal(store.getRun("run-check-sleep")?.status, "running", `still running after sleep ${excused}`);
      if (excused === sleeps) sleep.asleep = false;
      clock = store.latestAttemptForNode("submission-check-sleep", "gate")!.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-check-sleep")?.status === "completed");
  } finally {
    await engine.stop();
  }
  // Every retry really ran the command, and the last one passed the gate.
  assert.equal(runs, sleeps + 1);
  const gate = store.latestAttemptForNode("submission-check-sleep", "gate")!;
  assert.equal(gate.state, "completed");
  assert.equal((gate.output as Record<string, unknown>).status, "passed");
  const excuses = store.listEvents("run-check-sleep").filter((event) =>
    event.kind === "persona_retry_scheduled" && (event.payload as { hostSuspended?: boolean }).hostSuspended === true);
  assert.equal(excuses.length, sleeps);
  assert.equal(store.hostSuspendedAttempts("submission-check-sleep", "gate"), sleeps);
  assert.equal(store.listEvents("run-check-sleep").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
  assert.match(
    store.listAttempts("submission-check-sleep").find((attempt) => attempt.nodeId === "gate" && attempt.attempt === 1)?.error ?? "",
    /host was asleep during this check.*did not finish within/,
  );
});

test("the same check timeouts with no host sleep still spend the three attempts and block", async () => {
  const store = seedSubmission("check-awake");
  const sleep = scriptedSleep();
  let runs = 0;
  const engine = sleepEngine(store, sleep, Date.now, async () => {
    runs++;
    return { kind: "infrastructure" as const, reason: CHECK_TIMEOUT };
  });
  engine.start();
  try {
    engine.activateSubmission("submission-check-awake");
    await waitFor(() => store.getRun("run-check-awake")?.status === "blocked");
  } finally {
    await engine.stop();
  }
  assert.equal(runs, 3);
  assert.equal(store.getRun("run-check-awake")?.currentPhase, "infrastructure_error");
  assert.equal(store.hostSuspendedAttempts("submission-check-awake", "gate"), 0);
  assert.equal(store.listEvents("run-check-awake").some((event) =>
    event.kind === "persona_retry_scheduled" && (event.payload as { hostSuspended?: boolean }).hostSuspended === true), false);
});

test("a check failure with no sleep after an excused one still counts toward the three attempts", async () => {
  const store = seedSubmission("check-stale");
  const sleep = scriptedSleep();
  sleep.asleep = true;
  let clock = 6_000_000;
  let runs = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    now: () => clock,
    hostSuspend: sleep.clock,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      execute: async () => {
        runs++;
        return { kind: "infrastructure" as const, reason: CHECK_TIMEOUT, ranNothing: false };
      },
    }),
  });
  engine.start();
  try {
    engine.activateSubmission("submission-check-stale");
    await waitFor(() => {
      const latest = store.latestAttemptForNode("submission-check-stale", "gate");
      return latest?.attempt === 2 && latest.state === "retry_wait";
    });
    sleep.asleep = false;
    for (;;) {
      const latest = store.latestAttemptForNode("submission-check-stale", "gate")!;
      if (store.getRun("run-check-stale")?.status === "blocked") break;
      if (latest.state === "retry_wait") {
        clock = Math.max(clock, latest.retryAt!);
        engine.wake();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await engine.stop();
  }
  // One excused try, then the three real attempts the node is allowed.
  assert.equal(runs, 4);
  assert.equal(store.hostSuspendedAttempts("submission-check-stale", "gate"), 1);
  assert.equal(store.getRun("run-check-stale")?.currentPhase, "infrastructure_error");
  assert.equal(store.latestAttemptForNode("submission-check-stale", "gate")?.attempt, 4);
});

test("after many excused sleeps, the next awake check failure backs off like the first", async () => {
  // The reviewers' case: twenty excused sleeps, then failures while awake. Backoff from the
  // raw attempt number would put the first retry 4^20 base delays away.
  const store = seedSubmission("check-backoff");
  const sleep = scriptedSleep();
  sleep.asleep = true;
  let clock = 7_000_000;
  let runs = 0;
  const sleeps = 20;
  const base = 1_000;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: base,
    now: () => clock,
    hostSuspend: sleep.clock,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      execute: async () => {
        runs++;
        return { kind: "infrastructure" as const, reason: CHECK_TIMEOUT };
      },
    }),
  });
  const delays: number[] = [];
  engine.start();
  try {
    engine.activateSubmission("submission-check-backoff");
    for (;;) {
      const run = store.getRun("run-check-backoff");
      if (run?.status === "blocked") break;
      const latest = store.latestAttemptForNode("submission-check-backoff", "gate");
      if (latest?.state === "retry_wait") {
        if (latest.attempt > sleeps) delays.push(latest.retryAt! - clock);
        if (latest.attempt === sleeps + 1) sleep.asleep = false;
        clock = latest.retryAt!;
        engine.wake();
        await waitFor(() => store.latestAttemptForNode("submission-check-backoff", "gate")?.id !== latest.id
          || store.getRun("run-check-backoff")?.status === "blocked");
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    await engine.stop();
  }
  assert.equal(store.hostSuspendedAttempts("submission-check-backoff", "gate"), sleeps);
  // The excused retry that ends the sleeps waits the fixed five seconds; then the three real
  // attempts: two retries at 1x and 4x the base, and the third failure blocks the run.
  assert.deepEqual(delays, [5_000, base, 4 * base]);
  assert.equal(runs, sleeps + 3);
  assert.equal(store.getRun("run-check-backoff")?.currentPhase, "infrastructure_error");
});

test("a check excused by a sleep stays excused while an unresolved lease holds its retry back", async () => {
  // The third attempt sleeps while the first two failures were real, and its cleanup is not
  // yet proven. When the lease resolves, the node must retry, not count three spent attempts.
  const store = seedSubmission("check-lease");
  const sleep = scriptedSleep();
  let unresolvedLease = false;
  let clock = 8_000_000;
  let runs = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    now: () => clock,
    hostSuspend: sleep.clock,
    unresolvedCheckLease: () => unresolvedLease,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      execute: async () => {
        runs++;
        if (runs === 3) {
          sleep.asleep = true;
          unresolvedLease = true;
        }
        if (runs <= 3) return { kind: "infrastructure" as const, reason: CHECK_TIMEOUT };
        return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  try {
    engine.activateSubmission("submission-check-lease");
    for (const attempt of [2, 3]) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-check-lease", "gate");
        return latest?.attempt === attempt && latest.state === "retry_wait";
      });
      clock = store.latestAttemptForNode("submission-check-lease", "gate")!.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-check-lease")?.currentPhase === "check_cleanup_unresolved");
    assert.equal(store.hostSuspendedAttempts("submission-check-lease", "gate"), 1,
      "the excuse is recorded even though the lease blocked its retry");
    sleep.asleep = false;
    unresolvedLease = false;
    engine.resumeClearedCheckCleanup();
    const resumed = store.latestAttemptForNode("submission-check-lease", "gate")!;
    assert.equal(resumed.attempt, 4);
    assert.equal(resumed.state, "retry_wait", "two real attempts spent, so the node retries");
    assert.notEqual(store.getRun("run-check-lease")?.currentPhase, "infrastructure_error");
    clock = resumed.retryAt!;
    engine.wake();
    await waitFor(() => store.getRun("run-check-lease")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(runs, 4);
  assert.equal((store.latestAttemptForNode("submission-check-lease", "gate")!.output as Record<string, unknown>).status, "passed");
});

test("a CodeRabbit disconnect during a host sleep keeps its incomplete review for the retry", async () => {
  const id = "coderabbit-sleep";
  const submissionId = `submission-${id}`;
  const graph: PublishedWorkflowGraph = {
    ...budgetGraph,
    nodes: budgetGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node),
  };
  const store = seedSubmission(id, 5, graph);
  const yaml = { source: ".coderabbit.yaml" as const, enabled: true, state: "enabled" as const, digest: "a".repeat(64), diagnostic: "enabled" };
  const evidence = { ...context.evidence, coderabbit: yaml };
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence),
    fingerprint: id, status: "running",
  }, 4);
  const comparison = store.freezeCodeRabbitComparison(submissionId, {
    interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
    baseRef: "main", severity: "major", maxRuns: 1, timeoutMs: 2700000, ruleRevision: 1, empty: false, error: null,
  });
  const sleep = scriptedSleep();
  sleep.asleep = true;
  const engine = new WorkflowEngine(store, () => {}, {
    now: () => 9_000_000,
    hostSuspend: sleep.clock,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async () => ({
        kind: "exited", exitCode: 1, output: "", truncatedBytes: 0,
        review: {
          comparison, status: "incomplete",
          counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
          titles: [], diagnostic: "WebSocket closed", retryableConnection: true as const,
        },
      }),
    }),
  });
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    await waitFor(() => store.latestAttemptForNode(submissionId, "gate")?.state === "retry_wait");
  } finally {
    await engine.stop();
  }
  const failed = store.listAttempts(submissionId).find((attempt) => attempt.nodeId === "gate" && attempt.attempt === 1)!;
  assert.match(failed.error ?? "", /host was asleep during this check/);
  // The disconnect's review stays on the excused attempt, incomplete, as it would without a sleep.
  const kept = failed.output as { review?: { status?: string; diagnostic?: string } } | null;
  assert.equal(kept?.review?.status, "incomplete");
  assert.equal(kept?.review?.diagnostic, "WebSocket closed");
  assert.equal(store.hostSuspendedAttempts(submissionId, "gate"), 1);
  // The engine stopped with the retry still waiting. Every test shares this database, and the
  // next engine to start resumes a due retry, so leave none: an earlier copy of this one was
  // picked up by the following test's engine and ran its check runner a fifth time.
  assert.ok(store.cancelRun(`run-${id}`, "test finished"));
  assert.equal(store.latestAttemptForNode(submissionId, "gate")?.state, "cancelled");
});

test("a check runner that throws during a host sleep is retried without spending an attempt", async () => {
  const store = seedSubmission("check-throw-sleep");
  const sleep = scriptedSleep();
  sleep.asleep = true;
  let clock = 10_000_000;
  let runs = 0;
  // A throw out of the runner, not a returned result: the engine's own catch must excuse it.
  const engine = sleepEngine(store, sleep, () => clock, async () => {
    runs++;
    if (runs <= 3) throw new Error("check runtime lost its supervisor connection");
    return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
  });
  engine.start();
  try {
    engine.activateSubmission("submission-check-throw-sleep");
    for (let excused = 1; excused <= 3; excused++) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-check-throw-sleep", "gate");
        return latest?.attempt === excused + 1 && latest.state === "retry_wait";
      });
      if (excused === 3) sleep.asleep = false;
      clock = store.latestAttemptForNode("submission-check-throw-sleep", "gate")!.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-check-throw-sleep")?.status === "completed");
  } finally {
    await engine.stop();
  }
  // Three throws, as many as the node's whole infrastructure allowance, all excused.
  assert.equal(runs, 4);
  assert.equal(store.hostSuspendedAttempts("submission-check-throw-sleep", "gate"), 3);
  const first = store.listAttempts("submission-check-throw-sleep").find((attempt) => attempt.nodeId === "gate" && attempt.attempt === 1)!;
  assert.match(first.error ?? "", /host was asleep during this check.*lost its supervisor connection/);
  assert.equal(store.listEvents("run-check-throw-sleep").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
  const gate = store.latestAttemptForNode("submission-check-throw-sleep", "gate")!;
  assert.equal((gate.output as Record<string, unknown>).status, "passed");
});

/**
 * Persist three sleep-excused check attempts, the node's whole raw allowance, and stop the
 * engine with the fourth attempt waiting to retry. Returns that attempt and the clock.
 */
async function threeExcusedSleeps(id: string): Promise<{
  store: InstanceType<typeof WorkflowStore>;
  waiting: ReturnType<InstanceType<typeof WorkflowStore>["latestAttemptForNode"]>;
  clock: number;
}> {
  const store = seedSubmission(id);
  const sleep = scriptedSleep();
  sleep.asleep = true;
  let clock = 11_000_000;
  const engine = sleepEngine(store, sleep, () => clock, async () => (
    { kind: "infrastructure" as const, reason: CHECK_TIMEOUT }
  ));
  engine.start();
  try {
    engine.activateSubmission(`submission-${id}`);
    for (let excused = 1; excused <= 3; excused++) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode(`submission-${id}`, "gate");
        return latest?.attempt === excused + 1 && latest.state === "retry_wait";
      });
      if (excused < 3) {
        clock = store.latestAttemptForNode(`submission-${id}`, "gate")!.retryAt!;
        engine.wake();
      }
    }
  } finally {
    await engine.stop();
  }
  assert.equal(store.hostSuspendedAttempts(`submission-${id}`, "gate"), 3);
  return { store, waiting: store.latestAttemptForNode(`submission-${id}`, "gate"), clock };
}

/** A fresh engine over the same store, awake, whose check passes: the daemon after a restart. */
function restartedEngine(store: InstanceType<typeof WorkflowStore>, now: () => number, onRun: () => void) {
  return sleepEngine(store, scriptedSleep(), now, async () => {
    onRun();
    return { kind: "exited" as const, exitCode: 0, output: "42 passing\n", truncatedBytes: 0 };
  });
}

test("a restart that interrupts a check after excused sleeps retries it instead of blocking", async () => {
  const { store, waiting, clock } = await threeExcusedSleeps("restart-running");
  // The daemon died while attempt 4 was running: three excused tries, one real one in flight.
  assert.ok(store.claimAttempt(waiting!.id, null, null, clock), "attempt 4 is now running");
  let runs = 0;
  const engine = restartedEngine(store, () => clock, () => { runs++; });
  engine.start();
  try {
    // Recovery read the attempts actually spent (1), not the raw attempt number (4).
    const recovered = store.latestAttemptForNode("submission-restart-running", "gate")!;
    assert.equal(recovered.attempt, 5);
    assert.notEqual(store.getRun("run-restart-running")?.currentPhase, "infrastructure_error");
    assert.equal(store.getAttempt(waiting!.id)?.error, "Interrupted by daemon restart");
    await waitFor(() => store.getRun("run-restart-running")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(runs, 1);
  assert.equal((store.latestAttemptForNode("submission-restart-running", "gate")!.output as Record<string, unknown>).status, "passed");
});

test("a restart that finds a failed check after excused sleeps retries it instead of blocking", async () => {
  const { store, waiting, clock } = await threeExcusedSleeps("restart-errored");
  // The daemon died between a real failure on attempt 4 and queueing its retry.
  store.finishAttempt(waiting!.id, { state: "error", error: CHECK_TIMEOUT }, clock);
  let runs = 0;
  const engine = restartedEngine(store, () => clock, () => { runs++; });
  engine.start();
  try {
    const recovered = store.latestAttemptForNode("submission-restart-errored", "gate")!;
    assert.equal(recovered.attempt, 5);
    assert.equal(store.getRun("run-restart-errored")?.status === "blocked", false,
      "one spent attempt of three is not exhausted");
    assert.equal(store.listEvents("run-restart-errored").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
    await waitFor(() => store.getRun("run-restart-errored")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(runs, 1);
});

test("a long healthy round stays out of the Inbox, and lost or overdue work still reaches it", async () => {
  const MIN = 60_000;
  const start = 1_000 * MIN;
  let now = start;
  let asleep = 0;
  const store = seedSubmission("live");
  let releaseCommand!: () => void;
  let releaseReview!: () => void;
  const commandHeld = new Promise<void>(resolve => { releaseCommand = resolve; });
  const reviewHeld = new Promise<void>(resolve => { releaseReview = resolve; });
  const reviewer = scriptedRunner(() => "pass");
  const engine = new WorkflowEngine(store, () => {}, {
    now: () => now,
    hostSuspend: { mark: () => ({ at: now, suspendedMs: asleep }), suspendedMsSince: mark => asleep - mark.suspendedMs },
    concurrency: 3,
    resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    runnerFor: id => ({ ...reviewer(id), run: async (...args) => { await reviewHeld; return reviewer(id).run(...args); } }),
    checkDeps: attempt => ({
      checkoutSubpath: async () => null,
      execute: async request => {
        attempt.onCommandStart?.(request.timeoutMs!);
        await commandHeld;
        return { kind: "exited" as const, exitCode: 0, output: "ok", truncatedBytes: 0 };
      },
    }),
  });
  const stall = (minute: number, owner = engine) => {
    now = start + minute * MIN;
    const run = { ...store.runSummary("run-live")!, bindingState: "active" as const };
    return workflowRunAttention(run, {
      now, thresholdMs: 15 * MIN, work: () => owner.runWork(run.id),
      session: { id: run.sessionId!, state: "idle", lastActivity: start, noteKey: run.noteKey },
    });
  };
  engine.start();
  engine.activateSubmission("submission-live");
  try {
    await waitFor(() => store.listAttempts("submission-live").filter(item => item.state === "running").length === 2);
    now = start + 9 * MIN;
    releaseReview();
    await waitFor(() => store.listAttempts("submission-live").some(item => item.nodeId === "p1" && item.state === "completed"));
    assert.equal(store.getRun("run-live")!.updatedAt, start, "finishing a step does not move the run row");

    // The reported case: the test command is still running after the threshold.
    assert.equal(stall(16), null);
    assert.equal(stall(74), null, "inside the 60-minute limit plus the 15-minute interval");

    const overdue = stall(76);
    assert.equal(overdue?.since, start + 60 * MIN);
    assert.equal(overdue?.cause, "a step has been past its time limit");
    asleep = 30 * MIN;
    assert.equal(stall(76), null, "time the host slept does not count against the step");

    // Same durable rows, but a process that is not running them.
    const other = new WorkflowEngine(store);
    assert.equal(stall(23, other), null);
    assert.equal(stall(25, other)?.since, start + 9 * MIN);
  } finally {
    releaseCommand();
    await waitFor(() => store.getRun("run-live")?.status === "completed");
    await engine.stop();
  }
});

/**
 * The daemon's check slots bound local builds, so a CodeRabbit review is not a member of them:
 * its work runs on the vendor's side, and an attempt that waited for a slot only to be skipped
 * (no `.coderabbit.yaml`) or only to ship a diff elsewhere sat "queued" behind unrelated
 * `test` runs for tens of minutes. Every case below saturates the one slot first.
 */
const coderabbitGraph: PublishedWorkflowGraph = {
  ...budgetGraph,
  nodes: budgetGraph.nodes.map((node) => node.kind === "check" ? { ...node, slot: "coderabbit" } : node),
};

for (const path of ["runner exception", "infrastructure retry", "connection retry"] as const) {
  test(`CodeRabbit ${path} records execution errors through retry exhaustion`, async (t) => {
    const id = `cr-${path.replaceAll(" ", "-")}`;
    const runId = `run-${id}`;
    const submissionId = `submission-${id}`;
    const graph: PublishedWorkflowGraph = {
      nodes: coderabbitGraph.nodes.filter((node) => node.kind !== "persona" && node.kind !== "all_pass"),
      edges: [
        { id: "s-gate", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
        { id: "gate-pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "gate-fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    };
    const store = seedSubmission(id, 5, graph);
    const yaml = { source: ".coderabbit.yaml" as const, enabled: true, state: "enabled" as const, digest: "a".repeat(64), diagnostic: "enabled" };
    const evidence = { ...context.evidence, coderabbit: yaml };
    store.updateSubmissionCapture(submissionId, {
      context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence), fingerprint: id, status: "running",
    }, 4);
    const comparison = store.freezeCodeRabbitComparison(submissionId, {
      interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
      baseRef: "main", severity: "major", maxRuns: 1, timeoutMs: 60_000, ruleRevision: 1, empty: false, error: null,
    });
    const cleanupError = "CodeRabbit execution reservation could not be released";
    const connectionError = "CodeRabbit connection failed: WebSocket closed";
    const cause = path === "runner exception" ? cleanupError : path === "connection retry" ? connectionError : CHECK_TIMEOUT;
    if (path === "runner exception") {
      const release = store.releaseCheckRun.bind(store);
      // CodeRabbit handles executor exceptions itself. A failure in its finally block reaches the engine's catch.
      t.mock.method(store, "releaseCheckRun", (attemptId: string, slot: string) => {
        release(attemptId, slot);
        throw new Error(cleanupError);
      });
    }
    let clock = Date.now();
    const engine = new WorkflowEngine(store, () => {}, {
      now: () => clock,
      retryBaseMs: 1,
      runnerFor: scriptedRunner(() => "pass"),
      resolveExecution: passingExecution,
      workflowPolicy: checkPolicy,
      workflowCommand: catalogFor(1),
      checkDeps: () => ({
        codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
        execute: async () => path === "connection retry" ? {
          kind: "exited", exitCode: 1, output: "", truncatedBytes: 0,
          review: {
            comparison, status: "incomplete",
            counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
            titles: [], diagnostic: cause, retryableConnection: true,
          },
        } : { kind: "infrastructure", reason: CHECK_TIMEOUT, cleanupFailed: true },
      }),
    });
    engine.start();
    try {
      engine.activateSubmission(submissionId);
      for (const attemptNumber of [1, 2]) {
        await waitFor(() => {
          const latest = store.latestAttemptForNode(submissionId, "gate");
          return latest?.attempt === attemptNumber + 1 && latest.state === "retry_wait";
        });
        const retry = store.latestAttemptForNode(submissionId, "gate")!;
        assert.ok(retry.retryAt! > clock);
        clock = retry.retryAt!;
        engine.wake();
      }
      await waitFor(() => store.getRun(runId)?.status === "blocked");
    } finally {
      await engine.stop();
    }

    const detail = store.runDetail(runId)!;
    const attempts = detail.attempts.filter((attempt) => attempt.nodeId === "gate");
    assert.deepEqual(attempts.map((attempt) => attempt.state), ["error", "error", "error"]);
    for (const attempt of attempts) {
      const output = attempt.output as Record<string, unknown> | null;
      assert.equal(output?.codeRabbitExecutionError, true, `attempt ${attempt.attempt}`);
      assert.equal(output?.changesRequested, undefined);
      assert.equal(attempt.verdict, null);
      assert.ok(attempt.error?.includes(cause));
    }
    const phase = path === "connection retry" ? "command_action_required" : "infrastructure_error";
    assert.equal(detail.run.currentPhase, phase);
    assert.equal(store.checkRunsSpent(runId, "coderabbit", null), 0);
    assert.equal(detail.deliveries.length, 0);
    assert.ok(!detail.receipts.some((receipt) => receipt.edgeId === "gate-fail"));
    const summary = detail.summary;
    const attention = workflowRunAttention(summary, {
      now: clock, thresholdMs: 15 * 60_000, gateState: detail.run.gateState,
      session: { id: summary.sessionId!, state: "idle", lastActivity: clock, noteKey: summary.noteKey },
    });
    assert.ok(attention);
    const ledger = workflowStageLedger({ ...detail, summary: { ...summary, attention } }, {
      redact: (text) => text, readArtifact: () => ({ state: "unavailable" }),
    });
    assert.ok(ledger);
    const stage = ledger.stages.find(({ members }) => members.some((member) => member.slot === "coderabbit"));
    const member = stage?.members.find((row) => row.slot === "coderabbit");
    assert.equal(stage?.status, "Failed");
    assert.equal(member?.status, "Command failed to run");
    assert.equal(member.failure?.reason, path === "connection retry" ? "command_action_required"
      : path === "infrastructure retry" ? "timeout" : "execution_error");
    assert.ok(member.failure?.description.includes(cause));
    if (path === "connection retry") assert.match(member.failure!.description, /Automatic connection retry limit reached/);
  });
}

/** Takes the only check slot and keeps it until `release`, as another run's long `test` would. */
async function occupyCheckSlot(schedule: ReturnType<typeof createCheckScheduler>) {
  let release!: () => void;
  let occupied!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const taken = new Promise<void>((resolve) => { occupied = resolve; });
  const occupant = schedule(async () => { occupied(); await held; });
  await taken;
  return { release, done: occupant };
}

test("a CodeRabbit gate with no YAML settles while every check slot is occupied", async () => {
  const store = seedSubmission("cr-skip-occupied", 5, coderabbitGraph);
  const schedule = createCheckScheduler(1);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    checkSchedule: schedule,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({}),
  });
  const slot = await occupyCheckSlot(schedule);
  engine.start();
  try {
    engine.activateSubmission("submission-cr-skip-occupied");
    await waitFor(() => store.latestAttemptForNode("submission-cr-skip-occupied", "gate")?.state === "completed", 3_000);
    assert.equal(gateOutcome(store, "submission-cr-skip-occupied").status, "skipped");
  } finally {
    slot.release();
    await slot.done;
    await engine.stop();
  }
});

test("an enabled CodeRabbit gate really executes while every check slot is occupied", async () => {
  const id = "cr-run-occupied";
  const submissionId = `submission-${id}`;
  const store = seedSubmission(id, 5, coderabbitGraph);
  const yaml = { source: ".coderabbit.yaml" as const, enabled: true, state: "enabled" as const, digest: "a".repeat(64), diagnostic: "enabled" };
  const evidence = { ...context.evidence, coderabbit: yaml };
  store.updateSubmissionCapture(submissionId, {
    context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence),
    fingerprint: id, status: "running",
  }, 4);
  const comparison = store.freezeCodeRabbitComparison(submissionId, {
    interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
    baseRef: "main", severity: "major", maxRuns: 1, timeoutMs: 2700000, ruleRevision: 1, empty: false, error: null,
  });
  const schedule = createCheckScheduler(1);
  const executions: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    checkSchedule: schedule,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: ({ nodeId }) => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async () => {
        executions.push(nodeId);
        return {
          kind: "exited" as const, exitCode: 0, output: "", truncatedBytes: 0,
          review: {
            comparison, status: "complete" as const,
            counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
            titles: [], diagnostic: "Complete review",
          },
        };
      },
    }),
  });
  const slot = await occupyCheckSlot(schedule);
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    await waitFor(() => store.latestAttemptForNode(submissionId, "gate")?.state === "completed", 3_000);
    assert.deepEqual(executions, ["gate"]);
    assert.equal(gateOutcome(store, submissionId).status, "passed");
  } finally {
    slot.release();
    await slot.done;
    await engine.stop();
  }
});

test("a check slot still queues a local Command while it is occupied", async () => {
  const store = seedSubmission("cr-control-occupied");
  const schedule = createCheckScheduler(1);
  let executed = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    checkSchedule: schedule,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: () => ({
      checkoutSubpath: async () => null,
      execute: async () => { executed++; return { kind: "exited" as const, exitCode: 0, output: "", truncatedBytes: 0 }; },
    }),
  });
  const slot = await occupyCheckSlot(schedule);
  engine.start();
  try {
    engine.activateSubmission("submission-cr-control-occupied");
    await waitFor(() => store.latestAttemptForNode("submission-cr-control-occupied", "p1")?.state === "completed");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(store.latestAttemptForNode("submission-cr-control-occupied", "gate")?.state, "queued");
    assert.equal(executed, 0);
    slot.release();
    await waitFor(() => store.latestAttemptForNode("submission-cr-control-occupied", "gate")?.state === "completed");
    assert.equal(executed, 1);
  } finally {
    slot.release();
    await slot.done;
    await engine.stop();
  }
});

test("a running CodeRabbit review leaves the only check slot free for a local Command", async () => {
  // The other direction of the isolation above: a review that bypassed the queue but still
  // counted itself against the slots would pass every saturated-slot case. So the review is
  // started FIRST, with the slot free, and held open; only then does a local Command arrive,
  // and it must get the slot while the review is still running.
  const id = "cr-leaves-slot";
  const reviewSubmission = `submission-${id}-review`;
  const localSubmission = `submission-${id}-local`;
  const store = seedSubmission(`${id}-review`, 5, coderabbitGraph);
  seedSubmission(`${id}-local`);
  const yaml = { source: ".coderabbit.yaml" as const, enabled: true, state: "enabled" as const, digest: "a".repeat(64), diagnostic: "enabled" };
  const evidence = { ...context.evidence, coderabbit: yaml };
  store.updateSubmissionCapture(reviewSubmission, {
    context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence),
    fingerprint: id, status: "running",
  }, 4);
  const comparison = store.freezeCodeRabbitComparison(reviewSubmission, {
    interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
    baseRef: "main", severity: "major", maxRuns: 1, timeoutMs: 2700000, ruleRevision: 1, empty: false, error: null,
  });
  const schedule = createCheckScheduler(1);
  let releaseReview!: () => void;
  const reviewHeld = new Promise<void>((resolve) => { releaseReview = resolve; });
  const started: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    checkSchedule: schedule,
    runnerFor: scriptedRunner(() => "pass"),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: catalogFor(1),
    checkDeps: ({ runId }) => ({
      checkoutSubpath: async () => null,
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async () => {
        started.push(runId ?? "");
        if (runId !== `run-${id}-review`) return { kind: "exited" as const, exitCode: 0, output: "", truncatedBytes: 0 };
        await reviewHeld;
        return {
          kind: "exited" as const, exitCode: 0, output: "", truncatedBytes: 0,
          review: {
            comparison, status: "complete" as const,
            counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 },
            titles: [], diagnostic: "Complete review",
          },
        };
      },
    }),
  });
  engine.start();
  try {
    engine.activateSubmission(reviewSubmission);
    await waitFor(() => started.includes(`run-${id}-review`));
    // The review is running and unfinished, and the slot has never been taken. Now a local
    // Command arrives and must get it.
    engine.activateSubmission(localSubmission);
    await waitFor(() => store.latestAttemptForNode(localSubmission, "gate")?.state === "completed", 3_000);
    assert.equal(store.latestAttemptForNode(reviewSubmission, "gate")?.state, "running");
    assert.deepEqual([...started].sort(), [`run-${id}-local`, `run-${id}-review`]);
  } finally {
    releaseReview();
    await waitFor(() => store.getRun(`run-${id}-review`)?.status === "completed");
    await engine.stop();
  }
});
