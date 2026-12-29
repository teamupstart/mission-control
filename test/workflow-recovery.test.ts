import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowManagerOptions } from "../src/server/workflows/manager.ts";
import { stageExceptionOffer, type WorkflowStageException } from "../src/shared/workflow-stage-exceptions.ts";
import { HomeDispatchInboxSchema, SCOPED_STAGE_FIX_CONTRACT } from "../src/shared/home-dispatch.ts";
import { workflowItemId } from "../src/shared/home-dispatch-inbox.ts";
import { WorkflowContextSnapshotSchema } from "../src/shared/protocol.ts";
import { DEFAULT_WORKFLOW_POLICY, emptyWorkflowCommandView, isVerdictNode, verdictAuthor } from "../src/shared/workflow.ts";
import type {
  PublishedWorkflowGraph,
  WorkflowContextSnapshot,
  WorkflowEdgeReceipt,
} from "../src/shared/workflow.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { deferred } from "./helpers/deferred.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-recovery-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { readWorkflowContextRaw, fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { provisionSessionScoutCredential } = await import("../src/server/scouts/submission-auth.ts");

const snapshot = {
  sourcePersonaId: "p",
  sourceRevision: 1,
  name: "Reviewer",
  description: "",
  guidanceMarkdown: "Review the work.",
  runner: "claude" as const,
  model: "fake",
};
const graph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "p", kind: "persona", persona: snapshot, position: { x: 100, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
  ],
  edges: [
    { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
    { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};
const context: WorkflowContextSnapshot = {
  primaryGoal: { rawPrompt: "recover safely", refined: null, sourceNoteKey: "note" },
  humanDecisions: [],
  constraints: [],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "abc",
    diffFingerprint: "diff",
    diff: "",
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

function seedVersion(workflowId: string, versionId: string, publishedGraph = graph): void {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(workflowId, workflowId, workflowId, defaults, versionId);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(versionId, workflowId, JSON.stringify(publishedGraph), defaults);
}

function seed(): InstanceType<typeof WorkflowStore> {
  seedVersion("w", "v");
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: "b",
    workflowVersionId: "v",
    noteKey: "note",
    sessionId: "session",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  store.createInitialSubmission(
    { id: "run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "manual:b:req", now: 2 },
    { id: "sub", triggerSource: "manual", triggerKey: "manual:b:req", context: {}, evidence: {}, now: 2 },
  );
  store.updateSubmissionCapture("sub", {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: "fingerprint",
    status: "running",
  }, 3);
  store.setRunState("run", "running", "persona_review", null, 3);
  store.insertAttempt({
    id: "interrupted",
    submissionId: "sub",
    nodeId: "p",
    attempt: 1,
    state: "queued",
    persona: snapshot,
    inputFingerprint: "fingerprint:p",
    now: 3,
  });
  store.claimAttempt("interrupted", "claude", "fake", 4);
  store.insertLlmCall({
    id: "call",
    runId: "run",
    submissionId: "sub",
    nodeAttemptId: "interrupted",
    purpose: "persona_review",
    runner: "claude",
    model: "fake",
    attempt: 1,
    state: "running",
    startedAt: 4,
    finishedAt: null,
    durationMs: null,
    inputBytes: 10,
    outputBytes: 0,
    costUsd: null,
    errorCode: null,
  });
  return store;
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for recovery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("restart interrupts fresh calls, retries safely, and never duplicates receipts", async () => {
  const store = seed();
  const fake: LlmRunner = {
    id: "claude",
    label: "fake",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(_prompt, options) {
      assert.equal(options?.grant, undefined);
      return JSON.stringify({
        verdict: "pass",
        summary: "approved",
        approvalDetails: { reason: "safe", evidence: [] },
        confidence: 1,
      });
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake", source: "config" },
    }),
    retryBaseMs: 1,
  });
  engine.start();
  await waitFor(() => store.getRun("run")?.status === "completed");
  await engine.stop();
  assert.equal(store.getAttempt("interrupted")?.state, "error");
  assert.equal(store.attemptForNode("sub", "p", 2)?.state, "completed");
  const call = openDb().prepare(`SELECT state, error_code FROM workflow_llm_calls WHERE id = 'call'`).get() as {
    state: string;
    error_code: string;
  };
  assert.equal(call.state, "interrupted");
  assert.equal(call.error_code, "daemon_restart");
  assert.equal(
    store.listReceipts("sub").filter((receipt: WorkflowEdgeReceipt) => receipt.edgeId === "p-pass").length,
    1,
  );
});

test("a missing immutable version fails visibly instead of reading the current draft", async () => {
  const store = new WorkflowStore();
  openDb().prepare(`UPDATE workflow_runs SET workflow_version_id = 'missing', status = 'running' WHERE id = 'run'`).run();
  const engine = new WorkflowEngine(store);
  engine.start();
  await engine.stop();
  assert.equal(store.getRun("run")?.status, "failed");
  assert.equal(store.getRun("run")?.currentPhase, "missing_workflow_version");
  assert.equal(store.runDetail("run")?.version, null);
});

test("manager startup preserves prepared packets and makes every surviving send uncertain before engine recovery", async () => {
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: "delivery-recovery-binding",
    workflowVersionId: "v",
    noteKey: "delivery-recovery-session",
    sessionId: "delivery-recovery-session",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 20,
  });
  store.createInitialSubmission(
    {
      id: "delivery-recovery-run",
      binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: "manual:delivery-recovery",
      now: 21,
    },
    {
      id: "delivery-recovery-sub",
      triggerSource: "manual",
      triggerKey: "manual:delivery-recovery",
      context: {},
      evidence: {},
      now: 21,
    },
  );
  const prepared = store.prepareDelivery({
    id: "delivery-prepared",
    runId: "delivery-recovery-run",
    submissionId: "delivery-recovery-sub",
    kind: "persona_feedback",
    sessionId: "delivery-recovery-session",
    noteKey: "delivery-recovery-session",
    payload: "safe to resume",
    payloadSha256: "b".repeat(64),
  }).delivery;
  const sending = store.prepareDelivery({
    id: "delivery-sending",
    runId: "delivery-recovery-run",
    submissionId: "delivery-recovery-sub",
    kind: "persona_feedback",
    sessionId: "delivery-recovery-session",
    noteKey: "delivery-recovery-session",
    payload: "outcome unknown",
    payloadSha256: "c".repeat(64),
  }).delivery;
  store.claimDeliverySend(sending.id);
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "delivery-recovery-session",
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 92,
    tty: "tty-delivery-recovery",
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession]);
  const manager = new WorkflowManager(registry, store);
  manager.start();
  assert.equal(store.getDelivery(prepared.id)?.state, "prepared");
  assert.equal(store.getDelivery(sending.id)?.state, "uncertain");
  assert.equal(store.getRun("delivery-recovery-run")?.currentPhase, "delivery_uncertain");
  await manager.stop();
});

type ScopedRoundOptions = {
  optional?: boolean; finding?: boolean; proof?: "judge" | "check"; publication?: boolean;
  target?: "judge" | "command"; proofFirst?: boolean; actionBeforePublication?: boolean;
  parallelProof?: boolean;
  stagedEvidence?: boolean;
  priorExclusion?: boolean;
  checkout?: ReturnType<typeof gitCheckout>;
  session?: { registry: InstanceType<typeof Registry>; binding: { sessionId: string | null } };
};

function scopedGraph({ optional = true, proof = "judge", publication = false, target: targetKind = "judge",
  proofFirst = false, actionBeforePublication = false, parallelProof = false,
  priorExclusion = false }: ScopedRoundOptions = {}): PublishedWorkflowGraph {
  const member = { id: "p", position: { x: 100, y: 0 }, optionalForRecovery: optional };
  const target: PublishedWorkflowGraph["nodes"][number] = targetKind === "judge"
    ? { ...member, kind: "persona", persona: snapshot }
    : { ...member, kind: "check", slot: "build" };
  const position = { x: 200, y: 0 };
  const remaining: PublishedWorkflowGraph["nodes"][number] = proof === "judge"
    ? { id: "proof", kind: "persona", persona: { ...snapshot, name: "Required reviewer" }, position }
    : { id: "proof", kind: "check", slot: "build", position };
  const [first, last] = proofFirst ? [remaining, target] : [target, remaining];
  return {
    nodes: [
      graph.nodes[0]!,
      ...(priorExclusion ? [{ id: "lint", kind: "check" as const, slot: "lint" as const, position: { x: 50, y: 0 } }] : []),
      target, remaining,
      ...(actionBeforePublication ? [{
        id: "checkpoint", kind: "session_action" as const, position: { x: 270, y: 0 },
        action: { sourceSessionActionId: "fixture-checkpoint", sourceRevision: 1, name: "Capture checkpoint",
          description: "", promptMarkdown: "Record the checkpoint", requiredSkillId: null,
          completion: { kind: "session_turn" as const } },
      }] : []),
      ...(publication ? [{
        id: "pr", kind: "session_action" as const, position: { x: 300, y: 0 },
        action: {
          sourceSessionActionId: "builtin:pull-request", sourceRevision: 1, name: "Pull Request",
          description: "", promptMarkdown: "Open the pull request", requiredSkillId: null,
          completion: { kind: "pull_request" as const },
        },
      }] : []),
      { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
    ],
    edges: [
      { ...graph.edges[0]!, target: priorExclusion ? "lint" : first.id },
      ...(priorExclusion ? [
        { id: "lint-pass", source: "lint", sourcePort: "pass" as const, target: first.id, targetPort: "activate" as const },
        { id: "lint-fail", source: "lint", sourcePort: "fail" as const, target: "session", targetPort: "return_for_changes" as const },
      ] : []),
      graph.edges[2]!,
      parallelProof
        ? { id: "parallel-proof", source: "session", sourcePort: "submitted", target: last.id, targetPort: "activate" }
        : { id: "first-pass", source: first.id, sourcePort: "pass", target: last.id, targetPort: "activate" },
      { id: "proof-fail", source: "proof", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      publication
        ? { id: "last-pass", source: parallelProof ? first.id : last.id, sourcePort: "pass", target: actionBeforePublication ? "checkpoint" : "pr", targetPort: "activate" }
        : { id: "last-pass", source: parallelProof ? first.id : last.id, sourcePort: "pass", target: "end", targetPort: "terminal" },
      ...(actionBeforePublication ? [{ id: "checkpoint-pr", source: "checkpoint", sourcePort: "complete" as const,
        target: "pr", targetPort: "activate" as const }] : []),
      ...(publication ? [{ id: "publish-end", source: "pr", sourcePort: "complete" as const,
        target: "end", targetPort: "terminal" as const }] : []),
    ],
  };
}

function gitCheckout() {
  const cwd = realpathSync(tempDir("scoped-recovery-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message);
  git("init", "-q");
  commit("Initial checkout");
  return { cwd, commit };
}

function stageScopedProof(manager: InstanceType<typeof WorkflowManager>, sessionId: string, clientItemId: string) {
  return manager.stageAgentEvidence(sessionId, {
    images: [], commandOutputs: [{ kind: "command", clientItemId, command: "verify", output: "passed",
      exitCode: 0, caption: "Scoped proof", repositoryScope: "all" }],
  });
}

async function seedScopedRound(t: TestContext, name: string, options: ScopedRoundOptions) {
  const store = new WorkflowStore();
  const checkout = options.checkout ?? gitCheckout();
  const registry = options.session?.registry ?? new Registry();
  const sessionId = options.session?.binding.sessionId ?? `session-${name}`;
  if (!options.session) registry.applyDiscovery([{
    syntheticId: sessionId, agent: "claude", name, nameSource: "process", cwd: checkout.cwd,
    gitBranch: null, gitRoot: checkout.cwd, repoRoot: checkout.cwd, pid: 93, tty: `tty-${name}`,
    terminals: [], startedAt: 1, agentSessionId: `conversation-${name}`,
  } as DiscoveredSession]);
  const noteKey = noteKeyFor(registry.getSession(sessionId)!);
  const versionId = `version-${name}`;
  const published = scopedGraph(options);
  seedVersion(`workflow-${name}`, versionId, published);
  const binding = store.insertBinding({
    id: `binding-${name}`, workflowVersionId: versionId, noteKey, sessionId, sessionAgent: "claude", sessionName: name,
    sessionCwd: checkout.cwd, sessionRepoRoot: checkout.cwd, triggerMode: "manual", deliveryMode: "preview",
    ...(options.session ? { repoRoot: checkout.cwd } : {}),
    maxRepairRounds: 1, now: 99,
  });
  const runId = `run-${name}`;
  const firstId = `first-${name}`;
  const failedId = `failed-${name}`;
  const now = Date.now();
  store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: firstId, now },
    { id: firstId, triggerSource: "manual", triggerKey: firstId, context: {}, evidence: {}, now },
  );
  if (options.finding) {
    store.insertAttempt({ id: `finding-${name}`, submissionId: firstId, nodeId: "p", attempt: 1,
      state: "queued", persona: snapshot, inputFingerprint: "finding", now });
    assert.ok(store.claimAttempt(`finding-${name}`, "claude", "fake", now));
    store.finishAttempt(`finding-${name}`, { state: "completed", verdict: { verdict: "fail", summary: "Fix the migration" } }, now);
  }
  store.setSubmissionState(firstId, "failed", now);
  const capture = await readWorkflowContextRaw(registry, binding, [], [], store.getRun(runId)?.intent, published);
  if (options.stagedEvidence) {
    const manager = new WorkflowManager(registry, store);
    t.after(() => manager.stop());
    const staged = await stageScopedProof(manager, sessionId, "original-proof");
    assert.ok(staged.generation > 0);
    capture.context.evidence.stagedImageGeneration = staged.generation;
  }
  store.createRepairSubmission({ id: failedId, runId, round: 2, triggerSource: "manual", triggerKey: failedId,
    context: workflowJson(capture.context), evidence: workflowJson(capture.context.evidence), now });
  if (!options.checkout) t.after(() => rmSync(checkout.cwd, { recursive: true, force: true }));
  return { ...checkout, store, registry, binding, versionId, runId, firstId, failedId };
}

async function seedScopedStop(t: TestContext, name: string, options: ScopedRoundOptions = {}) {
  const fixture = await seedScopedRound(t, name, options);
  const { store, runId, failedId } = fixture;
  const now = Date.now();
  const failedAttemptId = `failed-attempt-${name}`;
  store.insertAttempt({ id: failedAttemptId, submissionId: failedId, nodeId: "p", attempt: 1,
    state: "queued", persona: snapshot, inputFingerprint: "provider-error", now });
  store.finishAttempt(failedAttemptId, { state: "error", error: "provider disconnected", failureKind: "judge_provider" }, now);
  store.setSubmissionState(failedId, "failed", now);
  store.setRunState(runId, "blocked", "infrastructure_error", { nodeId: "p", failedAttemptId, error: "provider disconnected" }, now);
  return { ...fixture, failedAttemptId };
}

function scopedEngine(onReview: (prompt: string) => void | Promise<void> = () => {}): NonNullable<WorkflowManagerOptions["engine"]> {
  const fake: LlmRunner = {
    id: "claude", label: "fake", runInThread: null, structuredOutput: null,
    sandbox: null, price: () => null, litter: null, killLiveRuns() {},
    async run(prompt) {
      await onReview(prompt);
      return JSON.stringify({ verdict: "pass", summary: "approved",
        approvalDetails: { reason: "verified", evidence: [] }, confidence: 1 });
    },
  };
  return {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake", source: "config" },
    }),
  };
}

function mutationState(store: InstanceType<typeof WorkflowStore>, runId: string) {
  const run = store.getRun(runId)!;
  return {
    disabled: run.disabledNodeIds,
    budget: run.maxRepairRounds,
    submissions: store.listSubmissions(runId),
    exceptions: store.stageExceptions(runId),
  };
}

function reserveScopedRerun(fixture: Awaited<ReturnType<typeof seedScopedStop>>): WorkflowStageException {
  const { runId, store, versionId, failedId, failedAttemptId, cwd } = fixture;
  const run = store.getRun(runId)!;
  const failed = store.getAttempt(failedAttemptId);
  const nodes = store.getWorkflowVersionById(versionId)?.graph.nodes ?? [];
  const node = nodes.find(candidate => candidate.id === failed?.nodeId);
  assert.ok(failed?.failureKind && node && isVerdictNode(node));
  const excludedNodeIds = run.disabledNodeIds ?? [];
  const exclusions = nodes.filter(isVerdictNode).filter(candidate => excludedNodeIds.includes(candidate.id)).map(verdictAuthor);
  const operation: WorkflowStageException = {
    runId, requestId: `request-${runId}`, submissionId: `reserved-${runId}`, failedSubmissionId: failedId,
    versionId, stopKey: "fixture-stop", revision: run.updatedAt, nodeId: node.id, name: verdictAuthor(node),
    failedAttemptId, reason: failed.failureKind, repoRoot: cwd, checkout: cwd,
    round: 3, failedRound: 2, grant: 1, acceptedAt: Date.now(), actor: "operator", surface: "inbox",
    exclusions, excludedNodeIds,
  };
  store.reserveStageException(operation, run, `trigger-${runId}`);
  return operation;
}

test("the manager restarts an accepted exception in its reserved round without a second grant", async (t) => {
  const fixture = await seedScopedStop(t, "scoped-restart");
  const { runId, store, registry, firstId, failedId } = fixture;
  const operation = reserveScopedRerun(fixture);
  assert.throws(() => store.reserveStageException(operation, store.getRun(runId)!, `trigger-${runId}`));
  const restartStore = new WorkflowStore();
  assert.deepEqual(restartStore.stageExceptionForRequest(runId, operation.requestId), operation);
  assert.deepEqual(restartStore.pendingStageExceptions(), [operation.submissionId]);

  let reviewCalls = 0;
  const manager = new WorkflowManager(registry, restartStore, {
    compactContext: async raw => fallbackWorkflowContext(raw, null),
    engine: scopedEngine(() => { reviewCalls++; }),
  });
  // Recovery applies the already accepted operation even with the preview off.
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", false);
  t.after(() => manager.stop());
  manager.start();
  await waitFor(() => restartStore.getRun(runId)?.status === "completed", 8_000);
  assert.deepEqual(restartStore.pendingStageExceptions(), []);
  assert.equal(restartStore.getSubmission(operation.submissionId)?.status, "completed");
  assert.deepEqual(restartStore.getRun(runId)?.disabledNodeIds, ["p"]);
  assert.equal(restartStore.getRun(runId)?.maxRepairRounds, 2);
  assert.deepEqual(restartStore.listSubmissions(runId).map(submission => submission.id), [firstId, failedId, operation.submissionId]);
  const events = restartStore.listEvents(runId).map(event => event.kind);
  assert.equal(events.filter(kind => kind === "repair_rounds_granted").length, 1);
  assert.ok(events.includes("capture_interrupted"));
  assert.ok(events.includes("capture_resumed"));
  assert.equal(reviewCalls, 1);
});

test("a stage exception keeps one capture owner across GitHub quota waits", async t => {
  const { StackDiffBaseError } = await import("../src/server/stacking/diff-base.ts");
  const fixture = await seedScopedStop(t, "scoped-quota");
  const operation = reserveScopedRerun(fixture);
  let reads = 0;
  const manager = new WorkflowManager(fixture.registry, fixture.store, {
    resumptionIntervalMs: 25,
    readContextRaw: async () => {
      reads++;
      throw new StackDiffBaseError("rate limit", { kind: "primary", retryAt: Date.now() + 400, skipped: false });
    },
    engine: scopedEngine(),
  });
  t.after(() => manager.stop());
  manager.start();
  await waitFor(() => reads > 0, 8_000);
  assert.ok(manager.replayHeadlessStageException(operation.runId, operation.requestId, operation.nodeId, () => true)?.ok);
  await waitFor(() => fixture.store.getRun(operation.runId)?.currentPhase === "capture_error", 8_000);
  assert.equal(reads, 3, "periodic sweeps and replays must share the original three attempts");
  assert.equal(fixture.store.getSubmission(operation.submissionId)?.status, "failed");
});

test("an interrupted sibling reservation resumes when the shared capture lock clears", async (t) => {
  const first = await seedScopedStop(t, "scoped-lock-first");
  const checkout = gitCheckout();
  t.after(() => rmSync(checkout.cwd, { recursive: true, force: true }));
  first.registry.upsertTask(mkTask({
    id: "scoped-lock-task", status: "running", sessionId: first.binding.sessionId, repoRoot: first.cwd,
    worktreePath: first.cwd,
    extraRepos: [{ repoRoot: checkout.cwd, worktreePath: checkout.cwd, branch: null, provider: "git",
      worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }],
  }));
  const second = await seedScopedStop(t, "scoped-lock-second", { checkout, session: first });
  const operations = [reserveScopedRerun(first), reserveScopedRerun(second)];
  const release = deferred();
  const captures: string[] = [];
  const manager = new WorkflowManager(first.registry, first.store, {
    resumptionIntervalMs: 25,
    readContextRaw: async (...args) => {
      captures.push(args[1].id);
      await release.promise;
      return readWorkflowContextRaw(...args);
    },
    compactContext: async raw => fallbackWorkflowContext(raw, null),
    engine: scopedEngine(),
  });
  t.after(async () => {
    release.resolve();
    await manager.stop();
  });
  manager.start();
  await waitFor(() => captures.length > 0, 8_000);
  assert.equal(first.binding.noteKey, second.binding.noteKey);
  assert.equal(captures.length, 1);
  const deferredOperation = operations.find(operation => first.store.getRun(operation.runId)?.currentPhase === "capture_interrupted");
  assert.ok(deferredOperation);
  assert.equal(first.store.getSubmission(deferredOperation.submissionId)?.status, "failed");
  release.resolve();
  await waitFor(() => operations.every(operation => first.store.getRun(operation.runId)?.status === "completed"), 30_000);
  assert.deepEqual(new Set(captures), new Set([first.binding.id, second.binding.id]));
  for (const operation of operations) {
    assert.equal(first.store.getSubmission(operation.submissionId)?.status, "completed");
    assert.equal(first.store.listEvents(operation.runId).filter(event => event.kind === "capture_resumed").length, 1);
    assert.equal(first.store.listEvents(operation.runId).filter(event => event.kind === "repair_rounds_granted").length, 1);
  }
});

const operatorHeaders = { host: "127.0.0.1:7317", "content-type": "application/json" };

function scopedApp(registry: InstanceType<typeof Registry>, workflows: InstanceType<typeof WorkflowManager>) {
  return buildApp({ registry, workflows, reviews: new ReviewManager(registry), queues: new QueueManager(registry),
    tasks: new TaskManager(registry) });
}

function enableStageLedger(t: TestContext) {
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
}

for (const { target, reason } of [
  { target: "command", reason: "command_timeout" },
  { target: "judge", reason: "judge_provider" },
] as const) {
  test(`the engine records a ${reason} failure and offers a skip for that exact attempt`, async (t) => {
    enableStageLedger(t);
    const { store, registry, cwd, runId, failedId } = await seedScopedRound(t, `scoped-engine-${target}`, { target });
    let clock = Date.now();
    let judgeCalls = 0;
    let commandCalls = 0;
    const manager = new WorkflowManager(registry, store, { engine: {
      ...scopedEngine(() => {
        judgeCalls++;
        throw new ProviderFailure("stream disconnected before completion: upstream closed");
      }),
      ...(target === "judge" && { now: () => clock }),
      infrastructureAutoRetry: () => target === "judge",
      retryBaseMs: 1,
      workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, repoAllowlist: [cwd] }),
      workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), overrides: [{ repoRoot: cwd, command: ["npm", "run", "build"] }] }),
      checkDeps: () => ({ execute: async () => {
        commandCalls++;
        return { kind: "infrastructure", reason: "deadline reached", commandTimeoutMs: 600_000 };
      } }),
    } });
    t.after(() => manager.stop());
    manager.engine.activateSubmission(failedId);
    manager.engine.start();
    if (target === "judge") {
      // Expire the provider retry window, then exhaust its automatic cool-offs before checking the operator offer.
      await waitFor(() => store.latestAttemptForNode(failedId, "p")?.state === "retry_wait", 8_000);
      clock += 600_000;
      manager.engine.wake();
      for (let retry = 0; retry < 2; retry++) {
        await waitFor(() => (store.runSummary(runId)?.infrastructureFailure?.retryAt ?? 0) > clock, 8_000);
        clock = store.runSummary(runId)!.infrastructureFailure!.retryAt!;
        manager.engine.retryPausedInfrastructure();
      }
    }
    await waitFor(() => store.getRun(runId)?.currentPhase === "infrastructure_error", 8_000);
    assert.equal(commandCalls, target === "command" ? 3 : 0);
    assert.equal(judgeCalls, target === "judge" ? 3 : 0);
    assert.equal(store.getSubmission(failedId)?.status, "failed");
    const attempt = store.latestAttemptForNode(failedId, "p");
    assert.ok(attempt);
    assert.equal(attempt.state, "error");
    assert.equal(attempt.failureKind, reason);
    assert.equal(attempt.verdict, null);
    const result = manager.run(runId);
    assert.equal(result.kind, "found");
    assert.partialDeepStrictEqual(result.detail.run.gateState, { nodeId: "p", failedAttemptId: attempt.id });
    const offer = stageExceptionOffer(result.detail);
    assert.equal(offer?.parameters.failedAttemptId, attempt.id);
    assert.equal(offer.parameters.nodeId, "p");
    assert.equal(offer.parameters.expectedRound, 3);
  });
}

test("an authenticated run owner cannot apply an eligible exception as an agent", async (t) => {
  enableStageLedger(t);
  const { store, registry, binding, runId } = await seedScopedStop(t, "scoped-operator-only");
  const manager = new WorkflowManager(registry, store, { engine: scopedEngine() });
  t.after(() => manager.stop());
  const app = scopedApp(registry, manager);
  assert.ok(binding.sessionId);
  const owner = registry.getSession(binding.sessionId);
  const episode = registry.workEpisodeForSession(binding.sessionId);
  assert.ok(owner?.cwd && episode);
  const paths = provisionSessionScoutCredential({ sessionId: owner.id, episodeId: episode.episodeId,
    taskId: null, cwd: owner.cwd, pid: owner.pid, agentSessionId: owner.agentSessionId });
  t.after(() => paths.forEach(path => rmSync(path, { force: true })));
  const headers = { ...operatorHeaders, "x-harness-token": ensureToken(),
    "x-mission-scout-credential": readFileSync(paths[0]!, "utf8").trim() };
  const result = manager.run(runId);
  assert.equal(result.kind, "found");
  const offered = stageExceptionOffer(result.detail);
  assert.ok(offered);
  const state = () => ({ ...mutationState(store, runId), events: store.listEvents(runId), deliveries: store.listDeliveries(runId) });
  const before = state();
  const direct = await app.request(`/api/workflow-runs/${runId}/skip-stage`, {
    method: "POST", headers, body: JSON.stringify(offered.parameters),
  });
  assert.equal(direct.status, 409);
  assert.partialDeepStrictEqual(await direct.json(), { code: "workflow_conflict" });
  assert.deepEqual(state(), before);
  const mcp = await app.request("/mcp/workflows/act", {
    method: "POST", headers, body: JSON.stringify({ request: { action: "skip-stage", runId, parameters: offered.parameters } }),
  });
  assert.equal(mcp.status, 403);
  assert.deepEqual(await mcp.json(), { code: "operator_only", error: "Choose the scoped exception in the Inbox." });
  assert.deepEqual(state(), before);
});

for (const { name, options } of [
  { name: "required member", options: { optional: false } },
  { name: "member with an unresolved adverse verdict", options: { finding: true } },
]) {
  test(`a direct skip request for a ${name} leaves the run unchanged`, async (t) => {
    enableStageLedger(t);
    const fixture = await seedScopedStop(t, options.optional === false ? "scoped-required" : "scoped-finding", options);
    const { store, registry, runId, firstId } = fixture;
    const manager = new WorkflowManager(registry, store, { engine: scopedEngine() });
    t.after(() => manager.stop());
    const app = scopedApp(registry, manager);
    const result = manager.run(runId);
    assert.equal(result.kind, "found");
    const { detail } = result;
    assert.ok(detail.version);
    assert.equal(stageExceptionOffer(detail), null);
    // Construct a current request that would be valid if the failed member were both optional and clear of findings.
    const offered = stageExceptionOffer({ ...detail, version: { ...detail.version, graph: scopedGraph() },
      attempts: detail.attempts.filter(attempt => attempt.submissionId !== firstId) });
    assert.ok(offered);
    const before = mutationState(store, runId);
    const response = await app.request(`/api/workflow-runs/${runId}/skip-stage`, {
      method: "POST", headers: operatorHeaders, body: JSON.stringify(offered.parameters),
    });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /The workflow moved since this exception was offered/);
    assert.deepEqual(mutationState(store, runId), before);
  });
}

test("a headless session in another attached repository cannot apply the scoped exception", async (t) => {
  enableStageLedger(t);
  overrideFeatureFlag(t, "headless-mode", true);
  const target = await seedScopedStop(t, "scoped-headless-target");
  const { cwd: otherRepo, runId: otherRun } = await seedScopedStop(t, "scoped-headless-other");
  const { store, registry, runId, binding, cwd } = target;
  const manager = new WorkflowManager(registry, store, { engine: scopedEngine() });
  t.after(() => manager.stop());
  const app = scopedApp(registry, manager);
  const taskId = "scoped-headless-task";
  registry.upsertTask(mkTask({
    id: taskId, status: "running", sessionId: binding.sessionId, repoRoot: cwd, createdAt: 1, updatedAt: 1,
    extraRepos: [{ repoRoot: otherRepo, worktreePath: null, branch: null, provider: "git", worktreeLeaseId: null,
      baseSha: null, prUrl: null, prState: null, mergedAt: null }],
  }));
  const result = manager.run(runId);
  assert.equal(result.kind, "found");
  const offer = stageExceptionOffer(result.detail);
  assert.ok(offer);
  const headers = { ...operatorHeaders, "x-harness-token": ensureToken() };
  const sessionId = "scoped-headless-caller";
  const registered = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId, cwd: otherRepo, harness: "claude", clientVersion: "1.0.0", source: "resume",
      entrypoint: "cli", interactive: true, beforeFirstPrompt: false, launcherDisabled: false }),
  });
  assert.equal(registered.status, 200, await registered.text());
  const before = [runId, otherRun].map(id => mutationState(store, id));
  const response = await app.request("/dispatch/workflow-fixes", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId, cwd: otherRepo, taskId, runId, fixId: "skip-stage:p", requestId: offer.parameters.requestId }),
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: "outside_repository", error: "This exception belongs to a different repository." });
  assert.deepEqual([runId, otherRun].map(id => mutationState(store, id)), before);
});

test("headless offers retry for the failed reservation and resumes it without another grant", async (t) => {
  overrideFeatureFlag(t, "headless-mode", true);
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const setPreview = overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
  const fixture = await seedScopedStop(t, "scoped-headless-replay", { priorExclusion: true });
  const { runId, cwd, store, registry, binding, firstId, failedId } = fixture;
  const owner = registry.getSession(binding.sessionId!);
  assert.ok(owner);
  owner.state = "idle";
  assert.ok(store.setRunDisabledNodes(runId, ["lint"]));
  const operation = reserveScopedRerun(fixture);
  const manager = new WorkflowManager(registry, store, {
    compactContext: async raw => fallbackWorkflowContext(raw, null), engine: scopedEngine(),
  });
  t.after(() => manager.stop());
  // Start engine recovery without the manager startup sweep, leaving the reservation for the retry to resume.
  manager.engine.start();
  const interrupted = store.getRun(runId);
  assert.equal(interrupted?.currentPhase, "capture_interrupted");
  assert.equal(store.getSubmission(operation.submissionId)?.status, "failed");
  // The Inbox gives automatic recovery a quiet interval before offering manual retry.
  store.setRunState(runId, "blocked", "capture_interrupted", interrupted.gateState, Date.now() - 60 * 60_000);
  manager.publishRuntimeTransfer([binding.id]);
  assert.equal(manager.runs().find(run => run.id === runId)?.attention?.need, "hard");
  const app = scopedApp(registry, manager);
  const sessionId = "scoped-headless-replay-caller";
  const headers = { ...operatorHeaders, "x-harness-token": ensureToken() };
  const registered = await app.request("/dispatch/sessions", {
    method: "POST", headers, body: JSON.stringify({ sessionId, cwd, harness: "claude", clientVersion: "1.0.0",
      source: "resume", entrypoint: "cli", interactive: true, beforeFirstPrompt: false, launcherDisabled: false }),
  });
  assert.equal(registered.status, 200, await registered.text());
  const inbox = await app.request(`/dispatch/inbox?session=${sessionId}&fixContract=${SCOPED_STAGE_FIX_CONTRACT}`, { headers });
  assert.equal(inbox.status, 200, await inbox.clone().text());
  const item = HomeDispatchInboxSchema.parse(await inbox.json()).items.find(row => row.taskId === workflowItemId(runId));
  assert.ok(item, "the interrupted reservation is listed in the Inbox");
  const retry = item.run?.fixes?.find(fix => fix.id === "retry-stage:p");
  assert.ok(retry, "the failed reservation has an explicit retry offer");
  assert.partialDeepStrictEqual(retry, {
    label: "Retry reserved round 3", input: null, runnable: true,
    contract: SCOPED_STAGE_FIX_CONTRACT, requestId: operation.requestId,
    explanation: "Retries the reserved round without another grant. Reviewer remains excluded for the rest of this run."
      + " This run also excludes Command · lint.",
  });
  assert.equal(retry.grant, undefined);
  const post = (fixId: string) => app.request("/dispatch/workflow-fixes", {
    method: "POST", headers, body: JSON.stringify({ sessionId, cwd, taskId: item.taskId, runId,
      fixId, requestId: retry.requestId, contract: retry.contract }),
  });
  const before = mutationState(store, runId);
  const wrongTarget = await post("retry-stage:proof");
  assert.equal(wrongTarget.status, 409);
  assert.partialDeepStrictEqual(await wrongTarget.json(), { code: "stale" });
  assert.deepEqual(mutationState(store, runId), before);

  const restarted = await post(retry.id);
  assert.equal(restarted.status, 200, await restarted.clone().text());
  assert.partialDeepStrictEqual(await restarted.json(), { runId, idempotent: true,
    receipt: "Round 3 queued. Reviewer skipped for the remaining rounds of this run." });
  await manager.settleBackgroundWork();
  await waitFor(() => store.getRun(runId)?.status === "completed", 8_000);
  setPreview(false);
  const repeated = await post("skip-stage:p");
  assert.equal(repeated.status, 200, await repeated.clone().text());
  assert.partialDeepStrictEqual(await repeated.json(), { runId, idempotent: true,
    receipt: "Round 3 started. Reviewer skipped for the remaining rounds of this run." });
  assert.partialDeepStrictEqual(store.getSubmission(operation.submissionId)!, { round: operation.round, status: "completed" });
  assert.deepEqual(store.stageExceptions(runId), [operation]);
  assert.deepEqual(store.getRun(runId)?.disabledNodeIds, ["lint", "p"]);
  assert.deepEqual(store.listSubmissions(runId).map(item => item.id), [firstId, failedId, operation.submissionId]);
  assert.equal(store.getRun(runId)?.maxRepairRounds, 2);
  assert.equal(store.listEvents(runId).filter(event => event.kind === "repair_rounds_granted").length, 1);
});

test("checkout changes after acceptance fail the reserved rerun and lift the scoped exception", async (t) => {
  enableStageLedger(t);
  const fixture = await seedScopedStop(t, "scoped-accepted-change");
  const sibling = await seedScopedStop(t, "scoped-accepted-sibling", { checkout: fixture });
  const { store, registry, runId, binding, versionId, firstId, failedId } = fixture;
  const before = { sibling: mutationState(store, sibling.runId), binding: store.getBinding(binding.id),
    immutableVersion: store.getWorkflowVersionById(versionId), definition: store.getWorkflow("workflow-scoped-accepted-change") };
  const releaseCapture = deferred();
  const manager = new WorkflowManager(registry, store, {
    readContextRaw: async (...args) => {
      await releaseCapture.promise;
      return readWorkflowContextRaw(...args);
    },
    compactContext: async raw => fallbackWorkflowContext(raw, null),
    engine: scopedEngine(),
  });
  try {
    const app = scopedApp(registry, manager);
    const result = manager.run(runId);
    assert.equal(result.kind, "found");
    const offer = stageExceptionOffer(result.detail);
    assert.ok(offer);
    const response = await app.request(`/api/workflow-runs/${runId}/skip-stage`, {
      method: "POST", headers: operatorHeaders, body: JSON.stringify(offer.parameters),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { runId, idempotent: false,
      receipt: "Round 3 queued. Reviewer skipped for the remaining rounds of this run." });
    const accepted = store.stageExceptionForRequest(runId, offer.parameters.requestId);
    assert.ok(accepted);
    assert.equal(store.getSubmission(accepted.submissionId)?.status, "capturing");
    assert.deepEqual(store.getRun(runId)?.disabledNodeIds, ["p"]);
    assert.equal(store.getRun(runId)?.maxRepairRounds, 2);
    assert.deepEqual(mutationState(store, sibling.runId), before.sibling);

    fixture.commit("Changed after acceptance");
    releaseCapture.resolve();
    await manager.settleBackgroundWork();
    assert.equal(store.getRun(runId)?.currentPhase, "capture_error");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.deepEqual(store.getRun(runId)?.gateState, {
      error: "The checkout or evidence changed before the exception could run. Start a fresh review.",
    });
    assert.equal(store.getSubmission(accepted.submissionId)?.status, "failed");
    assert.deepEqual(store.listAttempts(accepted.submissionId), []);
    assert.deepEqual(store.getRun(runId)?.disabledNodeIds, []);
    assert.equal(typeof store.stageExceptionForRequest(runId, offer.parameters.requestId)?.liftedAt, "number");
    assert.deepEqual(store.listSubmissions(runId).map(submission => submission.id), [firstId, failedId, accepted.submissionId]);
    assert.equal(store.getRun(runId)?.maxRepairRounds, 2);
    assert.deepEqual(mutationState(store, sibling.runId), before.sibling);
    assert.deepEqual(store.getBinding(binding.id), before.binding);
    assert.deepEqual(store.getWorkflowVersionById(versionId), before.immutableVersion);
    assert.deepEqual(store.getWorkflow("workflow-scoped-accepted-change"), before.definition);
  } finally {
    releaseCapture.resolve();
    await manager.stop();
  }
});

for (const changeAfterAcceptance of [false, true]) {
  test(`scoped capture ${changeAfterAcceptance ? "refuses a new staged generation after acceptance" : "accepts an unchanged nonzero staged generation"}`, async (t) => {
    enableStageLedger(t);
    const fixture = await seedScopedStop(t, `scoped-evidence-generation-${changeAfterAcceptance}`, { stagedEvidence: true });
    const { store, registry, binding, failedId, runId } = fixture;
    const evidence = store.submissionForRepositoryProbe(failedId)?.probeEvidence;
    const generation = evidence?.stagedImageGeneration ?? 0;
    assert.ok(generation > 0);
    const releaseCapture = deferred();
    const manager = new WorkflowManager(registry, store, {
      readContextRaw: async (...args) => {
        await releaseCapture.promise;
        return readWorkflowContextRaw(...args);
      },
      compactContext: async raw => fallbackWorkflowContext(raw, null),
      engine: scopedEngine(),
    });
    t.after(async () => {
      releaseCapture.resolve();
      await manager.stop();
    });
    manager.engine.start();
    const result = manager.run(runId);
    assert.equal(result.kind, "found");
    const offer = stageExceptionOffer(result.detail);
    assert.ok(offer);
    const response = await manager.skipStage(runId, offer.parameters, "inbox", () => true);
    assert.ok(response.ok);
    const accepted = store.stageExceptionForRequest(runId, offer.parameters.requestId);
    assert.ok(accepted);
    assert.equal(store.getSubmission(accepted.submissionId)?.stagedImageGeneration, generation);
    if (changeAfterAcceptance) {
      const staged = await stageScopedProof(manager, binding.sessionId!, "new-proof");
      assert.ok(staged.generation > generation);
    }
    releaseCapture.resolve();
    await manager.settleBackgroundWork();
    if (changeAfterAcceptance) {
      assert.equal(store.getRun(runId)?.currentPhase, "capture_error");
      assert.equal(store.getSubmission(accepted.submissionId)?.status, "failed");
      assert.deepEqual(store.getRun(runId)?.disabledNodeIds, []);
      assert.equal(typeof store.stageExceptionForRequest(runId, offer.parameters.requestId)?.liftedAt, "number");
    } else {
      await waitFor(() => store.getRun(runId)?.status === "completed", 8_000);
      assert.equal(store.getSubmission(accepted.submissionId)?.status, "completed");
      assert.deepEqual(store.getRun(runId)?.disabledNodeIds, ["p"]);
    }
  });
}

for (const phase of ["capture_error", "stale_capture"] as const) {
  test(`a reserved exception is lifted after terminal ${phase} before freshness can be verified`, async (t) => {
    const fixture = await seedScopedStop(t, `scoped-early-${phase}`);
    const { store, registry, runId } = fixture;
    const operation = reserveScopedRerun(fixture);
    const manager = new WorkflowManager(registry, store, {
      readContextRaw: async (...args) => {
        if (phase === "capture_error") throw new Error("Checkout is no longer available");
        return readWorkflowContextRaw(...args);
      },
      boundaryChanged: async () => "checkout path",
      compactContext: async raw => fallbackWorkflowContext(raw, null),
      engine: scopedEngine(),
    });
    t.after(() => manager.stop());
    manager.start();
    await waitFor(() => store.getRun(runId)?.currentPhase === phase, 30_000);
    assert.equal(store.getSubmission(operation.submissionId)?.status, "failed");
    assert.deepEqual(store.getRun(runId)?.disabledNodeIds, []);
    assert.equal(typeof store.stageExceptionForRequest(runId, operation.requestId)?.liftedAt, "number");
    assert.deepEqual(store.listAttempts(operation.submissionId), []);
    assert.deepEqual(store.listEvents(runId).find(event => event.kind === "node_enabled")?.payload, {
      nodeId: operation.nodeId, requestId: operation.requestId, reason: "scope_changed",
    });
  });
}

for (const publication of [false, true]) {
  test(`a scoped rerun blocks ${publication ? "publication" : "completion"} without remaining proof`, async (t) => {
    const fixture = await seedScopedStop(t, `scoped-check-${publication}`, { publication, proof: "check" });
    const { store, runId, failedId } = fixture;
    const publications: string[] = [];
    const engine = new WorkflowEngine(store, undefined, { ...scopedEngine(), onSessionActionWaiting: id => publications.push(id) });
    t.after(() => engine.stop());
    engine.start();
    const { submissionId } = reserveScopedRerun(fixture);
    const prior = store.getSubmission(failedId)!;
    store.updateSubmissionCapture(submissionId, { context: prior.context, evidence: prior.evidence });
    engine.activateSubmission(submissionId);
    await waitFor(() => publications.length > 0 || store.getRun(runId)?.status !== "running");

    const coverage = store.runDetail(runId)?.coverage;
    assert.deepEqual(coverage?.omitted, [{ name: "Reviewer", nodeId: "p", failedRound: 2 }]);
    assert.equal(coverage?.counts.carried, 0);
    const remaining = store.latestAttemptForNode(submissionId, "proof");
    assert.equal(remaining?.state, "completed");
    assert.equal(coverage?.counts.earned, 0);
    assert.equal(coverage?.counts.skipped, 2);
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(store.getRun(runId)?.currentPhase, "infrastructure_error");
    assert.deepEqual(store.getRun(runId)?.gateState, {
      error: "The round has no remaining review proof. Re-enable a member and start a new round.",
    });
    assert.equal(store.getSubmission(submissionId)?.status, "failed");
    assert.equal(store.latestAttemptForNode(submissionId, "pr"), null);
    assert.equal(store.latestAttemptForNode(submissionId, "end"), null);
    assert.deepEqual(publications, []);
  });
}

test("an earned verdict unlocks publication and both downstream packets disclose the scoped omission", async (t) => {
  const fixture = await seedScopedStop(t, "scoped-publication-packets", { publication: true });
  const { store, registry, runId, failedId } = fixture;
  const prompts: string[] = [];
  const manager = new WorkflowManager(registry, store, { engine: scopedEngine(prompt => { prompts.push(prompt); }) });
  t.after(() => manager.stop());
  manager.engine.start();
  const { submissionId } = reserveScopedRerun(fixture);
  const prior = store.getSubmission(failedId)!;
  // This captured checkout has no changes to publish. The real Pull Request action prepares its acknowledgment in Preview.
  const captured = WorkflowContextSnapshotSchema.parse(prior.context);
  store.updateSubmissionCapture(submissionId, { context: workflowJson({ ...captured, pullRequestScope: null }), evidence: prior.evidence });
  manager.engine.activateSubmission(submissionId);
  await waitFor(() => store.getRun(runId)?.status === "waiting_for_action");

  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /The workflow operator excluded these review members\. Their routing results provide no proof\./);
  assert.match(prompts[0]!, /omitted-workflow-members[\s\S]*?"id":\s*"p"[\s\S]*?"name":\s*"Reviewer"/);
  const remaining = store.latestAttemptForNode(submissionId, "proof");
  assert.equal(remaining?.state, "completed");
  assert.equal(remaining.runner, "claude");
  assert.partialDeepStrictEqual(remaining.verdict, { verdict: "pass" });
  assert.partialDeepStrictEqual(store.runDetail(runId)?.coverage, {
    omitted: [{ name: "Reviewer", nodeId: "p", failedRound: 2 }], counts: { earned: 1, carried: 0 },
  });
  const publication = store.latestAttemptForNode(submissionId, "pr");
  assert.equal(publication?.state, "waiting");
  assert.equal(publication.sessionAction?.completion.kind, "pull_request");
  const packet = store.liveDeliveryForAttempt(publication.id);
  assert.equal(packet?.kind, "session_action");
  assert.equal(packet.state, "prepared");
  assert.match(packet.payload, /Reduced coverage · Reviewer was skipped by the operator after round 2\./);
});

for (const publication of [false, true]) {
  test(`${publication ? "publication" : "completion"} waits for a pending reviewer after the scoped routing pass`, async (t) => {
    const fixture = await seedScopedStop(t, `scoped-parallel-proof-${publication}`, { publication, parallelProof: true });
    const { store, runId, failedId } = fixture;
    const releaseReview = deferred();
    const engine = new WorkflowEngine(store, undefined, scopedEngine(() => releaseReview.promise));
    t.after(() => {
      releaseReview.resolve();
      return engine.stop();
    });
    engine.start();
    const { submissionId } = reserveScopedRerun(fixture);
    const prior = store.getSubmission(failedId)!;
    store.updateSubmissionCapture(submissionId, { context: prior.context, evidence: prior.evidence });
    engine.activateSubmission(submissionId);
    const terminal = () => store.latestAttemptForNode(submissionId, publication ? "pr" : "end");
    const expectedState = publication ? "waiting" : "completed";
    await waitFor(() => store.latestAttemptForNode(submissionId, "proof")?.state === "running");
    assert.ok(store.listReceipts(submissionId).some(receipt => receipt.edgeId === "last-pass"));
    assert.equal(terminal(), null);
    assert.equal(store.getRun(runId)?.status, "running");
    releaseReview.resolve();
    await waitFor(() => terminal()?.state === expectedState || store.getRun(runId)?.status === "blocked");
    assert.equal(terminal()?.state, expectedState);
    assert.partialDeepStrictEqual(store.runDetail(runId)?.coverage, { counts: { earned: 1, skipped: 1 } });
  });
}

test("a completed reviewer remains genuine proof when disabled before the next prompt", async (t) => {
  const fixture = await seedScopedStop(t, "scoped-earned-then-disabled");
  const { store, runId, failedId } = fixture;
  const prompts: string[] = [];
  const engine = new WorkflowEngine(store, undefined, scopedEngine(prompt => { prompts.push(prompt); }));
  t.after(() => engine.stop());
  engine.start();
  const { submissionId } = reserveScopedRerun(fixture);
  const prior = store.getSubmission(failedId)!;
  store.updateSubmissionCapture(submissionId, { context: prior.context, evidence: prior.evidence });
  store.setRunDisabledNodes(runId, []);
  store.insertAttempt({ id: "earned-before-disable", submissionId, nodeId: "p", attempt: 1,
    state: "queued", persona: snapshot, inputFingerprint: "earned", now: Date.now() });
  assert.ok(store.claimAttempt("earned-before-disable", "claude", "fake", Date.now()));
  store.finishAttempt("earned-before-disable", { state: "completed", verdict: {
    verdict: "pass", summary: "verified", approvalDetails: { reason: "reviewed", evidence: [] }, confidence: 1,
  } });
  store.setRunDisabledNodes(runId, ["p"]);
  engine.activateSubmission(submissionId);
  await waitFor(() => store.getRun(runId)?.status === "completed");
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0]!, /omitted-workflow-members/);
  assert.partialDeepStrictEqual(store.runDetail(runId)?.coverage, { omitted: [], counts: { earned: 2 } });
});

test("a carried verdict unlocks publication and the scoped omission survives continuation through completion", async (t) => {
  const fixture = await seedScopedRound(t, "scoped-carried-publication", {
    publication: true, target: "command", proofFirst: true, actionBeforePublication: true,
  });
  const { store, registry, cwd, runId, failedId } = fixture;
  let judgeCalls = 0;
  const manager = new WorkflowManager(registry, store, { engine: {
    ...scopedEngine(() => { judgeCalls++; }),
    retryBaseMs: 1,
    workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, skipPassedJudges: true, repoAllowlist: [cwd] }),
    workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), overrides: [{ repoRoot: cwd, command: ["npm", "run", "build"] }] }),
    checkDeps: () => ({ execute: async () => ({ kind: "infrastructure", reason: "deadline reached", commandTimeoutMs: 600_000 }) }),
  } });
  t.after(() => manager.stop());
  manager.engine.activateSubmission(failedId);
  manager.engine.start();
  await waitFor(() => store.getRun(runId)?.currentPhase === "infrastructure_error", 8_000);

  const earned = store.latestAttemptForNode(failedId, "proof");
  assert.equal(earned?.state, "completed");
  assert.equal(earned.runner, "claude");
  assert.partialDeepStrictEqual(earned.verdict, { verdict: "pass" });
  const failed = store.latestAttemptForNode(failedId, "p");
  assert.equal(failed?.failureKind, "command_timeout");

  const { submissionId } = reserveScopedRerun({ ...fixture, failedAttemptId: failed.id });
  const prior = store.getSubmission(failedId)!;
  const captured = WorkflowContextSnapshotSchema.parse(prior.context);
  const capture = { context: workflowJson({ ...captured, pullRequestScope: null }), evidence: prior.evidence };
  store.updateSubmissionCapture(submissionId, capture);
  manager.engine.activateSubmission(submissionId);
  await waitFor(() => store.getRun(runId)?.status !== "running", 8_000);

  const carried = store.latestAttemptForNode(submissionId, "proof");
  assert.equal(carried?.state, "completed");
  assert.equal(carried.runner, null);
  assert.deepEqual(carried.output, { outcome: "pass", reusedPassAttemptId: earned.id });
  assert.equal(judgeCalls, 1);
  const expectedCoverage = {
    round: 3, omitted: [{ name: "Command · build", nodeId: "p", failedRound: 2 }],
    counts: { earned: 0, carried: 1, skipped: 1, failed: 0, unrun: 0 },
  };
  assert.deepEqual(store.runDetail(runId)?.coverage, expectedCoverage);
  assert.equal(store.getRun(runId)?.status, "waiting_for_action");

  // Record the Preview actions' completions through the same continuation transactions as the daemon.
  function completeAction(parentId: string, nodeId: string, edgeId: string): string {
    const attempt = store.latestAttemptForNode(parentId, nodeId);
    assert.equal(attempt?.state, "waiting");
    const childId = `${parentId}-${nodeId}`;
    const now = Date.now();
    const reserved = store.reserveSessionActionContinuation({ attemptId: attempt.id, submissionId: childId, triggerKey: childId, now });
    assert.equal(reserved.ok, true);
    assert.equal(reserved.submission.parentSubmissionId, parentId);
    assert.equal(reserved.submission.round, 3);
    store.updateSubmissionCapture(childId, capture);
    assert.ok(store.completeSessionActionContinuation({ attemptId: attempt.id, submissionId: childId,
      receipts: [{ edgeId, payload: { outcome: "complete" } }], now }));
    manager.engine.activateSubmission(childId);
    return childId;
  }

  const publicationSegment = completeAction(submissionId, "checkpoint", "checkpoint-pr");
  await waitFor(() => store.getRun(runId)?.status !== "running", 8_000);
  assert.equal(store.getRun(runId)?.status, "waiting_for_action");
  assert.equal(store.latestAttemptForNode(publicationSegment, "p"), null);
  assert.deepEqual(store.runDetail(runId)?.coverage, expectedCoverage);
  const publication = store.latestAttemptForNode(publicationSegment, "pr");
  assert.equal(publication?.state, "waiting");
  const packet = store.liveDeliveryForAttempt(publication.id);
  assert.equal(packet?.state, "prepared");
  assert.match(packet.payload, /Reduced coverage · Command · build was skipped by the operator after round 2\./);

  const completedSegment = completeAction(publicationSegment, "pr", "publish-end");
  await waitFor(() => store.getRun(runId)?.status === "completed", 8_000);
  assert.equal(store.getSubmission(completedSegment)?.status, "completed");
  assert.deepEqual(store.runDetail(runId)?.coverage, expectedCoverage);
  const completion = store.listEvents(runId).find(event => event.kind === "stage_exception_coverage");
  assert.deepEqual(completion?.payload, { submissionId: completedSegment, coverage: expectedCoverage,
    notice: "Completed with reduced coverage · Command · build was skipped by the operator after round 2." });
});
