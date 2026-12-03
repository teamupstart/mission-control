import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { LlmRunner, LlmRunnerId } from "../src/shared/llm.ts";
import type { PersonaWorkloadEvent } from "../src/shared/repository-access.ts";
import type {
  ClaudeSdkMessage,
  ClaudeSdkOneShotDeps,
} from "../src/server/harness/claude/sdk-types.ts";
import type {
  PersonaExecutionView,
  PublishedWorkflowGraph,
  WorkflowCheckSlot,
  WorkflowCommandOverride,
  WorkflowCommandView,
  WorkflowContextSnapshot,
} from "../src/shared/workflow.ts";
import { DEFAULT_WORKFLOW_POLICY, emptyWorkflowCommandView } from "../src/shared/workflow.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import type { HostSuspendClock } from "../src/server/host-suspend.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-engine-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

// A directory for the one test that needs a real one, kept OUTSIDE the state dir. The daemon
// owns what lives under `MISSION_HOME` and sweeps parts of it at startup; a test's stand-in
// worktree planted in there passes or fails depending on what ran before it.
const checkTree = tempDir("mission-workflow-engine-tree-");
after(() => rmSync(checkTree, { recursive: true, force: true }));

const { openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { WorkflowEngine, reviewedCommit } = await import("../src/server/workflows/engine.ts");
const { recordedRoutingLabel, verdictMeta } = await import("../src/web/workflows/run-model.ts");
const { evidenceTelemetryKey, guidanceDigest } = await import(
  "../src/server/workflows/test-evidence-audit.ts"
);
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { runSupervisedCheck } = await import("../src/server/workflows/check-supervisor.ts");
const { liveCheckGroupCount } = await import("../src/server/workflows/check-group.ts");
const { checkRuntimeSupport } = await import("../src/server/workflows/check-identity.ts");
const { claudeRunner, configureClaudeRunnerTransport } = await import(
  "../src/server/llm/claude.ts"
);
const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { HostSuspendMonitor, HOST_SUSPEND_INTERVAL_MS } = await import("../src/server/host-suspend.ts");

function persona(
  id: string,
  name: string,
  runner: LlmRunnerId,
  guidanceMarkdown: string,
) {
  return {
    sourcePersonaId: id,
    sourceRevision: 1,
    name,
    description: "",
    guidanceMarkdown,
    runner,
    model: "fake-model",
  };
}

const graph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "p1", kind: "persona", persona: persona("p1", "Claude reviewer", "claude", "PASS_PERSONA"), position: { x: 200, y: 0 } },
    { id: "p2", kind: "persona", persona: persona("p2", "Codex reviewer", "codex", "FAIL_PERSONA"), position: { x: 200, y: 200 } },
    { id: "join", kind: "all_pass", position: { x: 450, y: 100 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 700, y: 0 } },
  ],
  edges: [
    { id: "s-p1", source: "session", sourcePort: "submitted", target: "p1", targetPort: "activate" },
    { id: "s-p2", source: "session", sourcePort: "submitted", target: "p2", targetPort: "activate" },
    { id: "p1-pass", source: "p1", sourcePort: "pass", target: "join", targetPort: "result" },
    { id: "p1-fail", source: "p1", sourcePort: "fail", target: "join", targetPort: "result" },
    { id: "p2-pass", source: "p2", sourcePort: "pass", target: "join", targetPort: "result" },
    { id: "p2-fail", source: "p2", sourcePort: "fail", target: "join", targetPort: "result" },
    { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

const context: WorkflowContextSnapshot = {
  primaryGoal: { rawPrompt: "ONE IMMUTABLE SNAPSHOT", refined: null, sourceNoteKey: "note-1" },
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

function seedVersion(): void {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('workflow', 'Review', 'review', '', ?, '{"kind":"none"}', ?, 1, 'version', NULL, 1, 1)`,
  ).run(JSON.stringify({ nodes: [], edges: [] }), defaults);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('version', 'workflow', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(graph), defaults);
}

function seedNamedVersion(id: string, executionGraph: PublishedWorkflowGraph): void {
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
  ).run(`version-${id}`, `workflow-${id}`, JSON.stringify(executionGraph), defaults);
}

function seedSubmission(
  id: string,
  executionGraph: PublishedWorkflowGraph,
  captured: WorkflowContextSnapshot = context,
  repoRoot = "/repo",
): InstanceType<typeof WorkflowStore> {
  seedNamedVersion(id, executionGraph);
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: `binding-${id}`,
    workflowVersionId: `version-${id}`,
    noteKey: `note-${id}`,
    sessionId: `session-${id}`,
    sessionAgent: "claude",
    sessionName: id,
    sessionCwd: repoRoot,
    sessionRepoRoot: repoRoot,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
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
    context: workflowJson(captured),
    evidence: workflowJson(captured.evidence),
    fingerprint: `fingerprint-${id}`,
    status: "running",
  }, 3);
  return store;
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > timeoutMs) throw new Error("timed out waiting for workflow engine");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("workflow polling times out while Date is frozen", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  await assert.rejects(waitFor(() => false, 20), /timed out waiting for workflow engine/);
});

test("concurrent provider-neutral Personas share one snapshot and Join aggregates fail receipts", async () => {
  seedVersion();
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: "binding",
    workflowVersionId: "version",
    noteKey: "note-1",
    sessionId: "session-id",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  const created = store.createInitialSubmission(
    { id: "run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "manual:binding:req", now: 2 },
    {
      id: "submission",
      triggerSource: "manual",
      triggerKey: "manual:binding:req",
      context: {},
      evidence: {},
      now: 2,
    },
  );
  store.updateSubmissionCapture(created.submission.id, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: "fingerprint",
    status: "running",
  }, 3);

  let active = 0;
  let maxActive = 0;
  const prompts: Record<LlmRunnerId, string[]> = { claude: [], codex: [] };
  const runner = (id: LlmRunnerId): LlmRunner => ({
    id,
    label: id,
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(prompt, options) {
      assert.equal(options?.grant, undefined);
      prompts[id].push(prompt);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active--;
      return prompt.includes("FAIL_PERSONA")
        ? JSON.stringify({
            verdict: "fail",
            summary: "Needs repair",
            requestedChanges: [{ basis: "substantive",
              title: "Fix it",
              rationale: "Intent is not met",
              evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }],
            }],
            confidence: 0.8,
          })
        : JSON.stringify({
            verdict: "pass",
            summary: "Approved",
            approvalDetails: { reason: "Intent is met", evidence: [] },
            confidence: 0.9,
          });
    },
  });
  const resolveExecution = (snapshot: { runner: LlmRunnerId | null; model: string | null }): PersonaExecutionView => ({
    runner: { id: snapshot.runner ?? "claude", source: "config", unknown: null },
    model: { id: snapshot.model ?? "fake-model", source: "config" },
  });
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: runner,
    resolveExecution,
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission");
  await waitFor(() => store.getRun("run")?.status === "waiting_for_session");
  await engine.stop();

  assert.equal(maxActive, 2);
  assert.equal(prompts.claude.length, 1);
  assert.equal(prompts.codex.length, 1);
  assert.ok(prompts.claude[0]!.includes("ONE IMMUTABLE SNAPSHOT"));
  assert.ok(prompts.codex[0]!.includes("ONE IMMUTABLE SNAPSHOT"));
  const attempts = store.listAttempts("submission");
  assert.equal(attempts.filter((attempt) => attempt.persona && attempt.state === "completed").length, 2);
  assert.equal(attempts.find((attempt) => attempt.nodeId === "join")?.state, "completed");
  const receipts = store.listReceipts("submission");
  assert.equal(receipts.filter((receipt) => receipt.edgeId === "join-fail").length, 1);
  assert.equal(new Set(receipts.map((receipt) => `${receipt.edgeId}:${receipt.sourceAttemptId}`)).size, receipts.length);
  assert.equal(store.getRun("run")?.currentPhase, "persona_feedback");
});

test("every Persona receives the same retained pixels and image bytes enter call accounting", async () => {
  const imageGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p1", kind: "persona", persona: persona("image-1", "Image one", "claude", "Inspect the image first"), position: { x: 100, y: 0 } },
      { id: "p2", kind: "persona", persona: persona("image-2", "Image two", "codex", "Inspect the image independently"), position: { x: 100, y: 200 } },
      { id: "join", kind: "all_pass", position: { x: 200, y: 100 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 100 } },
    ],
    edges: [
      { id: "s-p1", source: "session", sourcePort: "submitted", target: "p1", targetPort: "activate" },
      { id: "s-p2", source: "session", sourcePort: "submitted", target: "p2", targetPort: "activate" },
      { id: "p1-pass", source: "p1", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p1-fail", source: "p1", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "p2-pass", source: "p2", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p2-fail", source: "p2", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("image-pixels", imageGraph);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const sha256 = createHash("sha256").update(png).digest("hex");
  const storageRelativePath = "retained/submission-image-pixels/img_pixels.png";
  const storagePath = join(home, "workflow-evidence", storageRelativePath);
  mkdirSync(join(storagePath, ".."), { recursive: true });
  writeFileSync(storagePath, png);
  const images = store.finalizeSubmissionImages("submission-image-pixels", [{
    id: "img_pixels",
    stagingId: "staging-pixels",
    ordinal: 0,
    displayName: "pixels.png",
    caption: "The requested state is visible",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: png.byteLength,
    sha256,
    storageRelativePath,
    createdAt: 4,
  }]);
  const imageContext: WorkflowContextSnapshot = {
    ...context,
    evidence: { ...context.evidence, images, stagedImageGeneration: 1 },
  };
  store.updateSubmissionCapture("submission-image-pixels", {
    context: workflowJson(imageContext),
    evidence: workflowJson(imageContext.evidence),
    fingerprint: "fingerprint-image-pixels",
    status: "running",
  }, 5);

  const prompts: string[] = [];
  const imageIds: string[][] = [];
  const fake: LlmRunner = {
    id: "claude",
    label: "image",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(value, options) {
      prompts.push(value);
      imageIds.push(options?.images?.map((image) => image.id) ?? []);
      return JSON.stringify({
        verdict: "pass",
        summary: "Visible",
        approvalDetails: {
          reason: "The pixels demonstrate the requested state",
          evidence: [{ kind: "image", path: "img_pixels", quote: "The state is visible" }],
        },
        confidence: 0.9,
      });
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-image-pixels");
  await waitFor(() => store.getRun("run-image-pixels")?.status === "completed");
  await engine.stop();
  assert.equal(prompts.length, 2);
  assert.deepEqual(imageIds, [["img_pixels"], ["img_pixels"]]);
  for (const prompt of prompts) {
    assert.match(prompt, /workflow-image-manifest-untrusted/);
    assert.doesNotMatch(prompt, new RegExp(storagePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  const calls = openDb().prepare(
    `SELECT input_bytes FROM workflow_llm_calls WHERE run_id = 'run-image-pixels'`,
  ).all() as unknown as Array<{ input_bytes: number }>;
  assert.deepEqual(
    calls.map((call) => call.input_bytes).sort((a, b) => a - b),
    prompts.map((prompt) => Buffer.byteLength(prompt) + png.byteLength).sort((a, b) => a - b),
  );
});

test("missing retained pixels are infrastructure failure and spend no provider call", async () => {
  const missingGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("missing", "Missing image", "claude", "Inspect it"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("image-missing", missingGraph);
  const images = store.finalizeSubmissionImages("submission-image-missing", [{
    id: "img_missing",
    stagingId: "staging-missing",
    ordinal: 0,
    displayName: "missing.png",
    caption: "This retained body is unavailable",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: 68,
    sha256: "a".repeat(64),
    storageRelativePath: "retained/submission-image-missing/img_missing.png",
    createdAt: 4,
  }]);
  const missingContext: WorkflowContextSnapshot = {
    ...context,
    evidence: { ...context.evidence, images, stagedImageGeneration: 1 },
  };
  store.updateSubmissionCapture("submission-image-missing", {
    context: workflowJson(missingContext),
    evidence: workflowJson(missingContext.evidence),
    fingerprint: "fingerprint-image-missing",
    status: "running",
  }, 5);

  let providerCalls = 0;
  const fake: LlmRunner = {
    id: "claude",
    label: "never called",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      providerCalls++;
      return "{}";
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    retryBaseMs: 1,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-image-missing");
  await waitFor(() => store.getRun("run-image-missing")?.status === "blocked");
  await engine.stop();
  assert.equal(providerCalls, 0);
  assert.equal(store.getRun("run-image-missing")?.currentPhase, "infrastructure_error");
  assert.equal(store.listLlmCallPage("run-image-missing", null, 10).items.length, 0);
});

// The validator used to refuse a second submitted route, so this shape could not be authored at
// all. Nothing in the engine changed to allow it: one submission writes one receipt per outgoing
// edge and each receipt queues its Persona. What has to stay true is that replaying the structure
// after a restart re-asserts those receipts idempotently instead of activating a second attempt.
test("one submission fans out to every submitted route and replay adds no duplicate receipt", async () => {
  const fanOutGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p1", kind: "persona", persona: persona("first", "First", "claude", "REVIEW"), position: { x: 100, y: 0 } },
      { id: "p2", kind: "persona", persona: persona("second", "Second", "claude", "REVIEW"), position: { x: 100, y: 170 } },
      { id: "join", kind: "all_pass", position: { x: 200, y: 85 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 85 } },
    ],
    edges: [
      { id: "s-p1", source: "session", sourcePort: "submitted", target: "p1", targetPort: "activate" },
      { id: "s-p2", source: "session", sourcePort: "submitted", target: "p2", targetPort: "activate" },
      { id: "p1-pass", source: "p1", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p1-fail", source: "p1", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "p2-pass", source: "p2", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p2-fail", source: "p2", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("fan-out", fanOutGraph);
  const idle = new WorkflowEngine(store);
  idle.activateSubmission("submission-fan-out");

  const activated = store.listAttempts("submission-fan-out")
    .filter((attempt) => attempt.persona)
    .map((attempt) => [attempt.nodeId, attempt.attempt, attempt.state])
    .sort();
  assert.deepEqual(activated, [["p1", 1, "queued"], ["p2", 1, "queued"]]);
  const submitReceipts = () => store.listReceipts("submission-fan-out")
    .filter((receipt) => ["s-p1", "s-p2"].includes(receipt.edgeId));
  assert.deepEqual(submitReceipts().map((receipt) => receipt.edgeId).sort(), ["s-p1", "s-p2"]);

  const restarted = new WorkflowEngine(store);
  restarted.start();
  await restarted.stop();

  assert.deepEqual(submitReceipts().map((receipt) => receipt.edgeId).sort(), ["s-p1", "s-p2"]);
  assert.deepEqual(
    store.listAttempts("submission-fan-out")
      .filter((attempt) => attempt.persona)
      .map((attempt) => [attempt.nodeId, attempt.attempt])
      .sort(),
    [["p1", 1], ["p2", 1]],
  );
  store.cancelRun("run-fan-out", "test_cleanup", 30);
});

test("a Persona call carries its own timeout rather than inheriting the runner's default", async () => {
  const budgetGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("budget", "Budget", "claude", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("budget", budgetGraph);
  const budgets: Array<number | undefined> = [];
  const fake: LlmRunner = {
    id: "claude",
    label: "budget",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(_prompt, opts) {
      budgets.push(opts?.timeoutMs);
      return JSON.stringify({
        verdict: "pass",
        summary: "Approved",
        approvalDetails: { reason: "Intent is met", evidence: [] },
        confidence: 0.9,
      });
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-budget");
  await waitFor(() => store.getRun("run-budget")?.status === "completed");
  await engine.stop();

  // Asserted as a VALUE, not merely as "defined". The number is what decides whether a
  // Persona reading a real submission finishes or is killed mid-answer, and the failure it
  // guards against is silent: an omitted `timeoutMs` falls back to the runner's own default
  // (two minutes in `claude-cli.ts`), which reads as a model that cannot answer rather than
  // as a budget that was never passed.
  assert.deepEqual(budgets, [600_000]);
});

test("a node's effort reaches the provider and is recorded on the attempt and its call", async () => {
  // The override names an effort; the resolver seam (the Persona tier) names a different one,
  // so a pass here proves the node override won and that the level that RAN is what is stored.
  const effortGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      {
        id: "p",
        kind: "persona",
        persona: persona("effort", "Effort", "claude", "review"),
        position: { x: 100, y: 0 },
        executionOverride: { runner: "claude", model: "claude-opus-5-5", effort: "xhigh" },
      },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("effort", effortGraph);
  const efforts: Array<string | undefined> = [];
  const fake: LlmRunner = {
    id: "claude",
    label: "effort",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(_prompt, opts) {
      efforts.push(opts?.effort);
      return JSON.stringify({
        verdict: "pass",
        summary: "Approved",
        approvalDetails: { reason: "Intent is met", evidence: [] },
        confidence: 0.9,
      });
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
      effort: { level: "low", unsupported: null },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-effort");
  await waitFor(() => store.getRun("run-effort")?.status === "completed");
  await engine.stop();

  assert.deepEqual(efforts, ["xhigh"]);
  const [attempt] = store.listAttemptsForRun("run-effort").filter((item) => item.nodeId === "p");
  assert.equal(attempt?.model, "claude-opus-5-5");
  assert.equal(attempt?.effort, "xhigh");
  const calls = openDb().prepare(
    `SELECT effort FROM workflow_llm_calls WHERE run_id = 'run-effort'`,
  ).all() as unknown as Array<{ effort: string | null }>;
  assert.deepEqual(calls.map((call) => call.effort), ["xhigh"]);
});

test("an effort the resolved model cannot run is not passed, but is recorded and shown on the run", async () => {
  // A frozen `max` whose resolved model turned out not to offer it: the call must run at the
  // provider default (a CLI would reject the flag) and the drop must stay visible.
  const droppedGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("dropped", "Dropped", "codex", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("dropped", droppedGraph);
  const seen: Array<{ hasEffort: boolean }> = [];
  const fake: LlmRunner = {
    id: "codex",
    label: "dropped",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(_prompt, opts) {
      seen.push({ hasEffort: opts !== undefined && "effort" in opts });
      return JSON.stringify({
        verdict: "pass",
        summary: "Approved",
        approvalDetails: { reason: "Intent is met", evidence: [] },
        confidence: 0.9,
      });
    },
  };
  const logged: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const capture = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  console.log = capture;
  console.warn = capture;
  try {
    const engine = new WorkflowEngine(store, () => {}, {
      runnerFor: () => fake,
      resolveExecution: () => ({
        runner: { id: "codex", source: "config", unknown: null },
        model: { id: "gpt-5.6-luna", source: "config" },
        effort: { level: null, unsupported: "max" },
      }),
    });
    engine.start();
    engine.activateSubmission("submission-dropped");
    await waitFor(() => store.getRun("run-dropped")?.status === "completed");
    await engine.stop();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }

  assert.deepEqual(seen, [{ hasEffort: false }]);
  const [attempt] = store.listAttemptsForRun("run-dropped").filter((item) => item.nodeId === "p");
  assert.equal(attempt?.effort, undefined);
  assert.equal(attempt?.effortUnsupported, "max");
  assert.equal(
    recordedRoutingLabel(attempt!),
    "codex · gpt-5.6-luna · max effort unsupported, provider default",
  );
  assert.equal(
    recordedRoutingLabel(verdictMeta(attempt!, [])),
    "codex · gpt-5.6-luna · max effort unsupported, provider default",
  );
  assert.ok(
    logged.some((line) => line.includes("event=persona_effort_unsupported") && line.includes("effort=max")),
    `expected an unsupported-effort log line, saw: ${logged.join(" | ")}`,
  );
});

test("each structured provider attempt has its own durable LLM call receipt", async () => {
  const retryParseGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("parse", "Parse", "claude", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("parse", retryParseGraph);
  let calls = 0;
  const fake: LlmRunner = {
    id: "claude",
    label: "parse retry",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      calls++;
      if (calls === 1) return "not json";
      return JSON.stringify({
        verdict: "pass",
        summary: "Approved after a clean parse",
        approvalDetails: { reason: "Intent is met", evidence: [] },
        confidence: 0.9,
      });
    },
  };
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-parse");
  await waitFor(() => store.getRun("run-parse")?.status === "completed");
  await engine.stop();

  const llmCalls = openDb().prepare(
    `SELECT attempt, state, error_code FROM workflow_llm_calls
      WHERE run_id = 'run-parse' ORDER BY attempt`,
  ).all().map((row) => ({ ...(row as {
    attempt: number;
    state: string;
    error_code: string | null;
  }) }));
  assert.deepEqual(llmCalls, [
    { attempt: 1, state: "failed", error_code: "persona_parse" },
    { attempt: 2, state: "succeeded", error_code: null },
  ]);
});

test("SDK local failures keep the existing persona_infrastructure vocabulary and durable retry", async () => {
  const retryGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("infra", "Infrastructure", "claude", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("infra", retryGraph);
  const sdkDeps: ClaudeSdkOneShotDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          session_id: "sdk-infrastructure-failure",
          terminal_reason: "tool_error",
          errors: ["prompt exceeds model token limit"],
        } satisfies ClaudeSdkMessage;
      },
    }),
  };
  const restoreTransport = configureClaudeRunnerTransport(() => "sdk", sdkDeps);
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => claudeRunner,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
    retryBaseMs: 1,
  });
  try {
    engine.start();
    engine.activateSubmission("submission-infra");
    await waitFor(() => store.getRun("run-infra")?.status === "blocked", 10_000);
  } finally {
    await engine.stop();
    restoreTransport();
  }

  const calls = openDb().prepare(
    `SELECT state, error_code FROM workflow_llm_calls
      WHERE run_id = 'run-infra' ORDER BY attempt`,
  ).all().map((row) => ({ ...(row as { state: string; error_code: string | null }) }));
  assert.deepEqual(calls, [
    { state: "failed", error_code: "persona_infrastructure" },
    { state: "failed", error_code: "persona_infrastructure" },
  ]);

  const attempts = store.listAttempts("submission-infra").filter((attempt) => attempt.nodeId === "p");
  assert.deepEqual(attempts.map((attempt) => attempt.attempt), [1]);
  assert.ok(attempts.every((attempt) => attempt.state === "error"));
  assert.equal(store.listReceipts("submission-infra").some((receipt) => receipt.edgeId === "p-fail"), false);
  assert.equal(store.getRun("run-infra")?.currentPhase, "infrastructure_error");

  const failed = attempts.at(-1)!;
  const first = store.manualInfrastructureRetry(
    "run-infra",
    "submission-infra",
    attempts[0]!,
    "retry-request",
    "manual-retry-attempt",
    20,
  );
  const repeated = store.manualInfrastructureRetry(
    "run-infra",
    "submission-infra",
    failed,
    "retry-request",
    "duplicate-attempt",
    21,
  );
  assert.equal(first.idempotent, false);
  assert.equal(repeated.idempotent, true);
  assert.equal(store.getSubmission("submission-infra")?.status, "running");
  assert.deepEqual(
    store.listAttempts("submission-infra")
      .filter((attempt) => attempt.nodeId === "p")
      .map((attempt) => attempt.attempt)
      .sort((a, b) => a - b),
    [1, 2],
  );
  assert.equal(store.addReceipt("submission-infra", "p-pass", failed.id, { outcome: "pass" }, 22), true);
  assert.equal(
    store.addReceipt("submission-infra", "p-pass", "manual-retry-attempt", { outcome: "pass" }, 23),
    false,
  );
  store.cancelRun("run-infra", "test_cleanup", 24);
});

const providerRetryGraph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "p", kind: "persona", persona: persona("provider", "Provider", "claude", "review"), position: { x: 100, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
  ],
  edges: [
    { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
    { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

function providerRetryRunner(run: LlmRunner["run"]): LlmRunner {
  return {
    id: "claude", label: "provider retry", runInThread: null,
    structuredOutput: { guaranteesInputShape: true }, sandbox: null,
    price: () => null, litter: null, killLiveRuns() {}, run,
  };
}

function providerRetryEngine(store: InstanceType<typeof WorkflowStore>, runner: LlmRunner, now: () => number): InstanceType<typeof WorkflowEngine> {
  return new WorkflowEngine(store, () => {}, {
    runnerFor: () => runner, now,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
}

test("provider refusals back off progressively, survive restart, and preserve the review budget", async () => {
  const store = seedSubmission("provider-retry", providerRetryGraph);
  let clock = 1_000_000;
  let calls = 0;
  const timeouts: number[] = [];
  const runner = providerRetryRunner(async (_prompt, opts) => {
    timeouts.push(opts?.timeoutMs ?? 0);
    calls++;
    if (calls <= 2) throw new ProviderFailure("provider unavailable", "api_error");
    return JSON.stringify({
      verdict: "pass", summary: "Approved", confidence: 0.9,
      approvalDetails: { reason: "Intent is met", evidence: [] },
    });
  });
  let engine = providerRetryEngine(store, runner, () => clock);
  engine.start();
  engine.activateSubmission("submission-provider-retry");
  await waitFor(() => store.latestAttemptForNode("submission-provider-retry", "p")?.state === "retry_wait");
  const first = store.latestAttemptForNode("submission-provider-retry", "p")!;
  assert.equal(first.retryAt, clock + 1_000);
  assert.equal(store.getRun("run-provider-retry")?.status, "running");
  await engine.stop();

  clock = first.retryAt!;
  engine = providerRetryEngine(store, runner, () => clock);
  engine.start();
  await waitFor(() => store.latestAttemptForNode("submission-provider-retry", "p")?.attempt === 3);
  const second = store.latestAttemptForNode("submission-provider-retry", "p")!;
  assert.equal(second.state, "retry_wait");
  assert.equal(second.retryAt, clock + 2_000);
  clock = second.retryAt!;
  engine.wake();
  await waitFor(() => store.getRun("run-provider-retry")?.status === "completed");
  await engine.stop();

  assert.equal(calls, 3);
  assert.deepEqual(timeouts, [600_000, 599_000, 597_000]);
  const errors = openDb().prepare(`SELECT error_code FROM workflow_llm_calls
    WHERE run_id = 'run-provider-retry' ORDER BY started_at, rowid`).all()
    .map((row) => (row as { error_code: string | null }).error_code);
  assert.deepEqual(errors, ["persona_provider_retryable", "persona_provider_retryable", null]);
  assert.equal(store.listReceipts("submission-provider-retry").some((receipt) => receipt.edgeId === "p-fail"), false);
});

test("provider retry delays double through the sixty second cap", async () => {
  const store = seedSubmission("provider-ladder", providerRetryGraph);
  let clock = 1_500_000;
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    throw new ProviderFailure("provider unavailable", "api_error");
  });
  const engine = providerRetryEngine(store, runner, () => clock);
  engine.start();
  try {
    engine.activateSubmission("submission-provider-ladder");
    const delays = [1, 2, 4, 8, 16, 32, 60, 60].map((seconds) => seconds * 1_000);
    for (const [index, delay] of delays.entries()) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-provider-ladder", "p");
        return latest?.attempt === index + 2 && latest.state === "retry_wait";
      });
      const waiting = store.latestAttemptForNode("submission-provider-ladder", "p")!;
      assert.equal(waiting.retryAt, clock + delay, `failure ${index + 1} should wait ${delay} ms`);
      assert.equal(calls, index + 1);
      assert.equal(store.getRun("run-provider-ladder")?.status, "running");
      if (index < delays.length - 1) {
        clock = waiting.retryAt!;
        engine.wake();
      }
    }
  } finally {
    store.cancelRun("run-provider-ladder", "test_cleanup", clock);
    await engine.stop();
  }
});

test("provider token exhaustion blocks immediately without scheduling a retry", async () => {
  const store = seedSubmission("provider-token", providerRetryGraph);
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    throw new ProviderFailure("prompt exceeds model token limit", "prompt_too_long");
  });
  const engine = providerRetryEngine(store, runner, Date.now);
  engine.start();
  engine.activateSubmission("submission-provider-token");
  await waitFor(() => store.getRun("run-provider-token")?.status === "blocked");
  await engine.stop();
  assert.equal(calls, 1);
  assert.equal(store.getRun("run-provider-token")?.currentPhase, "provider_token_exhausted");
  assert.equal(store.latestAttemptForNode("submission-provider-token", "p")?.attempt, 1);
  assert.equal(store.listReceipts("submission-provider-token").some((receipt) => receipt.edgeId === "p-fail"), false);
  assert.equal(store.lastPersonaCallErrorCode(store.latestAttemptForNode("submission-provider-token", "p")!.id), "persona_token_exhausted");
});

/** A host-suspend clock a test flips: every call that fails while `asleep` overlapped a sleep. */
function scriptedSuspend(): { clock: HostSuspendClock; asleep: boolean } {
  const state: { clock: HostSuspendClock; asleep: boolean } = {
    asleep: false,
    clock: {
      mark: () => ({ at: 0, suspendedMs: 0 }),
      suspendedMsSince: () => (state.asleep ? 17 * 60_000 : 0),
    },
  };
  return state;
}

function hostSuspendEngine(
  store: InstanceType<typeof WorkflowStore>,
  runner: LlmRunner,
  now: () => number,
  hostSuspend: ReturnType<typeof scriptedSuspend>["clock"],
): InstanceType<typeof WorkflowEngine> {
  return new WorkflowEngine(store, () => {}, {
    runnerFor: () => runner, now, hostSuspend,
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
}

function personaCallCodes(runId: string): (string | null)[] {
  return openDb().prepare(`SELECT error_code FROM workflow_llm_calls
    WHERE run_id = ? ORDER BY started_at, rowid`).all(runId)
    .map((row) => (row as { error_code: string | null }).error_code);
}

test("calls that fail across a host sleep are retried without spending the two-call budget (#1734)", async () => {
  const store = seedSubmission("host-sleep", providerRetryGraph);
  const suspend = scriptedSuspend();
  let clock = 2_000_000;
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    // The two failures the issue recorded: each Codex call timed out seconds after a wake.
    if (calls <= 2) throw new Error("codex exec timed out");
    return JSON.stringify({
      verdict: "pass", summary: "Approved", confidence: 0.9,
      approvalDetails: { reason: "Intent is met", evidence: [] },
    });
  });
  suspend.asleep = true;
  const engine = hostSuspendEngine(store, runner, () => clock, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-host-sleep");
    for (const attempt of [2, 3]) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-host-sleep", "p");
        return latest?.attempt === attempt && latest.state === "retry_wait";
      });
      const waiting = store.latestAttemptForNode("submission-host-sleep", "p")!;
      assert.equal(waiting.retryAt, clock + 5_000);
      assert.equal(store.getRun("run-host-sleep")?.status, "running");
      if (attempt === 3) suspend.asleep = false;
      clock = waiting.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-host-sleep")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, 3);
  assert.deepEqual(personaCallCodes("run-host-sleep"), ["persona_host_suspended", "persona_host_suspended", null]);
  const operationId = store.latestAttemptForNode("submission-host-sleep", "p")!.reviewInput!.operationId;
  assert.equal(store.personaOperationCorrectionCalls(operationId), 1);
  const scheduled = store.listEvents("run-host-sleep").filter((event) => event.kind === "persona_retry_scheduled");
  assert.equal(scheduled.length, 2);
  assert.ok(scheduled.every((event) => (event.payload as { hostSuspended?: boolean }).hostSuspended === true));
  assert.equal(store.listEvents("run-host-sleep").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
  assert.match(
    store.listAttempts("submission-host-sleep").find((attempt) => attempt.attempt === 1)?.error ?? "",
    /host was asleep during this call.*codex exec timed out/,
  );
});

test("the same failures with no host sleep still spend the budget and block the run", async () => {
  const store = seedSubmission("awake-timeout", providerRetryGraph);
  const suspend = scriptedSuspend();
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    throw new Error("codex exec timed out");
  });
  const engine = hostSuspendEngine(store, runner, Date.now, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-awake-timeout");
    await waitFor(() => store.getRun("run-awake-timeout")?.status === "blocked");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, 2);
  assert.equal(store.getRun("run-awake-timeout")?.currentPhase, "infrastructure_error");
  assert.deepEqual(personaCallCodes("run-awake-timeout"), ["persona_infrastructure", "persona_infrastructure"]);
});

test("a token limit during a host sleep still blocks immediately", async () => {
  const store = seedSubmission("sleep-token", providerRetryGraph);
  const suspend = scriptedSuspend();
  suspend.asleep = true;
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    throw new ProviderFailure("prompt exceeds model token limit", "prompt_too_long");
  });
  const engine = hostSuspendEngine(store, runner, Date.now, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-sleep-token");
    await waitFor(() => store.getRun("run-sleep-token")?.status === "blocked");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, 1);
  assert.equal(store.getRun("run-sleep-token")?.currentPhase, "provider_token_exhausted");
  assert.deepEqual(personaCallCodes("run-sleep-token"), ["persona_token_exhausted"]);
});

test("a sleep that ended before a call started cannot excuse that call", async () => {
  // The real detector on a fake clock, so each call is judged by the windows it overlaps
  // rather than by a flag: one sleep is recorded during call 1, and calls 2 and 3 run after it.
  const store = seedSubmission("sleep-stale", providerRetryGraph);
  let clock = 4_000_000;
  const monitor = new HostSuspendMonitor({ now: () => clock });
  const awake = (ms: number): void => {
    for (let left = ms; left > 0; left -= HOST_SUSPEND_INTERVAL_MS) {
      clock += Math.min(HOST_SUSPEND_INTERVAL_MS, left);
      monitor.tick();
    }
  };
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    awake(20_000);
    // Only call 1 has a sleep inside it: seventeen minutes, seen by the next heartbeat.
    if (calls === 1) {
      clock += 17 * 60_000;
      monitor.tick();
    }
    throw new Error("codex exec timed out");
  });
  const engine = hostSuspendEngine(store, runner, () => clock, monitor);
  engine.start();
  try {
    engine.activateSubmission("submission-sleep-stale");
    await waitFor(() => {
      const latest = store.latestAttemptForNode("submission-sleep-stale", "p");
      return latest?.attempt === 2 && latest.state === "retry_wait";
    });
    // The host is awake from here on. The earlier window is still on record, which is the point.
    awake(store.latestAttemptForNode("submission-sleep-stale", "p")!.retryAt! - clock);
    engine.wake();
    await waitFor(() => store.getRun("run-sleep-stale")?.status === "blocked");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, 3);
  assert.deepEqual(
    personaCallCodes("run-sleep-stale"),
    ["persona_host_suspended", "persona_infrastructure", "persona_infrastructure"],
  );
  assert.equal(store.getRun("run-sleep-stale")?.currentPhase, "infrastructure_error");
  assert.equal(store.listEvents("run-sleep-stale").some((event) => event.kind === "persona_infrastructure_exhausted"), true);
});

test("a Persona attempt without review input is also excused by a host sleep", async () => {
  // The legacy path: no frozen review input, so the budget is the node's three infrastructure
  // attempts rather than the operation's two calls. Three sleeps would have spent all of it.
  const store = seedSubmission("sleep-legacy", providerRetryGraph);
  const node = providerRetryGraph.nodes.find((candidate) => candidate.id === "p");
  assert.ok(node && node.kind === "persona");
  store.insertAttempt({
    id: "legacy-attempt-1", submissionId: "submission-sleep-legacy", nodeId: "p", attempt: 1,
    state: "queued", persona: node.persona, inputFingerprint: "legacy", now: 1,
  });
  const suspend = scriptedSuspend();
  suspend.asleep = true;
  let clock = 12_000_000;
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    if (calls <= 3) throw new Error("codex exec timed out");
    return JSON.stringify({
      verdict: "pass", summary: "Approved", confidence: 0.9,
      approvalDetails: { reason: "Intent is met", evidence: [] },
    });
  });
  const engine = hostSuspendEngine(store, runner, () => clock, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-sleep-legacy");
    for (let excused = 1; excused <= 3; excused++) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-sleep-legacy", "p");
        return latest?.attempt === excused + 1 && latest.state === "retry_wait";
      });
      assert.equal(store.latestAttemptForNode("submission-sleep-legacy", "p")?.reviewInput, undefined);
      assert.equal(store.getRun("run-sleep-legacy")?.status, "running", `still running after sleep ${excused}`);
      if (excused === 3) suspend.asleep = false;
      clock = store.latestAttemptForNode("submission-sleep-legacy", "p")!.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-sleep-legacy")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, 4);
  assert.equal(store.hostSuspendedAttempts("submission-sleep-legacy", "p"), 3);
  assert.deepEqual(personaCallCodes("run-sleep-legacy"),
    ["persona_host_suspended", "persona_host_suspended", "persona_host_suspended", null]);
  assert.equal(store.listEvents("run-sleep-legacy").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
});

test("every call a host sleep overlaps is excused, however many there are", async () => {
  const store = seedSubmission("sleep-night", providerRetryGraph);
  const suspend = scriptedSuspend();
  suspend.asleep = true;
  let clock = 3_000_000;
  let calls = 0;
  // A night of maintenance wakes: twenty calls in a row fail across a sleep, then the Mac wakes.
  const sleeps = 20;
  const runner = providerRetryRunner(async () => {
    calls++;
    if (calls <= sleeps) throw new Error("codex exec timed out");
    return JSON.stringify({
      verdict: "pass", summary: "Approved", confidence: 0.9,
      approvalDetails: { reason: "Intent is met", evidence: [] },
    });
  });
  const engine = hostSuspendEngine(store, runner, () => clock, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-sleep-night");
    for (let excused = 1; excused <= sleeps; excused++) {
      await waitFor(() => {
        const latest = store.latestAttemptForNode("submission-sleep-night", "p");
        return latest?.attempt === excused + 1 && latest.state === "retry_wait";
      });
      assert.equal(store.getRun("run-sleep-night")?.status, "running", `still running after sleep ${excused}`);
      if (excused === sleeps) suspend.asleep = false;
      clock = store.latestAttemptForNode("submission-sleep-night", "p")!.retryAt!;
      engine.wake();
    }
    await waitFor(() => store.getRun("run-sleep-night")?.status === "completed");
  } finally {
    await engine.stop();
  }
  assert.equal(calls, sleeps + 1);
  assert.deepEqual(personaCallCodes("run-sleep-night"), [...Array(sleeps).fill("persona_host_suspended"), null]);
  assert.equal(store.listEvents("run-sleep-night").some((event) => event.kind === "persona_infrastructure_exhausted"), false);
});

test("a run stopped before a host-sleep retry is scheduled cancels the attempt and queues nothing", async () => {
  const store = seedSubmission("sleep-cancelled", providerRetryGraph);
  const suspend = scriptedSuspend();
  suspend.asleep = true;
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    // The operator cancels while the call is in flight; the call then fails across the sleep.
    store.cancelRun("run-sleep-cancelled", "test_cancel", Date.now());
    throw new Error("codex exec timed out");
  });
  const engine = hostSuspendEngine(store, runner, Date.now, suspend.clock);
  engine.start();
  try {
    engine.activateSubmission("submission-sleep-cancelled");
    await waitFor(() => calls === 1 && /codex exec timed out/.test(
      store.latestAttemptForNode("submission-sleep-cancelled", "p")?.error ?? "",
    ));
  } finally {
    await engine.stop();
  }
  const attempts = store.listAttempts("submission-sleep-cancelled").filter((attempt) => attempt.nodeId === "p");
  assert.equal(attempts.length, 1, "no retry attempt may be queued for a stopped run");
  assert.equal(attempts[0]!.state, "cancelled");
  // The host-sleep branch records the call's own failure, not the "after the submission
  // stopped" note the ordinary infrastructure path writes.
  assert.equal(attempts[0]!.error, "Provider Persona failed: Error: codex exec timed out");
  assert.doesNotMatch(attempts[0]!.error ?? "", /Audit-only/);
  assert.equal(store.listEvents("run-sleep-cancelled").some((event) => event.kind === "persona_retry_scheduled"), false);
  assert.equal(store.getRun("run-sleep-cancelled")?.status, "cancelled");
});

for (const [kind, code, expectedState] of [
  ["token", "prompt_too_long", "blocked"],
  ["retryable", "api_error", "retry_wait"],
] as const) test(`provider ${kind} reason survives a rejected review response`, async () => {
  const id = `provider-after-contract-${kind}`;
  const store = seedSubmission(id, providerRetryGraph);
  let calls = 0;
  const runner = providerRetryRunner(async () => {
    calls++;
    if (calls === 1) return JSON.stringify({
      verdict: "fail", summary: "Registration objection", confidence: 1,
      requestedChanges: [{ basis: "coverage_registration", title: "Register coverage",
        rationale: "Missing coverage declaration", evidence: [{ kind: "goal", quote: "coverage" }] }],
    });
    throw new ProviderFailure("provider refused the corrected review", code);
  });
  const engine = providerRetryEngine(store, runner, Date.now);
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  let error = "";
  try {
    await waitFor(() => expectedState === "blocked"
      ? store.getRun(`run-${id}`)?.status === "blocked"
      : store.latestAttemptForNode(`submission-${id}`, "p")?.state === "retry_wait");
    error = expectedState === "blocked"
      ? (store.getRun(`run-${id}`)?.gateState as { error: string })?.error
      : store.latestAttemptForNode(`submission-${id}`, "p")?.error ?? "";
  } finally {
    if (expectedState === "retry_wait") store.cancelRun(`run-${id}`, "test_cleanup");
    await engine.stop();
  }
  assert.equal(calls, 2);
  assert.match(error, /provider refused the corrected review/);
  assert.doesNotMatch(error, /Persona review contract error/);
});

test("provider retry may start just before the deadline but not at it", async () => {
  for (const [suffix, offset, expectedCalls] of [
    ["before", 10 * 60_000 - 1, 2],
    ["at", 10 * 60_000, 1],
  ] as const) {
    const runId = `run-provider-deadline-${suffix}`;
    const submissionId = `submission-provider-deadline-${suffix}`;
    const store = seedSubmission(`provider-deadline-${suffix}`, providerRetryGraph);
    const firstFailureAt = 2_000_000;
    let clock = firstFailureAt;
    let calls = 0;
    const timeouts: number[] = [];
    const runner = providerRetryRunner(async (_prompt, opts) => {
      calls++;
      timeouts.push(opts?.timeoutMs ?? 0);
      if (calls === 1) throw new ProviderFailure("provider unavailable", "api_error");
      return JSON.stringify({
        verdict: "pass", summary: "Approved", confidence: 0.9,
        approvalDetails: { reason: "Intent is met", evidence: [] },
      });
    });
    const engine = providerRetryEngine(store, runner, () => clock);
    engine.start();
    try {
      engine.activateSubmission(submissionId);
      await waitFor(() => store.latestAttemptForNode(submissionId, "p")?.state === "retry_wait");
      clock = firstFailureAt + offset;
      engine.wake();
      await waitFor(() => ["completed", "blocked"].includes(store.getRun(runId)?.status ?? ""));

      assert.equal(calls, expectedCalls, `${suffix} the deadline`);
      assert.deepEqual(timeouts, suffix === "before" ? [600_000, 1] : [600_000]);
      const run = store.getRun(runId);
      assert.equal(run?.status, suffix === "before" ? "completed" : "blocked");
      if (suffix === "at") {
        assert.equal(run?.currentPhase, "infrastructure_error");
        assert.match(JSON.stringify(run?.gateState), /Provider retry window exhausted/);
      }
    } finally {
      if (store.getRun(runId)?.status === "running") store.cancelRun(runId, "test_cleanup", clock);
      await engine.stop();
    }
  }
});

test("manual infrastructure retry survives restart before sibling activation", async () => {
  const retryGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "failing", kind: "persona", persona: persona("failing", "Failing", "claude", "FAIL_THREE"), position: { x: 100, y: 0 } },
      { id: "slow", kind: "persona", persona: persona("slow", "Slow", "codex", "SLOW_ONCE"), position: { x: 100, y: 100 } },
      { id: "cancelled", kind: "persona", persona: persona("cancelled", "Cancelled", "codex", "CANCELLED"), position: { x: 100, y: 200 } },
      { id: "join", kind: "all_pass", position: { x: 200, y: 50 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 50 } },
    ],
    edges: [
      { id: "s-failing", source: "session", sourcePort: "submitted", target: "failing", targetPort: "activate" },
      { id: "s-slow", source: "session", sourcePort: "submitted", target: "slow", targetPort: "activate" },
      { id: "s-cancelled", source: "session", sourcePort: "submitted", target: "cancelled", targetPort: "activate" },
      { id: "failing-pass", source: "failing", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "failing-fail", source: "failing", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "slow-pass", source: "slow", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "slow-fail", source: "slow", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "cancelled-pass", source: "cancelled", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "cancelled-fail", source: "cancelled", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("concurrent-retry", retryGraph);
  const engine = new WorkflowEngine(store);
  engine.activateSubmission("submission-concurrent-retry");
  const firstFailing = store.latestAttemptForNode("submission-concurrent-retry", "failing")!;
  store.finishAttempt(firstFailing.id, { state: "error", error: "provider unavailable" }, 10);
  store.insertAttempt({
    id: "failing-attempt-2",
    submissionId: "submission-concurrent-retry",
    nodeId: "failing",
    attempt: 2,
    state: "error",
    persona: firstFailing.persona,
    inputFingerprint: firstFailing.inputFingerprint,
    error: "provider unavailable",
    now: 11,
  });
  const exhausted = store.insertAttempt({
    id: "failing-attempt-3",
    submissionId: "submission-concurrent-retry",
    nodeId: "failing",
    attempt: 3,
    state: "error",
    persona: firstFailing.persona,
    inputFingerprint: firstFailing.inputFingerprint,
    error: "provider unavailable",
    now: 12,
  });
  const slow = store.latestAttemptForNode("submission-concurrent-retry", "slow")!;
  store.finishAttempt(slow.id, {
    state: "error",
    error: "Interrupted final attempt",
  }, 13);
  store.insertAttempt({
    id: "slow-attempt-2",
    submissionId: "submission-concurrent-retry",
    nodeId: "slow",
    attempt: 2,
    state: "error",
    persona: slow.persona,
    inputFingerprint: slow.inputFingerprint,
    error: "provider unavailable",
    now: 14,
  });
  store.insertAttempt({
    id: "slow-attempt-3",
    submissionId: "submission-concurrent-retry",
    nodeId: "slow",
    attempt: 3,
    state: "error",
    persona: slow.persona,
    inputFingerprint: slow.inputFingerprint,
    error: "provider unavailable",
    now: 15,
  });
  const cancelled = store.latestAttemptForNode("submission-concurrent-retry", "cancelled")!;
  store.finishAttempt(cancelled.id, {
    state: "cancelled",
    error: "Audit-only result after the submission stopped",
  }, 16);
  store.setSubmissionState("submission-concurrent-retry", "failed", 17);
  store.setRunState(
    "run-concurrent-retry",
    "blocked",
    "infrastructure_error",
    { nodeId: "failing" },
    17,
  );
  store.manualInfrastructureRetry(
    "run-concurrent-retry",
    "submission-concurrent-retry",
    exhausted,
    "retry-concurrent",
    "retry-concurrent-attempt",
    20,
  );
  engine.start();
  await engine.stop();

  assert.deepEqual(
    store.listAttempts("submission-concurrent-retry")
      .filter((attempt) => attempt.nodeId === "slow")
      .sort((a, b) => a.attempt - b.attempt)
      .map((attempt) => [attempt.attempt, attempt.state]),
    [[1, "error"], [2, "error"], [3, "error"], [4, "queued"]],
  );
  assert.deepEqual(
    store.listAttempts("submission-concurrent-retry")
      .filter((attempt) => attempt.nodeId === "cancelled")
      .sort((a, b) => a.attempt - b.attempt)
      .map((attempt) => [attempt.attempt, attempt.state]),
    [[1, "cancelled"], [2, "queued"]],
  );
  assert.equal(
    store.latestAttemptForNode("submission-concurrent-retry", "failing")?.attempt,
    4,
  );
  assert.equal(store.getRun("run-concurrent-retry")?.status, "running");
  store.cancelRun("run-concurrent-retry", "test_cleanup", 21);
});

test("recovery blocks a persisted exhausted infrastructure attempt", async () => {
  const recoveryGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("recover", "Recover", "claude", "REVIEW"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("exhausted-recovery", recoveryGraph);
  const inactiveEngine = new WorkflowEngine(store);
  inactiveEngine.activateSubmission("submission-exhausted-recovery");
  const first = store.latestAttemptForNode("submission-exhausted-recovery", "p")!;
  store.finishAttempt(first.id, { state: "error", error: "provider unavailable" }, 10);
  store.insertAttempt({
    id: "exhausted-recovery-attempt-2",
    submissionId: "submission-exhausted-recovery",
    nodeId: "p",
    attempt: 2,
    state: "error",
    persona: first.persona,
    inputFingerprint: first.inputFingerprint,
    error: "provider unavailable",
    now: 11,
  });
  store.insertAttempt({
    id: "exhausted-recovery-attempt-3",
    submissionId: "submission-exhausted-recovery",
    nodeId: "p",
    attempt: 3,
    state: "error",
    persona: first.persona,
    inputFingerprint: first.inputFingerprint,
    error: "provider unavailable",
    now: 12,
  });

  const recoveryEngine = new WorkflowEngine(store);
  recoveryEngine.start();
  await recoveryEngine.stop();

  const run = store.getRun("run-exhausted-recovery");
  assert.equal(run?.status, "blocked");
  assert.equal(run?.currentPhase, "infrastructure_error");
  assert.equal(
    store.listAttempts("submission-exhausted-recovery")
      .filter((attempt) => attempt.nodeId === "p").length,
    3,
  );
  store.cancelRun("run-exhausted-recovery", "test_cleanup", 13);
});

test("cancelling a running Persona makes its later verdict audit-only", async () => {
  const cancelGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("cancel", "Cancel", "codex", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("cancel", cancelGraph);
  let release!: (value: string) => void;
  const response = new Promise<string>((resolve) => { release = resolve; });
  let started = false;
  let auditedAttemptId: string | null = null;
  const fake: LlmRunner = {
    id: "codex",
    label: "deferred",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      auditedAttemptId = store.listAttempts("submission-cancel")
        .find((attempt) => attempt.nodeId === "p" && attempt.state === "running")?.id ?? null;
      started = true;
      return response;
    },
  };
  let runUpdates = 0;
  const engine = new WorkflowEngine(store, () => { runUpdates++; }, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "codex", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-cancel");
  await waitFor(() => started);
  assert.ok(auditedAttemptId);
  store.cancelRun("run-cancel", "cancelled:test", 10);
  const updatesBeforeAudit = runUpdates;
  release(JSON.stringify({
    verdict: "pass",
    summary: "late approval",
    approvalDetails: {
      reason: "late",
      evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }],
    },
    confidence: 1,
  }));
  await waitFor(() => store.getAttempt(auditedAttemptId!)?.verdict !== null);
  await engine.stop();

  assert.ok(runUpdates > updatesBeforeAudit);
  const attempt = store.getAttempt(auditedAttemptId);
  assert.equal(attempt?.state, "cancelled");
  assert.equal((attempt?.verdict as { verdict?: string } | null)?.verdict, "pass");
  assert.equal(store.listReceipts("submission-cancel").some((receipt) => receipt.edgeId === "p-pass"), false);
  const call = openDb().prepare(
    `SELECT state FROM workflow_llm_calls WHERE run_id = 'run-cancel'`,
  ).get() as { state: string };
  assert.equal(call.state, "cancelled");
});

test("cancelling during an invalid Persona reply prevents a fresh parse-retry call", async () => {
  const cancelGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p", kind: "persona", persona: persona("cancel-retry", "Cancel retry", "codex", "review"), position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
      { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("cancel-retry", cancelGraph);
  let release!: (value: string) => void;
  const response = new Promise<string>((resolve) => { release = resolve; });
  let calls = 0;
  const fake: LlmRunner = {
    id: "codex",
    label: "deferred invalid reply",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      calls++;
      return response;
    },
  };
  let runUpdates = 0;
  const engine = new WorkflowEngine(store, () => { runUpdates++; }, {
    runnerFor: () => fake,
    resolveExecution: () => ({
      runner: { id: "codex", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-cancel-retry");
  await waitFor(() => calls === 1);
  store.cancelRun("run-cancel-retry", "cancelled:test", 10);
  const updatesBeforeAudit = runUpdates;
  release("not json");
  await engine.stop();

  assert.ok(runUpdates > updatesBeforeAudit);
  assert.equal(calls, 1);
  assert.equal(store.latestAttemptForNode("submission-cancel-retry", "p")?.state, "cancelled");
  const llmCalls = openDb().prepare(
    `SELECT COUNT(*) AS total FROM workflow_llm_calls WHERE run_id = 'run-cancel-retry'`,
  ).get() as { total: number };
  assert.equal(llmCalls.total, 1);
});

// ---- Check nodes ----
//
// What is at stake: a Check writes a SYNTHETIC verdict so the Join, the repair packet and
// run detail need no special case. If any of that stopped being true the failure is silent -
// the run advances, the card renders, and a failing build simply never reaches the agent.
//
// The other half is the budget. `pump()` wraps a whole attempt in ONE limiter, so the kind
// has to be resolved before either is acquired. An inner check limiter would leave every
// waiting and running check occupying one of the three tool-less model-review slots, which
// is exactly what a separate budget exists to prevent, and nothing about the run would look
// wrong while it happened.

/** Session → p1 (Persona) and gate (Check) → Join → End, with the usual repair route. */
const checkGraph: PublishedWorkflowGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "p1", kind: "persona", persona: persona("p1", "Claude reviewer", "claude", "PASS_PERSONA"), position: { x: 200, y: 0 } },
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

const passingRunner = (id: LlmRunnerId): LlmRunner => ({
  id,
  label: id,
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    return JSON.stringify({
      verdict: "pass",
      summary: "Approved",
      approvalDetails: { reason: "Intent is met", evidence: [] },
      confidence: 0.9,
    });
  },
});

const passingExecution = (snapshot: { runner: LlmRunnerId | null; model: string | null }): PersonaExecutionView => ({
  runner: { id: snapshot.runner ?? "claude", source: "config", unknown: null },
  model: { id: snapshot.model ?? "fake-model", source: "config" },
});

/**
 * Consent, without commands. The two are separately owned now: policy is a settings blob and
 * the commands live in the Global Command catalog, so an engine fixture supplies both.
 */
const checkPolicy = (over: Record<string, unknown> = {}) => ({
  skipPassedJudges: true,
  liveEnabled: false,
  repoAllowlist: ["/repo"],
  kindWorkflowDefaults: { ship: null },
  retention: { rawEvidenceDays: 30, completedRunDays: 180, maxCompletedRuns: 1_000 },
  checksEnabled: true,
  ...over,
});

/** A catalog reader over the given per-slot overrides, in the shape the engine injects. */
const checkCatalog = (
  bySlot: Partial<Record<WorkflowCheckSlot, WorkflowCommandOverride[]>> = {
    test: [{ repoRoot: "/repo", command: ["npm", "test"] }],
  },
  defaults: Partial<Record<WorkflowCheckSlot, string[]>> = {},
) =>
  (slot: WorkflowCheckSlot): WorkflowCommandView | null => ({
    ...emptyWorkflowCommandView(slot),
    defaultCommand: defaults[slot] ?? null,
    overrides: bySlot[slot] ?? [],
  });

/** The catalog a machine that has configured nothing projects: the empty built-in slots. */
const emptyCatalog = () => checkCatalog({});

test("a passing check advances the graph and reaches the End through the Join", async () => {
  const store = seedSubmission("check-pass", checkGraph);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    checkDeps: () => ({
      execute: async () => ({ kind: "exited", exitCode: 0, output: "42 passing\n", truncatedBytes: 0 }),
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-pass");
  await waitFor(() => store.getRun("run-check-pass")?.status === "completed");
  await engine.stop();

  const attempt = store.listAttempts("submission-check-pass").find((item) => item.nodeId === "gate");
  assert.ok(attempt);
  assert.equal(attempt.state, "completed");
  // No runner and no model: a check is not a model call, and stamping it with a provider it
  // never used would put a fiction in front of whoever reads the run.
  assert.equal(attempt.runner, null);
  assert.equal(attempt.model, null);
  assert.equal(attempt.persona, null);
  // The RAW outcome in output_json, so run detail prints an exit code rather than parsing
  // one back out of prose.
  const outcome = attempt.output as Record<string, unknown>;
  assert.equal(outcome.status, "passed");
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.slot, "test");
  assert.deepEqual(outcome.command, ["npm", "test"]);
  // And a synthetic verdict beside it, which is what the Join actually reads.
  assert.equal((attempt.verdict as Record<string, unknown>).verdict, "pass");
  const receipts = store.listReceipts("submission-check-pass");
  assert.equal(receipts.filter((receipt) => receipt.edgeId === "gate-pass").length, 1);
  assert.equal(receipts.filter((receipt) => receipt.edgeId === "gate-fail").length, 0);
  assert.equal(store.getRun("run-check-pass")?.currentPhase, "complete");
});

test("a downstream Persona receives frozen Check evidence in its prompt and input identity", async () => {
  const sequentialGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "gate", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      {
        id: "auditor",
        kind: "persona",
        persona: persona("auditor", "Test Evidence Auditor", "claude", "Review the test evidence."),
        position: { x: 200, y: 0 },
      },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 0 } },
    ],
    edges: [
      { id: "submitted", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
      { id: "checked", source: "gate", sourcePort: "pass", target: "auditor", targetPort: "activate" },
      { id: "check-repair", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      { id: "approved", source: "auditor", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "review-repair", source: "auditor", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("check-evidence", sequentialGraph);
  const prompts: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: (id) => ({
      ...passingRunner(id),
      async run(prompt) {
        prompts.push(prompt);
        const check = store.listAttempts("submission-check-evidence")
          .find((attempt) => attempt.nodeId === "gate");
        assert.ok(check);
        return JSON.stringify({
          verdict: "pass",
          summary: "The frozen Check evidence passed",
          approvalDetails: {
            reason: "The retained output records the regression pass",
            evidence: [{
              kind: "check",
              path: check.id,
              quote: "ok 13 - regression retained",
            }],
          },
          confidence: 1,
        });
      },
    }),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    checkDeps: () => ({
      execute: async () => ({
        kind: "exited",
        exitCode: 0,
        output: "TAP version 13\nok 13 - regression retained\n",
        truncatedBytes: 1_393,
      }),
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-evidence");
  await waitFor(() => store.getRun("run-check-evidence")?.status === "completed");
  await engine.stop();

  const attempts = store.listAttempts("submission-check-evidence");
  const check = attempts.find((attempt) => attempt.nodeId === "gate")!;
  const auditor = attempts.find((attempt) => attempt.nodeId === "auditor")!;
  assert.deepEqual(auditor.checkEvidence, [{
    nodeId: "gate",
    attemptId: check.id,
    attempt: 1,
    slot: "test",
    status: "passed",
    command: ["npm", "test"],
    exitCode: 0,
    outputTail: "TAP version 13\nok 13 - regression retained\n",
    omittedBytes: 1_393,
    artifacts: [],
    headSha: "abc",
    note: "`npm test` passed.",
  }]);
  assert.notEqual(
    auditor.inputFingerprint,
    "fingerprint-check-evidence:auditor",
    "the Persona cache identity must include its frozen Check evidence",
  );
  assert.deepEqual(
    auditor.verdict,
    {
      verdict: "pass",
      summary: "The frozen Check evidence passed",
      approvalDetails: {
        reason: "The retained output records the regression pass",
        evidence: [{
          kind: "check",
          path: check.id,
          quote: "ok 13 - regression retained",
        }],
      },
      confidence: 1,
    },
  );
  assert.equal(prompts.length, 1);
  for (const expected of [check.id, "ok 13 - regression retained", '"omittedBytes": 1393', '"check"']) {
    assert.ok(prompts[0]!.includes(expected), `Persona prompt omitted ${expected}`);
  }
  const event = store.listEvents("run-check-evidence").find((item) => item.kind === "check_outcome")!;
  assert.deepEqual(event.payload, {
    nodeId: "gate",
    attemptId: check.id,
    slot: "test",
    status: "passed",
    exitCode: 0,
    headSha: "abc",
    outputBytes: Buffer.byteLength("TAP version 13\nok 13 - regression retained\n"),
    omittedBytes: 1_393,
  });
  const auditEvent = store.listEvents("run-check-evidence")
    .find((item) => item.kind === "test_evidence_audit")!;
  assert.equal(auditEvent.eventId, `audit:${evidenceTelemetryKey("attempt", auditor.id)}`);
  assert.deepEqual(auditEvent.payload, {
    nodeId: "auditor",
    submissionKey: evidenceTelemetryKey("submission", "submission-check-evidence"),
    // The two identifiers a guidance-revision comparison is made of, asserted from the
    // engine rather than from the pure builder: the version is only reachable here, and a
    // telemetry event that cannot name which guidance produced it cannot be compared to the
    // next revision at all. The digest is derived, never a literal, so re-wording the
    // fixture's guidance cannot leave a stale hash asserted as this one's identity.
    workflowId: "workflow-check-evidence",
    workflowVersion: 1,
    guidance: {
      personaId: "auditor",
      revision: 1,
      digest: guidanceDigest("Review the test evidence."),
    },
    round: 1,
    segment: 0,
    firstSubmission: true,
    firstAuditorAttempt: true,
    readinessSnapshot: {
      policy: "off",
      evaluatorVersion: null,
      status: "not_evaluated",
    },
    outcome: "pass",
    rejectionCategories: [],
    evidenceReadiness: {
      imageCount: 0,
      textArtifactCount: 0,
      checkCount: 1,
      checkOmittedBytes: 1_393,
      transcriptMessageCount: 0,
      transcriptTruncated: false,
      transcriptOmittedHeadBytes: 0,
      transcriptMiddleOmitted: false,
    },
    downstreamProofRequests: [],
    possibleDownstreamProofOverreach: false,
  });
});

test("a repository-neutral global default runs, at the checkout root", async () => {
  // The catalog's whole point, driven through the engine rather than through resolution
  // alone: this run's binding names `/repo`, the catalog holds NO override for it, and the
  // gate still runs. Before the catalog, a repository nobody had configured skipped forever.
  const store = seedSubmission("check-default", checkGraph);
  const seen: Array<{ command: string[]; workingSubpath: string }> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog({}, { test: ["npm", "test"] }),
    checkDeps: () => ({
      execute: async (request) => {
        seen.push({ command: request.command, workingSubpath: request.workingSubpath });
        return { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-default");
  await waitFor(() => store.getRun("run-check-default")?.status === "completed");
  await engine.stop();

  assert.deepEqual(seen, [{ command: ["npm", "test"], workingSubpath: "" }]);
  const attempt = store.listAttempts("submission-check-default").find((item) => item.nodeId === "gate");
  assert.ok(attempt);
  assert.equal((attempt.output as Record<string, unknown>).status, "passed");
});

test("an uncommitted submission pins its Commands to the review snapshot, never the HEAD it started from", async () => {
  // A ship task submits before committing. Pinned to HEAD, its gates judged the base commit
  // and passed whatever the task had done.
  const snapshot = "d".repeat(40);
  const store = seedSubmission("check-snapshot", checkGraph, {
    ...context,
    evidence: { ...context.evidence, workingTreeDirty: true, workingTreeStatus: [" M src/app.ts"], reviewCommit: snapshot },
  });
  const pinned: Array<string | null> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog({}, { test: ["npm", "test"] }),
    checkDeps: () => ({
      execute: async (request) => {
        pinned.push(request.headSha);
        return { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-snapshot");
  await waitFor(() => store.getRun("run-check-snapshot")?.status === "completed");
  await engine.stop();
  assert.deepEqual(pinned, [snapshot]);
});

test("reviewedCommit prefers an observed PR head, then the review snapshot, then the legacy HEAD", () => {
  assert.equal(reviewedCommit("p".repeat(40), { headSha: "abc", reviewCommit: "d".repeat(40) }), "p".repeat(40));
  assert.equal(reviewedCommit(null, { headSha: "abc", reviewCommit: "d".repeat(40) }), "d".repeat(40));
  assert.equal(reviewedCommit(null, { headSha: "abc", reviewCommit: null }), "abc");
  assert.equal(reviewedCommit(null, { headSha: "abc" }), "abc");
});

test("a failing check returns a repair packet to the Session, citing its own output", async () => {
  const store = seedSubmission("check-fail", checkGraph);
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: passingRunner,
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => checkPolicy(),
      workflowCommand: checkCatalog(),
      checkDeps: () => ({
        execute: async () => ({
          kind: "exited",
          exitCode: 1,
          output: "src/thing.ts(4,1): error TS2345: nope\n",
          truncatedBytes: 0,
        }),
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-check-fail");
  await waitFor(() => store.getRun("run-check-fail")?.status === "waiting_for_session");
  await waitFor(() => store.listDeliveries("run-check-fail").length === 1);
  await manager.stop();

  const attempt = store.listAttempts("submission-check-fail").find((item) => item.nodeId === "gate")!;
  const verdict = attempt.verdict as {
    verdict: string;
    requestedChanges: Array<{ title: string; rationale: string; evidence: Array<{ kind: string; quote: string }> }>;
  };
  assert.equal(verdict.verdict, "fail");
  assert.equal(verdict.requestedChanges.length, 1);
  assert.match(verdict.requestedChanges[0]!.rationale, /TS2345/);
  // A requested change must cite something. This phase answers that by ADDING an evidence
  // kind rather than exempting check-authored changes: the rule exists so a human can trace
  // a claim to its source, and a command's own output is exactly that source.
  assert.deepEqual(verdict.requestedChanges[0]!.evidence.map((item) => item.kind), ["check"]);
  assert.match(verdict.requestedChanges[0]!.evidence[0]!.quote, /TS2345/);
  // The Join saw a fail and routed the round back to the Session.
  assert.equal(store.getRun("run-check-fail")?.currentPhase, "persona_feedback");
  assert.equal(store.getSubmission("submission-check-fail")?.status, "waiting_for_session");
  const delivery = store.listDeliveries("run-check-fail")[0]!;
  assert.equal(delivery.kind, "persona_feedback");
  assert.equal(delivery.state, "prepared");
  assert.match(delivery.payload, /## Command · test/);
  assert.match(delivery.payload, /TS2345/);
  // A repository override was written for this checkout, so no configuration note is added.
  assert.equal((attempt.output as Record<string, unknown>).commandSource, "override");
  assert.doesNotMatch(delivery.payload, /configure_workflow_command/);
});

async function failingDefaultPacket(name: string, output: string, truncatedBytes = 0) {
  const store = seedSubmission(name, checkGraph);
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: passingRunner,
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => checkPolicy(),
      workflowCommand: checkCatalog({}, { test: ["make", "test"] }),
      checkDeps: () => ({
        execute: async () => ({ kind: "exited", exitCode: 2, output, truncatedBytes }),
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission(`submission-${name}`);
  await waitFor(() => store.listDeliveries(`run-${name}`).length === 1);
  await manager.stop();
  const attempt = store.listAttempts(`submission-${name}`).find((item) => item.nodeId === "gate")!;
  const change = (attempt.verdict as { requestedChanges: Array<{ title: string; rationale: string }> })
    .requestedChanges[0]!;
  return { attempt, change, payload: store.listDeliveries(`run-${name}`)[0]!.payload };
}

test("a machine-wide default the repository does not provide asks for configuration, never a Makefile", async () => {
  const { attempt, change, payload } = await failingDefaultPacket(
    "check-misfit",
    "make: *** No rule to make target 'test'.  Stop.\n",
  );
  assert.equal((attempt.output as Record<string, unknown>).commandSource, "default");
  assert.equal(change.title, "Configure the test Command for this repository; do not add files to satisfy it");
  assert.doesNotMatch(change.title, /Fix the failing/);
  assert.match(change.rationale, /`make test`, which is Mission Control's machine-wide default/);
  assert.match(change.rationale, /No rule to make target 'test'/);
  assert.match(change.rationale, /Do not create a Makefile/);
  assert.match(change.rationale, /asks the operator to confirm through a request_input card that Mission Control writes/);
  assert.match(change.rationale, /configure_workflow_command\(\{ runId: "run-check-misfit", slot: "test"/);
  assert.match(change.rationale, /resubmitUnchanged: true/);
  // The procedure reaches the Session intact, ahead of the command output it explains.
  assert.match(payload, /Configure the test Command for this repository/);
  assert.match(payload, /configure_workflow_command/);
  assert.ok(payload.indexOf("request_input") < payload.indexOf("Command output:"));
});

test("a nested make failing inside a real `make test` target stays an ordinary failure", async () => {
  // The repository provides `make test`; its recipe runs a sub-make that cannot find its own
  // target. That is a failure inside a real test command, never a missing workflow Command.
  const { change } = await failingDefaultPacket(
    "check-nested-make",
    "make -C fixtures build\nmake[1]: *** No rule to make target 'build'.  Stop.\nmake: *** [Makefile:4: test] Error 2\n",
  );
  assert.equal(change.title, "Fix the failing test check");
  assert.doesNotMatch(change.rationale, /Do not create a Makefile/);
  assert.match(change.rationale, /make\[1\]: \*\*\* No rule to make target 'build'/);
});

test("an independent nested make refusing `test` inside a real `make test` recipe stays an ordinary failure", async () => {
  // Captured from GNU make 3.81: the recipe `cd sub && env -u MAKELEVEL make test` starts a
  // SEPARATE make, so its refusal speaks as `make:` and names `test` exactly like the outer
  // make refusing would. The echoed recipe and the outer `*** [test] Error 2` show the
  // configured target ran, so this is a failure inside the repository's own test command.
  const { change } = await failingDefaultPacket(
    "check-independent-make",
    "cd sub && env -u MAKELEVEL make test\nmake: *** No rule to make target `test'.  Stop.\nmake: *** [test] Error 2\n",
  );
  assert.equal(change.title, "Fix the failing test check");
  assert.doesNotMatch(change.rationale, /Do not create a Makefile/);
  assert.match(change.rationale, /make: \*\*\* \[test\] Error 2/);
});

test("a refusal in the tail of truncated output stays an ordinary failure", async () => {
  // A launcher's refusal is a few lines. Output large enough to be truncated came from a
  // command that ran, so a matching refusal in its retained tail is something that command
  // ran - never the configured command being missing - whatever the tail happens to hold.
  const { attempt, change } = await failingDefaultPacket(
    "check-truncated",
    "make: *** No rule to make target 'test'.  Stop.\n",
    50_000,
  );
  assert.ok(((attempt.output as Record<string, unknown>).truncatedBytes as number) > 0);
  assert.equal(change.title, "Fix the failing test check");
  assert.doesNotMatch(change.rationale, /Do not create a Makefile/);
  assert.match(change.rationale, /No rule to make target 'test'/);
  // The same bytes untruncated are the configuration repair, so truncation alone decided it.
  const { change: whole } = await failingDefaultPacket(
    "check-untruncated",
    "make: *** No rule to make target 'test'.  Stop.\n",
  );
  assert.match(whole.title, /^Configure the test Command for this repository/);
});

test("an unrecognized failure of a machine-wide default keeps the code repair and adds the configuration note", async () => {
  const { change } = await failingDefaultPacket("check-default-fail", "1 failing\n  AssertionError: expected 2\n");
  assert.equal(change.title, "Fix the failing test check");
  assert.match(change.rationale, /AssertionError/);
  assert.match(change.rationale, /Note: `make test` is Mission Control's machine-wide default/);
  assert.match(change.rationale, /do not add files to satisfy it/);
  assert.match(change.rationale, /configure_workflow_command/);
});

test("startup recovery retries a persisted Check infrastructure error", async () => {
  const recoveryGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "gate", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "s-gate", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
      { id: "gate-pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "gate-fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("check-recovery", recoveryGraph);
  const inactive = new WorkflowEngine(store);
  inactive.activateSubmission("submission-check-recovery");
  const first = store.latestAttemptForNode("submission-check-recovery", "gate")!;
  store.finishAttempt(first.id, { state: "error", error: "lease interrupted" }, 10);

  const recovered = new WorkflowEngine(store);
  recovered.start();
  const attempts = store.listAttempts("submission-check-recovery")
    .filter((attempt) => attempt.nodeId === "gate")
    .sort((a, b) => a.attempt - b.attempt);
  assert.deepEqual(attempts.map((attempt) => [attempt.attempt, attempt.state]), [
    [1, "error"],
    [2, "retry_wait"],
  ]);
  assert.equal(attempts[1]?.persona, null);
  await recovered.stop();
  store.cancelRun("run-check-recovery", "test_cleanup", 11);
});

test("an unconfigured slot passes without the executor ever being asked", async () => {
  // The contract a shipped workflow with check gates rests on, asserted end to end rather
  // than only at the unit boundary: a fresh install has configured nothing.
  const store = seedSubmission("check-skip", checkGraph);
  let asked = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: emptyCatalog(),
    checkDeps: () => ({
      execute: async () => {
        asked += 1;
        return { kind: "exited", exitCode: 1, output: "should never run", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-skip");
  await waitFor(() => store.getRun("run-check-skip")?.status === "completed");
  await engine.stop();

  assert.equal(asked, 0);
  const attempt = store.listAttempts("submission-check-skip").find((item) => item.nodeId === "gate")!;
  assert.equal((attempt.output as Record<string, unknown>).status, "skipped");
  assert.equal((attempt.verdict as Record<string, unknown>).verdict, "pass");
});

test("a check that could not run is an infrastructure retry, never a fail verdict", async () => {
  const store = seedSubmission("check-infra", checkGraph);
  let calls = 0;
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    checkDeps: () => ({
      execute: async () => {
        calls += 1;
        return { kind: "infrastructure", reason: "timed out after 600000ms" };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-infra");
  await waitFor(() => store.getRun("run-check-infra")?.status === "blocked");
  await engine.stop();

  // Three attempts and then blocked, exactly as a Persona's infrastructure path does.
  assert.equal(calls, 3);
  const attempts = store.listAttempts("submission-check-infra").filter((item) => item.nodeId === "gate");
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every((item) => item.state === "error"));
  // The load-bearing assertion: no fail receipt anywhere, so nothing accused the change of
  // breaking a build that never finished running.
  const receipts = store.listReceipts("submission-check-infra");
  assert.equal(receipts.filter((receipt) => receipt.edgeId.startsWith("gate-")).length, 0);
  assert.equal(store.getRun("run-check-infra")?.currentPhase, "infrastructure_error");
});

test("a check does not spend a review slot, and a review does not spend a check slot", async () => {
  // Both directions, because getting the routing wrong in either produces a stall nobody
  // can see: a shared budget just looks like a slow daemon.
  const held: Array<() => void> = [];
  const holdOne = () => new Promise<void>((resolve) => held.push(resolve));

  const store = seedSubmission("check-budget", checkGraph);
  // A review scheduler already saturated at its ceiling, and a check limiter already
  // saturated at its own.
  const reviewBusy = { active: 0 };
  const checkBusy = { active: 0 };
  const engine = new WorkflowEngine(store, () => {}, {
    retryBaseMs: 1,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    schedule: async (fn) => {
      reviewBusy.active += 1;
      try {
        return await fn();
      } finally {
        reviewBusy.active -= 1;
      }
    },
    checkSchedule: async (fn) => {
      checkBusy.active += 1;
      try {
        return await fn();
      } finally {
        checkBusy.active -= 1;
      }
    },
    checkDeps: () => ({
      execute: async () => {
        // While the check runs, no review slot may be held by it.
        assert.equal(reviewBusy.active, 0, "a check must not occupy a review slot");
        await holdOne();
        return { kind: "exited", exitCode: 0, output: "", truncatedBytes: 0 };
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-budget");
  await waitFor(() => checkBusy.active === 1);
  // The Persona review runs to completion while the check is still held, so it plainly did
  // not queue behind the check's budget.
  await waitFor(() =>
    store.listAttempts("submission-check-budget")
      .some((item) => item.nodeId === "p1" && item.state === "completed"));
  for (const release of held) release();
  await waitFor(() => store.getRun("run-check-budget")?.status === "completed");
  await engine.stop();
});

// ---- The shipped workflow's deterministic gate, end to end ----
//
// What is at stake is the entire reason No-Mistakes Review version 3 exists: a change that
// does not compile must cost ZERO model calls. That claim is about the shipped graph, not
// about a graph a test drew, so this drives the real catalog entry - if a future edit
// reordered the stages or wired the gate's pass route past the reviewers, every assertion
// above would still pass and this one would not.

const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");

const shippedV3 = () => {
  const builtin = BUILTIN_WORKFLOWS.find((item) => item.definition.id === "builtin-workflow:no-mistakes-review")!;
  return builtin.versions[2]!.graph;
};

/** A runner that fails the test if a Persona is ever asked to review. */
const forbiddenRunner = (id: LlmRunnerId): LlmRunner => ({
  id,
  label: id,
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    throw new Error("a Persona was asked to review a change whose deterministic gate failed");
  },
});

test("the shipped v3 gate fails a broken build at stage 1 with zero Persona calls spent", async () => {
  const store = seedSubmission("nmr-gate", shippedV3());
  const spawned: string[] = [];
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: forbiddenRunner,
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      workflowPolicy: () => checkPolicy(),
      workflowCommand: checkCatalog({
        typecheck: [{ repoRoot: "/repo", command: ["npm", "run", "typecheck"] }],
        test: [{ repoRoot: "/repo", command: ["npm", "test"] }],
      }),
      checkDeps: () => ({
        execute: async (request) => {
          spawned.push(request.slot);
          // Typecheck is broken; the test command would have passed. One failing gate is
          // enough, which is what an all-pass Join means.
          return request.slot === "typecheck"
            ? {
                kind: "exited",
                exitCode: 2,
                output: "src/thing.ts(4,1): error TS2345: nope\n",
                truncatedBytes: 0,
              }
            : { kind: "exited", exitCode: 0, output: "ok\n", truncatedBytes: 0 };
        },
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-nmr-gate");
  await waitFor(() => store.getRun("run-nmr-gate")?.status === "waiting_for_session");
  await waitFor(() => store.listDeliveries("run-nmr-gate").length === 1);
  await manager.stop();

  const attempts = store.listAttempts("submission-nmr-gate");
  // THE assertion. Not one Persona node was attempted, so not one model call was spent.
  assert.deepEqual(
    attempts.filter((item) => item.persona !== null).map((item) => item.nodeId),
    [],
    "a Persona ran behind a failing deterministic gate",
  );
  for (const id of ["nmr-intent-conformance", "nmr-code-risk", "nmr-test-evidence", "nmr-documentation"]) {
    assert.ok(!attempts.some((item) => item.nodeId === id), `${id} was attempted`);
  }
  // Both checks in the stage ran - they are peers on one submission, not a short-circuit.
  assert.deepEqual([...spawned].sort(), ["test", "typecheck"]);

  // And the failure came back as a repair packet naming the gate and quoting its own output.
  const gate = attempts.find((item) => item.nodeId === "nmr-check-typecheck")!;
  const gateVerdict = gate.verdict as {
    verdict: string;
    requestedChanges: Array<{ evidence: Array<{ path?: string }> }>;
  };
  assert.equal(gateVerdict.verdict, "fail");
  assert.equal(gateVerdict.requestedChanges[0]?.evidence[0]?.path, gate.id);
  const delivery = store.listDeliveries("run-nmr-gate")[0]!;
  assert.match(delivery.payload, /## Command · typecheck/);
  assert.match(delivery.payload, /TS2345/);
  assert.equal(store.getSubmission("submission-nmr-gate")?.status, "waiting_for_session");
});

test("the shipped v3 gate passes untouched on a machine that configured no commands", async () => {
  // The safety property that makes shipping check gates in a built-in defensible: with
  // nothing configured the stage is skipped, passes, and the workflow behaves as version 1
  // did - so the four reviewers DO run, which is the other half of the claim.
  const store = seedSubmission("nmr-unconfigured", shippedV3());
  const reviewed: string[] = [];
  const manager = new WorkflowManager(new Registry(), store, {
    engine: {
      concurrency: 3,
      runnerFor: (id) => ({
        ...passingRunner(id),
        async run(...args: unknown[]) {
          reviewed.push(id);
          return passingRunner(id).run(...(args as Parameters<LlmRunner["run"]>));
        },
      }),
      resolveExecution: passingExecution,
      retryBaseMs: 1,
      // Checks enabled and the repository authorized, but NO command for either slot.
      workflowPolicy: () => checkPolicy(),
      workflowCommand: emptyCatalog(),
      checkDeps: () => ({
        execute: async () => {
          throw new Error("an unconfigured slot must never reach the execution runtime");
        },
      }),
    },
  });
  manager.engine.start();
  manager.engine.activateSubmission("submission-nmr-unconfigured");
  await waitFor(() => store.getRun("run-nmr-unconfigured")?.status === "completed", 10_000);
  await manager.stop();

  const attempts = store.listAttempts("submission-nmr-unconfigured");
  const gate = attempts.find((item) => item.nodeId === "nmr-check-typecheck")!;
  assert.equal((gate.verdict as { verdict: string }).verdict, "pass");
  // A skip is never mistaken for a gate that ran: it says which of the two happened.
  assert.match(JSON.stringify(gate.verdict), /skip|configur/i);
  // The reviewers behind it ran, so the workflow did what version 1 does.
  for (const id of ["nmr-intent-conformance", "nmr-code-risk", "nmr-test-evidence", "nmr-documentation"]) {
    assert.ok(attempts.some((item) => item.nodeId === id), `${id} did not run`);
  }
  assert.equal(store.getRun("run-nmr-unconfigured")?.status, "completed");
});

// --- Operator-disabled nodes: the per-run auto-pass toggle ---

/** Two reviewers where the second is authored to FAIL: if a disable does not hold, the
 *  round returns to Session instead of completing, so these tests cannot pass by accident. */
function disableGraph(): PublishedWorkflowGraph {
  return {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "p1", kind: "persona", persona: persona("p1", "Honest reviewer", "claude", "PASS_PERSONA"), position: { x: 100, y: 0 } },
      { id: "p2", kind: "persona", persona: persona("p2", "Blocking reviewer", "codex", "FAIL_PERSONA"), position: { x: 100, y: 170 } },
      { id: "join", kind: "all_pass", position: { x: 200, y: 85 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 85 } },
    ],
    edges: [
      { id: "s-p1", source: "session", sourcePort: "submitted", target: "p1", targetPort: "activate" },
      { id: "s-p2", source: "session", sourcePort: "submitted", target: "p2", targetPort: "activate" },
      { id: "p1-pass", source: "p1", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p1-fail", source: "p1", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "p2-pass", source: "p2", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "p2-fail", source: "p2", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
}

/** A runner that records who was asked and fails any Persona whose guidance says so. */
function verdictRunner(reviewed: string[]) {
  return (id: LlmRunnerId): LlmRunner => ({
    ...passingRunner(id),
    async run(prompt: string) {
      reviewed.push(prompt.includes("FAIL_PERSONA") ? "blocking" : "honest");
      return prompt.includes("FAIL_PERSONA")
        ? JSON.stringify({
            verdict: "fail",
            summary: "Needs repair",
            requestedChanges: [{ basis: "substantive",
              title: "Fix it",
              rationale: "Intent is not met",
              evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }],
            }],
            confidence: 0.8,
          })
        : JSON.stringify({
            verdict: "pass",
            summary: "Approved",
            approvalDetails: { reason: "Intent is met", evidence: [] },
            confidence: 0.9,
          });
    },
  });
}

test("a disabled reviewer auto-passes at claim time without a provider call", async () => {
  const store = seedSubmission("disable-claim", disableGraph());
  store.setRunDisabledNodes("run-disable-claim", ["p2"], [], 4);
  const reviewed: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: verdictRunner(reviewed),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-disable-claim");
  await waitFor(() => store.getRun("run-disable-claim")?.status === "completed");
  await engine.stop();

  // The failing reviewer was never asked; the honest one still ran.
  assert.deepEqual(reviewed, ["honest"]);
  const attempts = store.listAttempts("submission-disable-claim");
  const skipped = attempts.find((attempt) => attempt.nodeId === "p2")!;
  assert.equal(skipped.state, "completed");
  // No provider is stamped onto a call that never happened.
  assert.equal(skipped.runner, null);
  assert.equal(skipped.model, null);
  assert.equal((skipped.verdict as { verdict: string }).verdict, "pass");
  // The verdict says plainly that nothing ran, and output carries the machine-readable flag.
  assert.match(JSON.stringify(skipped.verdict), /disabled/i);
  assert.deepEqual(skipped.output, { outcome: "pass", disabled: true });
  assert.ok(store.listEvents("run-disable-claim").some((event) =>
    event.kind === "disabled_node_auto_passed"
    && !Array.isArray(event.payload)
    && typeof event.payload === "object"
    && event.payload?.nodeId === "p2"));
});

test("disabling a reviewer after a failed round makes the repair round auto-pass it", async () => {
  const store = seedSubmission("disable-rerun", disableGraph());
  const reviewed: string[] = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: verdictRunner(reviewed),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-disable-rerun");
  await waitFor(() => store.getRun("run-disable-rerun")?.status === "waiting_for_session");

  // Round 1 genuinely failed on the blocking reviewer. The operator disables it and
  // resubmits; round 2 must complete without asking that reviewer again.
  assert.deepEqual([...reviewed].sort(), ["blocking", "honest"]);
  store.setRunDisabledNodes("run-disable-rerun", ["p2"], [], 20);
  const repair = store.createRepairSubmission({
    id: "submission-disable-rerun-2",
    runId: "run-disable-rerun",
    round: 2,
    triggerSource: "manual",
    triggerKey: "manual:disable-rerun:round-2",
    context: {},
    evidence: {},
    now: 21,
  });
  store.updateSubmissionCapture(repair.submission.id, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: "fingerprint-disable-rerun-2",
    status: "running",
  }, 22);
  engine.activateSubmission("submission-disable-rerun-2");
  await waitFor(() => store.getRun("run-disable-rerun")?.status === "completed");
  await engine.stop();

  assert.deepEqual([...reviewed].sort(), ["blocking", "honest"]);
  const skipped = store.listAttempts("submission-disable-rerun-2")
    .find((attempt) => attempt.nodeId === "p2")!;
  assert.equal(skipped.state, "completed");
  assert.equal((skipped.verdict as { verdict: string }).verdict, "pass");
  assert.deepEqual(skipped.output, { outcome: "pass", disabled: true });
  // Round 1's honest fail is history and stays exactly as it ran.
  const original = store.listAttempts("submission-disable-rerun")
    .find((attempt) => attempt.nodeId === "p2")!;
  assert.equal((original.verdict as { verdict: string }).verdict, "fail");
});

test("Persona feedback stays scoped to one reviewer and persists into repair rounds", async () => {
  const store = seedSubmission("directive-rerun", disableGraph());
  store.setRunPersonaDirective(
    "run-directive-rerun",
    "p1",
    "CRITICAL_OPERATOR_EXCEPTION",
    { kind: "persona_directive_set", payload: { nodeId: "p1", requestId: "set-1" } },
    4,
  );
  const prompts: Array<{ persona: "honest" | "blocking"; prompt: string }> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    workflowPolicy: () => checkPolicy({ skipPassedJudges: false }),
    runnerFor: (id) => ({
      ...passingRunner(id),
      async run(prompt: string) {
        const blocking = prompt.includes("FAIL_PERSONA");
        prompts.push({ persona: blocking ? "blocking" : "honest", prompt });
        return blocking
          ? JSON.stringify({
              verdict: "fail",
              summary: "Needs repair",
              requestedChanges: [{ basis: "substantive",
                title: "Fix it",
                rationale: "Intent is not met",
                evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }],
              }],
              confidence: 0.8,
            })
          : JSON.stringify({
              verdict: "pass",
              summary: "Approved",
              approvalDetails: { reason: "Intent is met", evidence: [] },
              confidence: 0.9,
            });
      },
    }),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-directive-rerun");
  await waitFor(() => store.getRun("run-directive-rerun")?.status === "waiting_for_session");

  const roundOneHonest = prompts.find((item) => item.persona === "honest")!;
  const roundOneBlocking = prompts.find((item) => item.persona === "blocking")!;
  assert.match(roundOneHonest.prompt, /^# EXTREMELY CRITICAL OPERATOR DIRECTIVE/);
  assert.match(roundOneHonest.prompt, /CRITICAL_OPERATOR_EXCEPTION/);
  assert.doesNotMatch(roundOneBlocking.prompt, /CRITICAL_OPERATOR_EXCEPTION/);

  const repair = store.createRepairSubmission({
    id: "submission-directive-rerun-2",
    runId: "run-directive-rerun",
    round: 2,
    triggerSource: "manual",
    triggerKey: "manual:directive-rerun:round-2",
    context: {},
    evidence: {},
    now: 20,
  });
  store.updateSubmissionCapture(repair.submission.id, {
    context: workflowJson(context),
    evidence: workflowJson(context.evidence),
    fingerprint: "fingerprint-directive-rerun-2",
    status: "running",
  }, 21);
  engine.activateSubmission(repair.submission.id);
  await waitFor(() => prompts.filter((item) => item.persona === "honest").length === 2);
  await engine.stop();

  const roundTwoHonest = prompts.filter((item) => item.persona === "honest")[1]!;
  assert.match(roundTwoHonest.prompt, /^# EXTREMELY CRITICAL OPERATOR DIRECTIVE/);
  assert.match(roundTwoHonest.prompt, /CRITICAL_OPERATOR_EXCEPTION/);
  const attempt = store.listAttempts(repair.submission.id).find((item) => item.nodeId === "p1")!;
  assert.equal(attempt.operatorDirective?.feedback, "CRITICAL_OPERATOR_EXCEPTION");
});

test("a disabled check auto-passes without reaching the execution runtime", async () => {
  const disabledCheckGraph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "gate", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 0 } },
    ],
    edges: [
      { id: "s-gate", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
      { id: "gate-pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "gate-fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const store = seedSubmission("disable-check", disabledCheckGraph);
  store.setRunDisabledNodes("run-disable-check", ["gate"], [], 4);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    checkDeps: () => ({
      execute: async () => {
        throw new Error("a disabled check must never reach the execution runtime");
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-disable-check");
  await waitFor(() => store.getRun("run-disable-check")?.status === "completed");
  await engine.stop();

  const gate = store.listAttempts("submission-disable-check")
    .find((attempt) => attempt.nodeId === "gate")!;
  assert.equal(gate.state, "completed");
  assert.deepEqual(gate.output, { outcome: "pass", disabled: true });
});

/**
 * A daemon restart must not wait out somebody's test suite.
 *
 * Before this, `stop()` set a flag and awaited every in-flight attempt - and a check attempt
 * is a build with up to its whole timeout left to run. The command below would have held
 * shutdown for a minute; a real `npm test` would hold it for the ten-minute default. Nothing
 * about that is visible from the outside: the daemon simply appears to hang on exit.
 *
 * The assertion is the WALL CLOCK, deliberately, because that is the defect. A test that only
 * checked "the group is gone afterwards" would pass against the unfixed code too - it would
 * just take a minute to say so.
 */
test("stop() cancels a live check group instead of waiting out its command", {
  skip: !checkRuntimeSupport().supported,
}, async () => {
  const store = seedSubmission("check-stop", checkGraph);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: passingRunner,
    resolveExecution: passingExecution,
    retryBaseMs: 1,
    workflowPolicy: () => checkPolicy(),
    workflowCommand: checkCatalog(),
    // The REAL supervisor, because the thing under test is whether `stop()` reaches the
    // process group it registered. A stubbed executor would register nothing and the test
    // would prove that stopping an engine with no check running is fast.
    checkDeps: (attempt) => ({
      execute: async () => {
        const outcome = await runSupervisedCheck({
          attemptId: attempt.attemptId,
          command: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
          leasePath: checkTree,
          workingSubpath: "",
          timeoutMs: 60_000,
        }, {
          // No lease in this test: the question is the process group, and Contract P's
          // implementation is exercised where the lease is.
          registry: { record: () => {}, clear: () => {} },
          teardown: { graceMs: 300, confirmMs: 3_000, pollMs: 20 },
        });
        return outcome.result;
      },
    }),
  });
  engine.start();
  engine.activateSubmission("submission-check-stop");
  await waitFor(() => liveCheckGroupCount() > 0, 15_000);

  const started = Date.now();
  await engine.stop();
  const elapsed = Date.now() - started;

  // Generous, because what it has to exclude is a 60-second wait rather than a slow machine:
  // measured at 15-70ms, and 15 seconds still fails loudly against a stop() that awaits the
  // command. The bound is the defect, not the performance.
  assert.ok(elapsed < 15_000, `stop() waited ${elapsed}ms for a 60s command`);
  assert.equal(liveCheckGroupCount(), 0, "a check group survived the stop that cancelled it");
  // And the cancellation is infrastructure, never a fail verdict about the submission.
  const attempt = store.listAttempts("submission-check-stop").find((item) => item.nodeId === "gate")!;
  assert.equal(attempt.state, "error");
  assert.equal(attempt.verdict, null);
});

// A pass is earned per node and run, and survives later evidence and daemon instances.
for (const [skipPassedJudges, recheckAfterRepair] of [[true, false], [false, false], [true, true]] as const) {
  const reuse = skipPassedJudges && !recheckAfterRepair;
  test(`repair rounds ${reuse ? "reuse" : "repeat"} judges with machine reuse=${skipPassedJudges}, node recheck=${recheckAfterRepair}`, async () => {
    const id = `judge-passes-${skipPassedJudges}-${recheckAfterRepair}`;
    const graph = disableGraph();
    if (recheckAfterRepair) {
      graph.nodes = graph.nodes.map(node => node.kind === "persona" ? { ...node, recheckAfterRepair: true } : node);
    }
    const store = seedSubmission(id, graph);
    const calls = { claude: 0, codex: 0 };
    const options = {
      concurrency: 3,
      workflowPolicy: () => ({ ...checkPolicy(), skipPassedJudges }),
      resolveExecution: passingExecution,
      runnerFor: (runner: LlmRunnerId): LlmRunner => ({
        ...passingRunner(runner),
        async run() {
          const count = ++calls[runner as keyof typeof calls];
          const pass = runner === "claude" ? count === 1 : count >= 3;
          return JSON.stringify(pass
            ? { verdict: "pass", summary: "Approved", approvalDetails: { reason: "Met", evidence: [] }, confidence: 1 }
            : { verdict: "fail", summary: "Repair", requestedChanges: [{ basis: "substantive", title: "Fix", rationale: "Not met", evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }] }], confidence: 1 });
        },
      }),
    };
    let engine = new WorkflowEngine(store, () => {}, options);
    try {
      engine.start();
      engine.activateSubmission(`submission-${id}`);
      await waitFor(() => store.getRun(`run-${id}`)?.status === "waiting_for_session");
      const earned = store.latestAttemptForNode(`submission-${id}`, "p1")!;
      assert.equal(earned.state, "completed");
      for (const round of [2, 3]) {
        // Recovery starts with a fresh engine and uses only durable attempts.
        await engine.stop();
        engine = new WorkflowEngine(store, () => {}, options);
        const repair = store.createRepairSubmission({
          id: `submission-${id}-${round}`, runId: `run-${id}`, round,
          triggerSource: "manual", triggerKey: `manual:${id}:${round}`,
          context: {}, evidence: {}, now: 20 + round,
        });
        store.updateSubmissionCapture(repair.submission.id, {
          context: workflowJson(context), evidence: workflowJson(context.evidence),
          fingerprint: `changed-evidence-${round}`, status: "running",
        }, 30 + round);
        engine.start();
        engine.activateSubmission(repair.submission.id);
        await waitFor(() => store.getRun(`run-${id}`)?.status ===
          (reuse && round === 3 ? "completed" : "waiting_for_session"));
        const attempt = store.latestAttemptForNode(repair.submission.id, "p1")!;
        assert.equal(attempt.runner, reuse ? null : "claude");
        if (reuse) {
          assert.deepEqual(attempt.output, { outcome: "pass", reusedPassAttemptId: earned.id });
          assert.ok(store.listReceipts(repair.submission.id).some((receipt) =>
            receipt.edgeId === "p1-pass" && receipt.sourceAttemptId === attempt.id));
        }
      }
      assert.deepEqual(calls, { claude: reuse ? 1 : 3, codex: 3 });
      assert.deepEqual(store.getAttempt(earned.id)?.verdict, earned.verdict);
      assert.equal(store.priorPassedJudge(`run-${id}`, "p1", 1), null, "not within the same round");
      assert.equal(store.priorPassedJudge("another-run", "p1", 4), null, "not across runs");
      assert.equal(store.priorPassedJudge(`run-${id}`, "another-node", 4), null, "not across nodes");
    } finally {
      await engine.stop();
    }
  });
}

test("explicit rechecks supersede older passes when judge reuse is reenabled", async () => {
  const id = "judge-pass-recheck";
  const store = seedSubmission(id, disableGraph());
  const calls = { claude: 0, codex: 0 };
  let skipPassedJudges = true;
  const options = {
    concurrency: 3,
    workflowPolicy: () => checkPolicy({ skipPassedJudges }),
    resolveExecution: passingExecution,
    runnerFor: (runner: LlmRunnerId): LlmRunner => ({
      ...passingRunner(runner),
      async run() {
        const count = ++calls[runner as keyof typeof calls];
        const pass = runner === "claude" ? count !== 2 : count === 4;
        return JSON.stringify(pass
          ? { verdict: "pass", summary: "Approved", approvalDetails: { reason: "Met", evidence: [] }, confidence: 1 }
          : { verdict: "fail", summary: "Regression", requestedChanges: [{ basis: "substantive", title: "Fix", rationale: "Not met", evidence: [{ kind: "goal", quote: "ONE IMMUTABLE SNAPSHOT" }] }], confidence: 1 });
      },
    }),
  };
  let latestPassId = "";
  for (const round of [1, 2, 3, 4]) {
    skipPassedJudges = round !== 2;
    const submissionId = round === 1 ? `submission-${id}` : `submission-${id}-${round}`;
    if (round > 1) {
      store.createRepairSubmission({
        id: submissionId, runId: `run-${id}`, round,
        triggerSource: "manual", triggerKey: `manual:${id}:${round}`,
        context: {}, evidence: {}, now: 20 + round,
      });
      store.updateSubmissionCapture(submissionId, {
        context: workflowJson(context), evidence: workflowJson(context.evidence),
        fingerprint: `changed-evidence-${round}`, status: "running",
      }, 30 + round);
    }
    // Reopening the engine must retain the superseding verdict as well as earned passes.
    const engine = new WorkflowEngine(store, () => {}, options);
    try {
      engine.start();
      engine.activateSubmission(submissionId);
      await waitFor(() => store.getRun(`run-${id}`)?.status ===
        (round === 4 ? "completed" : "waiting_for_session"));
      const attempt = store.latestAttemptForNode(submissionId, "p1")!;
      assert.equal(attempt.runner, round === 4 ? null : "claude", `round ${round}`);
      if (round === 2) assert.equal(store.priorPassedJudge(`run-${id}`, "p1", 3), null);
      if (round === 3) latestPassId = attempt.id;
      if (round === 4) {
        assert.deepEqual(attempt.output, { outcome: "pass", reusedPassAttemptId: latestPassId });
      }
    } finally {
      await engine.stop();
    }
  }
  assert.deepEqual(calls, { claude: 3, codex: 4 });
});

for (const change of ["added", "edited", "removed", "recreated"] as const) {
  test(`directive changes invalidate a prior judge pass: ${change}`, async () => {
    const id = `judge-pass-directive-${change}`;
    const store = seedSubmission(id, disableGraph());
    const reviewed: string[] = [];
    const prompts: string[] = [];
    const setDirective = (feedback: string, now: number) => store.setRunPersonaDirective(
      `run-${id}`, "p1", feedback,
      { kind: "persona_directive_set", payload: { nodeId: "p1" } }, now,
    );
    const removeDirective = () => store.removeRunPersonaDirective(
      `run-${id}`, "p1",
      { kind: "persona_directive_removed", payload: { nodeId: "p1" } }, 10,
    );
    if (change !== "added") setDirective("FIRST_OPERATOR_DIRECTIVE", 4);
    let earnedPassId = "";
    for (const round of [1, 2, 3]) {
      if (round === 2) {
        if (change === "removed" || change === "recreated") removeDirective();
        if (change !== "removed") {
          // Recreating identical text resets revision to 1, but is still a new instruction.
          setDirective(change === "recreated" ? "FIRST_OPERATOR_DIRECTIVE" : "NEW_OPERATOR_DIRECTIVE", 11);
        }
      }
      const submissionId = round === 1 ? `submission-${id}` : `submission-${id}-${round}`;
      if (round > 1) {
        store.createRepairSubmission({
          id: submissionId, runId: `run-${id}`, round,
          triggerSource: "manual", triggerKey: `manual:${id}:${round}`,
          context: {}, evidence: {}, now: 20 + round,
        });
        store.updateSubmissionCapture(submissionId, {
          context: workflowJson(context), evidence: workflowJson(context.evidence),
          fingerprint: `changed-evidence-${round}`, status: "running",
        }, 30 + round);
      }
      const engine = new WorkflowEngine(store, () => {}, {
        concurrency: 3,
        workflowPolicy: () => checkPolicy(),
        resolveExecution: passingExecution,
        runnerFor: (runner) => {
          const delegate = verdictRunner(reviewed)(runner);
          return { ...delegate, async run(prompt, ...args) {
            if (runner === "claude") prompts.push(prompt);
            return delegate.run(prompt, ...args);
          } };
        },
      });
      try {
        engine.start();
        engine.activateSubmission(submissionId);
        await waitFor(() => store.getRun(`run-${id}`)?.status === "waiting_for_session");
        const attempt = store.latestAttemptForNode(submissionId, "p1")!;
        assert.equal(attempt.runner, round === 3 ? null : "claude", `round ${round}`);
        if (round === 2) {
          earnedPassId = attempt.id;
          if (change === "removed") assert.doesNotMatch(prompts[1]!, /OPERATOR_DIRECTIVE/);
          else assert.match(prompts[1]!, change === "recreated" ? /FIRST_OPERATOR_DIRECTIVE/ : /NEW_OPERATOR_DIRECTIVE/);
        }
        if (round === 3) assert.deepEqual(attempt.output, { outcome: "pass", reusedPassAttemptId: earnedPassId });
      } finally {
        await engine.stop();
      }
    }
    assert.equal(prompts.length, 2, "unchanged feedback can reuse the newly earned pass");
    assert.equal(reviewed.filter((item) => item === "blocking").length, 3);
  });
}

test("cancelled, failed, disabled and unexecuted judges do not earn a reusable pass", () => {
  const store = seedSubmission("judge-pass-exclusions", disableGraph());
  for (const [index, state] of ["cancelled", "error", "completed", "completed"].entries()) {
    const attempt = store.insertAttempt({
      id: `excluded-pass-${index}`, submissionId: "submission-judge-pass-exclusions",
      nodeId: "p1", attempt: index + 1, state: "queued", persona: persona("p1", "Judge", "claude", "review"),
      inputFingerprint: `exclusion-${index}`, now: 50 + index,
    });
    store.claimAttempt(attempt.id, index < 3 ? "claude" : null, null, 60 + index);
    store.finishAttempt(attempt.id, {
      state: state as "cancelled" | "error" | "completed",
      verdict: { verdict: index === 2 ? "fail" : "pass" },
      output: index === 3 ? { outcome: "pass", disabled: true } : null,
    }, 70 + index);
    assert.equal(store.priorPassedJudge("run-judge-pass-exclusions", "p1", 2), null);
  }
});

test("rejected Persona responses retain a UTF-8 byte bound without splitting characters", () => {
  const store = seedSubmission("rejection-byte-bound", disableGraph());
  const attempt = store.insertAttempt({ id: "unicode-rejection", submissionId: "submission-rejection-byte-bound",
    nodeId: "p1", attempt: 1, state: "running", persona: persona("p1", "Judge", "claude", "review"),
    inputFingerprint: "unicode-rejection", now: 5 });
  for (const [index, raw] of ["a" + "界".repeat(64_000), "a" + "😀".repeat(64_000)].entries()) {
    store.retainRejectedPersonaVerdict(attempt.id, index + 1, "parse", raw);
    const retained = store.getAttempt(attempt.id)!.reviewRejections!.find((item) => item.execution === index + 1)!.raw;
    assert.ok(Buffer.byteLength(retained, "utf8") <= 64_000);
    assert.ok(Buffer.byteLength(retained, "utf8") >= 63_997);
    assert.ok(raw.startsWith(retained));
    assert.equal(Buffer.from(retained, "utf8").toString("utf8"), retained);
  }
  assert.equal(store.getAttempt(attempt.id)!.reviewRejections!.length, 2);
});

for (const priorBasis of [null, "coverage_registration", "evidence_access", "parse"])
for (const priorCalls of [1, 2]) test(`restart retains Persona input and ${priorBasis ?? "transport"} correction with ${priorCalls} prior executions`, async () => {
  const id = `contract-restart-${priorCalls}-${priorBasis ?? "transport"}`;
  const reviewer = persona("p", "Contract reviewer", "claude", "Review");
  const executionGraph: PublishedWorkflowGraph = {
    nodes: [{ id: "session", kind: "session", position: { x: 0, y: 0 } }, { id: "p", kind: "persona", persona: reviewer, position: { x: 100, y: 0 } }, { id: "end", kind: "end", outcome: "Done", position: { x: 200, y: 0 } }],
    edges: [{ id: "start", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" }, { id: "pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" }, { id: "fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" }],
  };
  const store = seedSubmission(id, executionGraph);
  const { personaReviewInput, personaReviewInputDigest } = await import("../src/server/workflows/persona-contract.ts");
  const input = personaReviewInput(store.getSubmission(`submission-${id}`)!, store.getWorkflowVersionById(`version-${id}`)!);
  const fingerprint = personaReviewInputDigest(input);
  store.insertAttempt({ id: `attempt-${id}`, submissionId: `submission-${id}`, nodeId: "p", attempt: 1, state: "running", persona: reviewer, reviewInput: input, inputFingerprint: fingerprint, now: 4 });
  if (priorBasis) store.retainRejectedPersonaVerdict(`attempt-${id}`, 1, priorBasis, "rejected review");
  for (let i = 1; i <= priorCalls; i++) store.insertLlmCall({ id: `call-${id}-${i}`, runId: `run-${id}`, submissionId: `submission-${id}`, nodeAttemptId: `attempt-${id}`, purpose: "persona_review", runner: "claude", model: "fake", attempt: i, state: "running", startedAt: 5, finishedAt: null, durationMs: null, inputBytes: 100, outputBytes: 0, costUsd: null, errorCode: null });
  store.setRunState(`run-${id}`, "running", "persona_review", null, 6);
  store.updateSubmissionCapture(`submission-${id}`, { context: workflowJson(context), evidence: workflowJson(context.evidence), readiness: { evaluatorVersion: "criterion_mapped_v1", status: "unavailable", criteria: [], gapCodes: [], warningCodes: [], unavailableReason: "Changed after attempt creation" } }, 6);
  let calls = 0;
  const fake: LlmRunner = { id: "claude", label: "fake", runInThread: null, structuredOutput: null, sandbox: null, price: () => null, litter: null, killLiveRuns() {}, async run(prompt) {
    calls++; assert.match(prompt, /"status":"unknown"/); assert.doesNotMatch(prompt, /Changed after attempt creation/);
    assert.ok(prompt.includes(`Correction required: ${priorBasis && priorBasis !== "parse" ? priorBasis : "the prior reply could not be executed or parsed"}.`));
    return JSON.stringify({ verdict: "pass", summary: "Pass", approvalDetails: { reason: "Proven", evidence: [] }, confidence: 1 });
  } };
  const engine = new WorkflowEngine(store, () => {}, { runnerFor: () => fake, resolveExecution: () => ({ runner: { id: "claude", source: "config", unknown: null }, model: { id: "fake", source: "config" } }), retryBaseMs: 1 });
  engine.start();
  try { await waitFor(() => ["completed", "blocked"].includes(store.getRun(`run-${id}`)?.status ?? "")); }
  finally { await engine.stop(); }
  assert.equal(calls, 2 - priorCalls);
  assert.equal(store.getRun(`run-${id}`)?.status, priorCalls === 1 ? "completed" : "blocked");
  assert.equal(store.personaOperationCalls(input.operationId), 2);
  assert.deepEqual(store.getAttempt(`attempt-${id}`)?.reviewInput, input);
  for (const row of store.listAttempts(`submission-${id}`).filter((a) => a.persona)) {
    assert.deepEqual(row.reviewInput, input); assert.equal(row.inputFingerprint, fingerprint);
  }
  assert.equal(store.listReceipts(`submission-${id}`).some((receipt) => receipt.edgeId === "fail"), false);
});

// --- Per-node execution overrides: the workflow's own provider and model ---

/**
 * ONE Persona, used twice, where only the second node carries a workflow override.
 *
 * Both nodes name the same source Persona on purpose: an implementation that resolved routing
 * by Persona id rather than by node would give these two the same answer and still pass every
 * single-occurrence test.
 */
function overrideGraph(): PublishedWorkflowGraph {
  const shared = persona("shared", "Shared reviewer", "codex", "PASS_PERSONA");
  return {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "inherits", kind: "persona", persona: shared, position: { x: 100, y: 0 } },
      {
        id: "overrides",
        kind: "persona",
        persona: shared,
        position: { x: 100, y: 170 },
        executionOverride: { runner: "claude", model: "claude-opus-4-8" },
      },
      { id: "join", kind: "all_pass", position: { x: 200, y: 85 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 85 } },
    ],
    edges: [
      { id: "s-a", source: "session", sourcePort: "submitted", target: "inherits", targetPort: "activate" },
      { id: "s-b", source: "session", sourcePort: "submitted", target: "overrides", targetPort: "activate" },
      { id: "a-pass", source: "inherits", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "a-fail", source: "inherits", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "b-pass", source: "overrides", sourcePort: "pass", target: "join", targetPort: "result" },
      { id: "b-fail", source: "overrides", sourcePort: "fail", target: "join", targetPort: "result" },
      { id: "join-pass", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "join-fail", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
}

/** Every launch the engine actually made, as the provider it asked and the model it named. */
function capturingRunner(launches: Array<{ runner: LlmRunnerId; model: string | undefined }>) {
  return (id: LlmRunnerId): LlmRunner => ({
    ...passingRunner(id),
    async run(_prompt: string, options?: { model?: string }) {
      launches.push({ runner: id, model: options?.model });
      return JSON.stringify({
        verdict: "pass",
        summary: "Approved",
        approvalDetails: { reason: "Intent is met", evidence: [] },
        confidence: 0.9,
      });
    },
  });
}

test("an overridden node launches, records and bills its own provider and model", async () => {
  const store = seedSubmission("node-override", overrideGraph());
  const launches: Array<{ runner: LlmRunnerId; model: string | undefined }> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: capturingRunner(launches),
    // The Persona resolver the node WITHOUT an override inherits. It deliberately answers a
    // different provider and model, so a node that ignored its own pair would be visible.
    resolveExecution: () => ({
      runner: { id: "codex", source: "config", unknown: null },
      model: { id: "gpt-5.6-terra", source: "config" },
    }),
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-node-override");
  await waitFor(() => store.getRun("run-node-override")?.status === "completed");
  await engine.stop();

  assert.deepEqual(launches.slice().sort((a, b) => a.runner.localeCompare(b.runner)), [
    { runner: "claude", model: "claude-opus-4-8" },
    { runner: "codex", model: "gpt-5.6-terra" },
  ]);

  const attempts = store.listAttempts("submission-node-override");
  const inherited = attempts.find((attempt) => attempt.nodeId === "inherits")!;
  const overridden = attempts.find((attempt) => attempt.nodeId === "overrides")!;
  assert.deepEqual([inherited.runner, inherited.model], ["codex", "gpt-5.6-terra"]);
  assert.deepEqual([overridden.runner, overridden.model], ["claude", "claude-opus-4-8"]);

  // Accounting reads the same resolution the launch did: a call billed against a provider the
  // attempt never used would make every per-provider cost report wrong by exactly one review.
  const calls = store.runExportDetail("run-node-override")!.llmCalls!;
  const billed = new Map(calls.map((call) => [call.nodeAttemptId, `${call.runner} · ${call.model}`]));
  assert.equal(billed.get(inherited.id), "codex · gpt-5.6-terra");
  assert.equal(billed.get(overridden.id), "claude · claude-opus-4-8");
});

test("a retry re-resolves to the same explicit pair rather than to the live default", async () => {
  const store = seedSubmission("node-override-retry", overrideGraph());
  const launches: Array<{ runner: LlmRunnerId; model: string | undefined }> = [];
  let overriddenAttempts = 0;
  // The inheriting node's resolver CHANGES between attempts, standing in for an operator
  // repointing the app default mid-run. The overridden node must not move with it.
  let inheritedModel = "gpt-5.6-terra";
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: (id: LlmRunnerId): LlmRunner => ({
      ...passingRunner(id),
      async run(_prompt: string, options?: { model?: string }) {
        launches.push({ runner: id, model: options?.model });
        if (options?.model === "claude-opus-4-8") {
          overriddenAttempts += 1;
          inheritedModel = "gpt-5.6-luna";
          // One structured failure, then a pass. `runStructured` retries in place.
          if (overriddenAttempts === 1) return "not json at all";
        }
        return JSON.stringify({
          verdict: "pass",
          summary: "Approved",
          approvalDetails: { reason: "Intent is met", evidence: [] },
          confidence: 0.9,
        });
      },
    }),
    resolveExecution: () => ({
      runner: { id: "codex", source: "config", unknown: null },
      model: { id: inheritedModel, source: "config" },
    }),
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-node-override-retry");
  await waitFor(() => store.getRun("run-node-override-retry")?.status === "completed");
  await engine.stop();

  assert.ok(overriddenAttempts >= 2, "the overridden node should have been retried");
  for (const launch of launches.filter((entry) => entry.runner === "claude")) {
    assert.deepEqual(launch, { runner: "claude", model: "claude-opus-4-8" });
  }
  const overridden = store.listAttempts("submission-node-override-retry")
    .find((attempt) => attempt.nodeId === "overrides")!;
  assert.deepEqual([overridden.runner, overridden.model], ["claude", "claude-opus-4-8"]);
});

test("a disabled node with an override still launches nothing and stamps no provider", async () => {
  const store = seedSubmission("node-override-disabled", overrideGraph());
  store.setRunDisabledNodes("run-node-override-disabled", ["overrides"], [], 4);
  const launches: Array<{ runner: LlmRunnerId; model: string | undefined }> = [];
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 3,
    runnerFor: capturingRunner(launches),
    resolveExecution: passingExecution,
    retryBaseMs: 1,
  });
  engine.start();
  engine.activateSubmission("submission-node-override-disabled");
  await waitFor(() => store.getRun("run-node-override-disabled")?.status === "completed");
  await engine.stop();

  assert.equal(launches.some((launch) => launch.model === "claude-opus-4-8"), false);
  const skipped = store.listAttempts("submission-node-override-disabled")
    .find((attempt) => attempt.nodeId === "overrides")!;
  // A stamped provider here would claim an expensive model ran when nothing did.
  assert.equal(skipped.runner, null);
  assert.equal(skipped.model, null);
});

for (const [label, firstReply, expected] of [
  ["a schema miss", JSON.stringify({ verdict: "pass", summary: "LEAK-ME", approvalDetails: { reason: "Proven", evidence: [] }, confidence: "high" }),
    "Correction required: the prior reply was valid JSON but did not match the required shape (confidence: Expected number, received string)."],
  ["unparseable prose", "I approve this change.", "Correction required: the prior reply was not valid JSON."],
] as const) test(`the Persona correction names ${label} rather than a generic parse failure`, async () => {
  const id = `correction-${label.replaceAll(" ", "-")}`;
  const reviewer = persona("p", "Contract reviewer", "claude", "Review");
  const executionGraph: PublishedWorkflowGraph = {
    nodes: [{ id: "session", kind: "session", position: { x: 0, y: 0 } }, { id: "p", kind: "persona", persona: reviewer, position: { x: 100, y: 0 } }, { id: "end", kind: "end", outcome: "Done", position: { x: 200, y: 0 } }],
    edges: [{ id: "start", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" }, { id: "pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" }, { id: "fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" }],
  };
  const store = seedSubmission(id, executionGraph);
  const { personaReviewInput, personaReviewInputDigest } = await import("../src/server/workflows/persona-contract.ts");
  const input = personaReviewInput(store.getSubmission(`submission-${id}`)!, store.getWorkflowVersionById(`version-${id}`)!);
  store.insertAttempt({ id: `attempt-${id}`, submissionId: `submission-${id}`, nodeId: "p", attempt: 1, state: "running", persona: reviewer, reviewInput: input, inputFingerprint: personaReviewInputDigest(input), now: 4 });
  store.setRunState(`run-${id}`, "running", "persona_review", null, 6);
  const prompts: string[] = [];
  const fake: LlmRunner = { id: "claude", label: "fake", runInThread: null, structuredOutput: null, sandbox: null, price: () => null, litter: null, killLiveRuns() {}, async run(prompt) {
    prompts.push(prompt);
    return prompts.length === 1
      ? firstReply
      : JSON.stringify({ verdict: "pass", summary: "Pass", approvalDetails: { reason: "Proven", evidence: [{ kind: "decision", quote: "Chosen", path: null }] }, confidence: 1 });
  } };
  const engine = new WorkflowEngine(store, () => {}, { runnerFor: () => fake, resolveExecution: () => ({ runner: { id: "claude", source: "config", unknown: null }, model: { id: "fake", source: "config" } }), retryBaseMs: 1 });
  engine.start();
  try { await waitFor(() => ["completed", "blocked"].includes(store.getRun(`run-${id}`)?.status ?? "")); }
  finally { await engine.stop(); }
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes(expected), prompts[1]!.slice(-600));
  assert.doesNotMatch(prompts[1]!, /could not be executed or parsed|LEAK-ME/);
  assert.equal(store.getRun(`run-${id}`)?.status, "completed");
});

// A disconnect must retain the review gate across retries and restart.
for (const scenario of ["recover", "limit", "resubmit", "cancel", "vendor-wait", "extended-vendor-wait", "long-vendor-wait"] as const) test(`CodeRabbit connection recovery: ${scenario}`, async (t) => {
  const timerLimit = 2_147_483_647;
  const vendorWaitMs = scenario === "long-vendor-wait" ? timerLimit + 120_000 : 120_000;
  const id = `cr-connection-${scenario}`;
  const crGraph: PublishedWorkflowGraph = { ...checkGraph, nodes: checkGraph.nodes.map(node => node.kind === "check" ? { ...node, slot: "coderabbit" } : node) };
  const yaml = { source: ".coderabbit.yaml" as const, digest: "a".repeat(64), enabled: true, state: "enabled" as const, diagnostic: "enabled" };
  const store = seedSubmission(id, crGraph, { ...context, evidence: { ...context.evidence, coderabbit: yaml } });
  const comparison = store.freezeCodeRabbitComparison(`submission-${id}`, {
    interpreterVersion: 1, yaml, head: "a".repeat(40), baseTip: "b".repeat(40), mergeBase: "c".repeat(40),
    baseRef: "main", severity: "major", maxRuns: ["recover", "limit", "resubmit"].includes(scenario) ? 1 : 10,
    timeoutMs: 2700000, ruleRevision: 1, empty: false, error: null,
  });
  let clock = Date.now();
  let calls = 0;
  const makeEngine = () => new WorkflowEngine(store, () => {}, {
    now: () => clock, runnerFor: passingRunner, resolveExecution: passingExecution, workflowPolicy: () => checkPolicy(),
    workflowCommand: () => ({ ...emptyWorkflowCommandView("coderabbit"), maxRuns: comparison.maxRuns }),
    checkDeps: () => ({
      codeRabbitProbe: async () => ({ command: "/fake/coderabbit", env: {}, error: null }),
      execute: async request => {
        calls++;
        assert.equal(request.headSha, comparison.head);
        assert.deepEqual(request.coderabbit, comparison);
        assert.ok(!request.command.includes("--use-credits"));
        const recovered = scenario === "recover" && calls === 2;
        return { kind: "exited", exitCode: recovered ? 0 : 1, output: "", truncatedBytes: 0,
          review: { comparison, status: recovered ? "complete" : "incomplete",
            counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 }, titles: [],
            diagnostic: recovered ? "Complete CodeRabbit review" : scenario === "resubmit" ? "Incomplete coverage" : "CodeRabbit connection failed: WebSocket closed (provider marked recoverable)",
            ...(!recovered && scenario !== "resubmit" ? { retryableConnection: true as const } : {}),
            ...(["vendor-wait", "long-vendor-wait"].includes(scenario) ? { retryAt: clock + vendorWaitMs } : {}),
          } };
      },
    }),
  });
  let engine = makeEngine();
  engine.start(); engine.activateSubmission(`submission-${id}`);
  try {
    if (scenario === "resubmit") {
      await waitFor(() => store.getRun(`run-${id}`)?.status === "blocked");
      assert.match(JSON.stringify(store.getRun(`run-${id}`)?.gateState), /Incomplete coverage/);
      assert.equal(calls, 1);
      const repair = store.createRepairSubmission({
        id: `submission-${id}-2`, runId: `run-${id}`, round: 2,
        triggerSource: "manual", triggerKey: `manual:${id}:round-2`, context: {}, evidence: {}, now: clock,
      });
      const captured = { ...context, evidence: { ...context.evidence, coderabbit: yaml } };
      store.updateSubmissionCapture(repair.submission.id, {
        context: workflowJson(captured), evidence: workflowJson(captured.evidence),
        fingerprint: `${id}-round-2`, status: "running",
      }, clock);
      engine.activateSubmission(repair.submission.id);
      await waitFor(() => ["blocked", "completed"].includes(store.getRun(`run-${id}`)!.status));
      assert.equal(store.getRun(`run-${id}`)!.status, "blocked", "a new submission must not skip an incomplete review");
      assert.match(JSON.stringify(store.getRun(`run-${id}`)?.gateState), /review remains incomplete.*allowance is exhausted/);
      assert.equal(store.listReceipts(repair.submission.id).filter(r => r.edgeId.startsWith("gate-")).length, 0);
      assert.equal(calls, 1, "resubmission cannot grant another execution");
    } else {
      await waitFor(() => store.latestAttemptForNode(`submission-${id}`, "gate")?.state === "retry_wait");
      const waiting = store.latestAttemptForNode(`submission-${id}`, "gate")!;
      assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 0);
      assert.ok(waiting.retryAt! >= clock + 30_000);
      assert.ok(waiting.retryAt! <= clock + (["vendor-wait", "long-vendor-wait"].includes(scenario) ? vendorWaitMs + 15_000 : 45_000));
      assert.equal(store.listReceipts(`submission-${id}`).filter(r => r.edgeId.startsWith("gate-")).length, 0);
      await engine.stop();
      if (scenario === "extended-vendor-wait") {
        // Another node records a longer vendor wait after this retry was scheduled.
        const extended = waiting.retryAt! + 120_000;
        store.insertAttempt({ id: `${id}-peer`, submissionId: waiting.submissionId,
          nodeId: "peer-coderabbit", attempt: 1, state: "running", persona: null,
          inputFingerprint: "peer", now: clock });
        const failed = store.listAttempts(waiting.submissionId).find(a => a.nodeId === "gate" && a.attempt === 1)!;
        const output = failed.output as { review: Record<string, unknown> };
        store.finishAttempt(`${id}-peer`, { state: "error",
          output: workflowJson({ review: { ...output.review, retryAt: extended } }) }, clock);
        t.mock.timers.enable({ apis: ["Date"], now: waiting.retryAt! });
        clock = waiting.retryAt!;
        engine = makeEngine(); engine.start();
        await waitFor(() => store.latestAttemptForNode(waiting.submissionId, "gate")!.retryAt === extended
          || store.getRun(`run-${id}`)!.status === "blocked");
        assert.equal(store.getRun(`run-${id}`)!.status, "running", "a later shared vendor wait must defer rather than block");
        const deferred = store.getAttempt(waiting.id)!;
        assert.equal(deferred.state, "retry_wait");
        assert.equal(deferred.retryAt, extended);
        assert.equal(deferred.startedAt, null);
        assert.equal(calls, 1);
        assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), 0);
        assert.equal(store.listReceipts(waiting.submissionId).filter(r => r.edgeId.startsWith("gate-")).length, 0);
        clock = extended;
        t.mock.timers.setTime(clock);
        engine.wake();
        await waitFor(() => calls === 2);
        return;
      }
      if (scenario === "long-vendor-wait") {
        // Mock time only after the first real attempt settles. Spy on the actual scheduler
        // boundary too: MockTimers does not emulate Node's overflow-to-1ms behavior.
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: clock });
        const timers = t.mock.method(globalThis, "setTimeout");
        const turn = () => new Promise<void>(resolve => setImmediate(resolve));
        const advance = async (ms: number) => {
          clock += ms;
          t.mock.timers.tick(ms);
          await turn();
        };
        engine = makeEngine(); engine.start();
        await turn();
        assert.ok(waiting.retryAt! > clock + timerLimit);
        assert.equal(timers.mock.calls.at(-1)!.arguments[1], timerLimit,
          "a wait beyond Node's timer limit must schedule a capped wake, not overflow to 1ms");
        const pending = () => {
          assert.equal(calls, 1, "the review must not execute before the vendor deadline");
          assert.equal(store.latestAttemptForNode(`submission-${id}`, "gate")!.state, "retry_wait");
          assert.equal(store.latestAttemptForNode(`submission-${id}`, "gate")!.retryAt, waiting.retryAt);
          assert.equal(store.listReceipts(`submission-${id}`).filter(r => r.edgeId.startsWith("gate-")).length, 0);
        };
        const scheduled = timers.mock.callCount();
        await advance(1);
        pending();
        assert.equal(timers.mock.callCount(), scheduled, "no immediate retry/wake loop");
        await advance(timerLimit - 1);
        pending();
        const remaining = waiting.retryAt! - clock;
        assert.ok(remaining >= 120_000 && remaining <= 135_000);
        assert.equal(timers.mock.callCount(), scheduled + 1, "the capped wake rearms the remaining wait");
        assert.equal(timers.mock.calls.at(-1)!.arguments[1], remaining);
        await advance(remaining - 1);
        pending();
        assert.equal(timers.mock.callCount(), scheduled + 1, "no extra wakes before the deadline");
        return;
      }
      engine = makeEngine(); engine.start();
      assert.equal(store.latestAttemptForNode(`submission-${id}`, "gate")!.retryAt, waiting.retryAt);
      assert.equal(calls, 1, "restart must not launch before the durable deadline");
      if (scenario === "cancel" || scenario === "vendor-wait") {
        if (scenario === "vendor-wait") assert.ok(waiting.retryAt! >= clock + 120_000);
        store.cancelRun(`run-${id}`, "test cancellation", clock);
        clock = waiting.retryAt!; engine.wake();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(calls, 1);
      } else {
        clock = waiting.retryAt!; engine.wake();
        if (scenario === "limit") {
          await waitFor(() => store.latestAttemptForNode(`submission-${id}`, "gate")?.attempt === 3);
          const last = store.latestAttemptForNode(`submission-${id}`, "gate")!;
          assert.equal(last.state, "retry_wait");
          assert.ok(last.retryAt! >= clock + 60_000 && last.retryAt! <= clock + 90_000);
          clock = last.retryAt!; engine.wake();
        }
        await waitFor(() => store.getRun(`run-${id}`)?.status === (scenario === "recover" ? "completed" : "blocked"));
        assert.equal(calls, scenario === "recover" ? 2 : 3);
        assert.equal(store.checkRunsSpent(`run-${id}`, "coderabbit", null), scenario === "recover" ? 1 : 0);
        if (scenario === "limit") {
          assert.match(JSON.stringify(store.getRun(`run-${id}`)?.gateState), /WebSocket closed.*retry limit reached/);
          assert.equal(store.listReceipts(`submission-${id}`).filter(r => r.edgeId.startsWith("gate-")).length, 0);
        }
      }
    }
  } finally { await engine.stop(); store.cancelRun(`run-${id}`, "test cleanup", clock); }
});

async function captureRepositoryFixture(t: TestContext, store: InstanceType<typeof WorkflowStore>, submissionId: string) {
  const { execFileSync } = await import("node:child_process");
  const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
  const directory = tempDir("mission-repository-review-supervision-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", directory]);
  writeFileSync(join(directory, "submitted.txt"), "submitted\n");
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const signal = new AbortController().signal;
  store.setSubmissionState(submissionId, "capturing");
  const snapshot = await service.promote(await service.prepare({ checkout: directory, sourceBase: null }, signal), submissionId);
  store.commitRepositoryCaptureActivation({ ...snapshot, capture: {
    context: workflowJson(context), evidence: workflowJson(context.evidence), readiness: null,
    fingerprint: "frozen", repositoryFingerprint: "repository",
  } });
  return service;
}

test("recovery capture replays the inherited parent digest before and after startup reconciliation", async (t) => {
  const { RepositoryOwnership } = await import("../src/server/workflows/repository-artifact/ownership.ts");
  const id = "inherited-checkout", parent = `submission-${id}`, runId = `run-${id}`;
  const store = seedSubmission(id, providerRetryGraph);
  const service = await captureRepositoryFixture(t, store, parent);
  const digest = service.activeSnapshot(parent)!.digest;
  const claim = (submissionId: string) => openDb().prepare(
    "SELECT digest,state,released_at FROM workflow_repository_snapshot_claims WHERE submission_id=?",
  ).get(submissionId);
  // Mapping recovery starts with the provisional claim held by the failed parent.
  store.setRunState(runId, "blocked", "evidence_reconciliation_error", { submissionId: parent, error: "Unavailable mapping" });
  store.setSubmissionState(parent, "failed");
  openDb().prepare("UPDATE workflow_repository_snapshot_claims SET state='provisional', activated_at=NULL WHERE submission_id=?").run(parent);
  const child = randomUUID();
  assert.ok(store.reserveEvidenceRecovery({ id: child, runId, parentId: parent, requestId: randomUUID(), reason: "Retry mapping", now: Date.now() }));
  assert.equal(store.inheritRepositoryClaim(child), digest);
  assert.equal(store.inheritRepositoryClaim(child), digest);
  // Startup first interrupts the capturing submission, then reconciles artifact ownership.
  store.setSubmissionState(child, "failed");
  store.setRunState(runId, "blocked", "capture_interrupted", { error: "Restart" });
  new RepositoryOwnership(store).recoverProvisional();
  assert.equal(claim(parent)?.state, "provisional");
  assert.equal(claim(child)?.state, "released");
  assert.ok(store.resumeCapture(runId, child, ["capture_interrupted"]));
  assert.equal(store.inheritRepositoryClaim(child), digest);
  assert.equal(claim(child)?.released_at, null);
  store.commitRepositoryCaptureActivation({ submissionId: child, digest, capture: {
    context: workflowJson(context), evidence: workflowJson(context.evidence), fingerprint: "frozen", repositoryFingerprint: "repo", readiness: null,
  } });
  assert.equal(service.activeSnapshot(child)?.digest, digest);
  assert.throws(() => store.inheritRepositoryClaim(child), /capturing recovery child/);
  store.cancelRun(runId, "test complete", Date.now());
});

test("terminal-run maintenance retains a digest for a persisted reader lease and reclaims it on verified settlement", async t => {
  const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
  const id = "local-terminal-cleanup", runId = `run-${id}`, submissionId = `submission-${id}`;
  const store = seedSubmission(id, graph);
  const service = await captureRepositoryFixture(t, store, submissionId);
  const snapshot = service.activeSnapshot(submissionId)!;
  const attemptId = randomUUID(), callId = randomUUID();
  store.insertAttempt({ id: attemptId, submissionId, nodeId: "p1", attempt: 1, state: "running",
    persona: persona("p1", "Reviewer", "claude", "Review"), inputFingerprint: "frozen", now: 5 });
  store.insertLlmCall({ id: callId, runId, submissionId, nodeAttemptId: attemptId, purpose: "persona_review",
    runner: "claude", model: "fixture", attempt: 1, state: "running", startedAt: 6, finishedAt: null,
    durationMs: null, inputBytes: 1, outputBytes: 0, costUsd: null, errorCode: null });
  const db = openDb();
  db.prepare(`INSERT INTO workflow_repository_workloads(id,attempt_id,digest,state,deadline)
    VALUES(?,?,?,'running',?)`).run(callId, attemptId, snapshot.digest, Date.now() + 30_000);
  db.prepare("INSERT INTO workflow_repository_local_owners(workload_id) VALUES(?)").run(callId);
  const request = { workloadId: callId, attemptId, submissionId, digest: snapshot.digest, locator: snapshot.locator };
  // Materialize in a different process. Only the durable lease can protect this
  // digest once the submission claim is released in the cleanup service.
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const request = JSON.parse(process.argv[1]);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore());
    service.setActiveRequestLookup(key => key === request.workloadId ? request : null);
    await service.materialize(request, new AbortController().signal);
  `, JSON.stringify(request)]);
  const root = join(home, "workflow-repositories");
  const leaseId = store.repositoryLocalOwner(callId)?.lease_id;
  assert.ok(typeof leaseId === "string");
  const leasePath = join(root, "leases", leaseId);
  const manifest = join(root, "digests", snapshot.digest, "manifest.json");
  const contents = readFileSync(manifest, "utf8");
  const providerHome = tempDir("mission-repository-workload-");
  t.after(() => rmSync(providerHome, { recursive: true, force: true }));
  new LocalRepositoryWorkloadOwnership(store, () => false).recordHome(callId, providerHome);
  const nonce = store.repositoryLocalOwner(callId)!.lease_nonce!;
  store.markRepositoryCancellationPending(callId, 1);
  store.cancelRun(runId, "Operator cancelled");
  await service.release(submissionId);
  await service.reconcile();
  assert.equal(service.activeSnapshot(submissionId), null);
  assert.equal(service.artifacts().find(row => row.digest === snapshot.digest)?.state, "cleanup_pending");
  assert.equal(readFileSync(manifest, "utf8"), contents);
  const engine = new WorkflowEngine(store, () => {});
  const setNonce = db.prepare("UPDATE workflow_repository_local_owners SET lease_nonce=? WHERE workload_id=?");
  setNonce.run(randomUUID(), callId);
  const binding = store.getBinding(store.getRun(runId)!.bindingId)!;
  assert.throws(() => store.resetForNoteKey(binding.noteKey), /cleanup must finish/);
  // An already exited group is independently confirmed even if lease cleanup then fails.
  db.prepare("UPDATE workflow_repository_local_owners SET group_pid=?, group_identity=? WHERE workload_id=?")
    .run(2147483647, "fixture-exited", callId);
  await engine.reconcileTerminalRepositoryWorkloads();
  assert.ok(existsSync(leasePath) && existsSync(providerHome));
  assert.equal(store.repositoryLocalOwner(callId)?.group_pid, null);
  assert.equal(store.repositoryLocalOwner(callId)?.group_identity, null);
  setNonce.run(nonce, callId);
  await engine.reconcileTerminalRepositoryWorkloads();
  assert.equal(store.repositoryLocalOwner(callId), undefined);
  assert.equal(existsSync(leasePath), false);
  assert.equal(existsSync(providerHome), false);
  await waitFor(() => !service.artifacts().some(row => row.digest === snapshot.digest));
  assert.equal(existsSync(join(root, "digests", snapshot.digest)), false);
  assert.equal(store.getRun(runId)?.status, "cancelled");
  assert.equal(store.listLlmCallPage(runId).items.length, 1);
});

for (const restartState of ["cancellation_pending", "running", "interrupted", "cancelled run"] as const)
test(`external repository workload left ${restartState} blocks retries across restart until confirmed terminal`, async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { REPOSITORY_EVIDENCE_CAPABILITY } = await import("../src/shared/repository-access.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const id = "failed-cancel-" + restartState, runId = `run-${id}`, submissionId = `submission-${id}`;
  const store = seedSubmission(id, { ...providerRetryGraph, nodes: providerRetryGraph.nodes.map(node =>
    node.kind === "persona" ? { ...node, persona: { ...node.persona, repositoryAccess: "read" } } : node) });
  await captureRepositoryFixture(t, store, submissionId);
  const launches: string[] = [];
  let oldState: "unknown" | "running" | "terminal" = "unknown";
  const executor: import("../src/server/workflows/persona-workload/contracts.ts").PersonaWorkloadExecutor = {
    repositoryEvidenceCapability: REPOSITORY_EVIDENCE_CAPABILITY,
    async *dispatch(request) {
      launches.push(request.workloadId);
      const envelope = { workloadId: request.workloadId, attemptId: request.attemptId, timestamp: Date.now() };
      if (launches.length === 1) {
        yield { ...envelope, type: "accepted", eventId: randomUUID(), sequence: 2 };
        return;
      }
      yield { ...envelope, type: "terminal", eventId: randomUUID(), sequence: 1, capability: REPOSITORY_EVIDENCE_CAPABILITY,
        result: { status: "failed", code: "provider_unavailable", providerFailure: "token_exhausted" } };
    },
    async cancel(workloadId, generation) {
      assert.equal(workloadId, launches[0]);
      assert.equal(generation, 1);
      throw new Error("Provider cleanup offline");
    },
    async reconcile(workloadId) {
      assert.equal(workloadId, launches[0]);
      return { workloadId, state: oldState, events: [] };
    },
  };
  const makeEngine = () => new WorkflowEngine(store, () => {}, { repositoryExecutor: executor });
  let engine = makeEngine();
  t.after(() => engine.stop());
  engine.activateSubmission(submissionId);
  engine.start();
  const waitBlocked = () => waitFor(() => store.getRun(runId)?.status === "blocked");
  const prior = () => openDb().prepare("SELECT state FROM workflow_repository_workloads WHERE id=?").get(launches[0]!);
  await waitBlocked();
  assert.match(store.latestAttemptForNode(submissionId, "p")!.error!, /failed to confirm cancellation.*Provider cleanup offline/);
  assert.equal(prior()?.state, "cancellation_pending");
  assert.equal(launches.length, 1);
  if (restartState === "cancelled run") {
    store.cancelRun(runId, "Operator cancelled");
    await engine.reconcileTerminalRepositoryWorkloads();
    assert.equal(prior()?.state, "cancellation_pending");
    oldState = "terminal";
    await engine.reconcileTerminalRepositoryWorkloads();
    assert.equal(prior()?.state, "failed");
    assert.equal(store.getRun(runId)?.status, "cancelled");
    assert.equal(launches.length, 1);
    return;
  }
  await engine.stop();
  // The same external job can survive an abrupt crash before cancellation, or a
  // previous daemon that classified it as interrupted without contacting the executor.
  openDb().prepare("UPDATE workflow_repository_workloads SET state=?, cancellation_generation=? WHERE id=?")
    .run(restartState, restartState === "running" ? 0 : 1, launches[0]!);
  engine = makeEngine();
  engine.start();
  for (const state of ["unknown", "running", "terminal"] as const) {
    oldState = state;
    store.manualInfrastructureRetry(runId, submissionId, store.latestAttemptForNode(submissionId, "p")!, randomUUID(), randomUUID());
    engine.activateSubmission(submissionId);
    await waitBlocked();
    assert.equal(launches.length, state === "terminal" ? 2 : 1);
    assert.equal(store.listLlmCallPage(runId).items.length, launches.length);
    assert.equal(prior()?.state, state === "terminal" ? "failed"
      : restartState === "interrupted" ? "interrupted" : "cancellation_pending");
  }
  assert.equal(store.getRun(runId)?.currentPhase, "provider_token_exhausted");
});

for (const timing of ["before initial dispatch", "before provider retry", "during executor setup"] as const) {
  test(`repository preview disabled ${timing} blocks the frozen read grant`, async (t) => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { REPOSITORY_EVIDENCE_CAPABILITY } = await import("../src/shared/repository-access.ts");
    const setPreview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled });
    setPreview(true);
    t.after(() => setPreview(false));
    const id = timing.replaceAll(" ", "-");
    const runId = `run-${id}`;
    const submissionId = `submission-${id}`;
    const store = seedSubmission(id, {
      ...providerRetryGraph,
      nodes: providerRetryGraph.nodes.map(node => node.kind === "persona"
        ? { ...node, persona: { ...node.persona, repositoryAccess: "read" } } : node),
    });
    await captureRepositoryFixture(t, store, submissionId);
    let clock = Date.now();
    let launches = 0;
    const ordinaryRunner = t.mock.fn(() => { throw new Error("Unexpected prompt-only dispatch"); });
    const engine = new WorkflowEngine(store, () => {}, {
      now: () => clock,
      runnerFor: ordinaryRunner,
      repositoryExecutor: {
        get repositoryEvidenceCapability() {
          // Apply the live change after setup begins, just before the executor is handed the request.
          if (timing === "during executor setup") setPreview(false);
          return REPOSITORY_EVIDENCE_CAPABILITY;
        },
        async *dispatch(request) {
          launches++;
          yield {
            type: "terminal", eventId: randomUUID(), sequence: 1, timestamp: clock,
            workloadId: request.workloadId, attemptId: request.attemptId, capability: REPOSITORY_EVIDENCE_CAPABILITY,
            result: { status: "failed", code: "provider_unavailable", providerFailure: "retryable" },
          };
        },
        async cancel() {},
        async reconcile(workloadId) { return { workloadId, state: "unknown", events: [] }; },
      },
    });
    engine.activateSubmission(submissionId);
    if (timing === "before initial dispatch") setPreview(false);
    engine.start();
    try {
      if (timing === "before provider retry") {
        await waitFor(() => store.latestAttemptForNode(submissionId, "p")?.state === "retry_wait");
        setPreview(false);
        clock = store.latestAttemptForNode(submissionId, "p")!.retryAt!;
        engine.wake();
      }
      await waitFor(() => store.getRun(runId)?.status === "blocked");
      const attempt = store.latestAttemptForNode(submissionId, "p")!;
      assert.equal(ordinaryRunner.mock.callCount(), 0);
      assert.equal(launches, timing === "before provider retry" ? 1 : 0);
      assert.equal(store.listLlmCallPage(runId).items.length, timing === "before initial dispatch" ? 0 : 1);
      assert.equal(openDb().prepare("SELECT id FROM workflow_repository_workloads WHERE attempt_id=?").get(attempt.id), undefined);
      assert.equal(attempt.state, "error");
      assert.equal(attempt.attempt, timing === "before provider retry" ? 2 : 1);
      assert.match(attempt.error ?? "", /Persona repository access preview is off/);
      assert.deepEqual(store.listReceipts(submissionId).map(receipt => receipt.edgeId), ["s-p"]);
    } finally {
      await engine.stop();
    }
  });
}

test("repository review verifies executor capability, the live grant at materialization, event order, and attempt ownership", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { RepositoryReview } = await import("../src/server/workflows/repository-review.ts");
  const { REPOSITORY_EVIDENCE_CAPABILITY } = await import("../src/shared/repository-access.ts");
  const id = "repository-supervision";
  const store = seedSubmission(id, graph);
  const submissionId = `submission-${id}`;
  const runId = `run-${id}`;
  const reviewer = { ...persona("p1", "Reviewer", "claude", "Review"), repositoryAccess: "read" as const };
  const signal = new AbortController().signal;
  const service = await captureRepositoryFixture(t, store, submissionId);
  store.setRunState(runId, "running", "persona_review", null);
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  type Executor = import("../src/server/workflows/persona-workload/contracts.ts").PersonaWorkloadExecutor;
  // AbortSignal.timeout is unref'ed. Model the live daemon while testing a transport
  // that owns no event-loop handles and never settles its promises.
  const keepAlive = setTimeout(() => {}, 15_000);
  t.after(() => clearTimeout(keepAlive));
  const scenarios = ["unsupported", "cancel acknowledged", "conflict", "gap", "failed query", "revoked before materialization", "equal replay", "revoked during cleanup", "unresponsive", "unreturned", "returned before start", "returned after terminal", "stale"] as const;
  // The permission decision must hold even when the supervisor's watchdog has never fired.
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const [index, scenario] of scenarios.entries()) {
    const attempt = index + 1;
    const attemptId = randomUUID(), callId = randomUUID();
    store.insertAttempt({ id: attemptId, submissionId, nodeId: "p1", attempt, state: "running",
      persona: reviewer, inputFingerprint: "frozen", now: 5 });
    store.insertLlmCall({ id: callId, runId, submissionId, nodeAttemptId: attemptId, purpose: "persona_review",
      runner: "claude", model: "fake-model", attempt: 1, state: "running", startedAt: 6, finishedAt: null,
      durationMs: null, inputBytes: 1, outputBytes: 0, costUsd: null, errorCode: null });
    let launches = 0;
    const cancellations: { workloadId: string; generation: number }[] = [];
    let cancellationRequested = false;
    let leaseOpened = false;
    // Everything the executor reported, so its replay can offer the same events again.
    const replayed: PersonaWorkloadEvent[] = [];
    const executor: Executor = {
      repositoryEvidenceCapability: scenario === "unsupported" ? "older" : REPOSITORY_EVIDENCE_CAPABILITY,
      async *dispatch(request, workloadSignal) {
        launches++;
        const envelope = { workloadId: request.workloadId, attemptId, timestamp: 7 };
        if (scenario === "returned before start") {
          // A return reported before the provider started. The replay offers it again, and
          // the supervisor must refuse it there too rather than charge an unstarted provider.
          replayed.push(
            { ...envelope, type: "accepted", eventId: randomUUID(), sequence: 1 },
            { ...envelope, type: "repository_verified", eventId: randomUUID(), sequence: 2 },
            { ...envelope, type: "persona_returned", eventId: randomUUID(), sequence: 3 },
            { ...envelope, type: "persona_started", eventId: randomUUID(), sequence: 4 },
            { ...envelope, type: "terminal", eventId: randomUUID(), sequence: 5, capability: REPOSITORY_EVIDENCE_CAPABILITY,
              result: { status: "failed", code: "invalid_verdict", usage: {} } },
          );
          yield* replayed;
          return;
        }
        if (scenario === "returned after terminal") {
          // The replay settles the workload as a provider failure and only then reports a return.
          // The live stream breaks off after the start, so only the replay carries that order.
          replayed.push(
            { ...envelope, type: "accepted", eventId: randomUUID(), sequence: 1 },
            { ...envelope, type: "repository_verified", eventId: randomUUID(), sequence: 2 },
            { ...envelope, type: "persona_started", eventId: randomUUID(), sequence: 3 },
            { ...envelope, type: "terminal", eventId: randomUUID(), sequence: 4, capability: REPOSITORY_EVIDENCE_CAPABILITY,
              result: { status: "failed", code: "provider_unavailable" } },
            { ...envelope, type: "persona_returned", eventId: randomUUID(), sequence: 5 },
          );
          yield* replayed.slice(0, 3);
          yield replayed[4]!;
          return;
        }
        const accepted = { ...envelope, type: "accepted" as const, eventId: randomUUID(), sequence: 1 };
        yield accepted;
        if (scenario === "revoked before materialization" || scenario === "equal replay") {
          if (scenario === "revoked before materialization") {
            applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false });
          }
          const lease = await service.materialize({
            workloadId: request.workloadId, attemptId, submissionId, ...request.artifact,
          }, workloadSignal);
          leaseOpened = true;
          await lease.release();
        }
        if (scenario === "unresponsive") await new Promise<void>(() => {});
        if (scenario === "conflict" || scenario === "cancel acknowledged") yield { ...accepted, timestamp: 8 };
        if (scenario === "equal replay") yield accepted;
        try {
          yield { ...envelope, type: "repository_verified", eventId: randomUUID(), sequence: scenario === "gap" ? 3 : 2 };
        } finally {
          if (scenario === "gap") assert.ok(cancellationRequested, "cancel before closing the iterator");
        }
        yield { ...envelope, type: "persona_started", eventId: randomUUID(), sequence: 3 };
        if (scenario === "failed query") yield {
          ...envelope, type: "repository_query", eventId: randomUUID(), sequence: 4, audit: {
            workloadId: request.workloadId, attemptId, operationId: randomUUID(), operation: "read",
            snapshotDigest: request.artifact.digest, inputHash: "1".repeat(64), status: "failed", code: "unavailable",
            bytes: 0, items: 0, durationMs: 1, truncated: false, handles: [],
          },
        };
        if (scenario === "stale") store.cancelRun(runId, "operator cancelled", Date.now());
        // "unreturned" claims a completed verdict without ever reporting the provider's return.
        if (scenario !== "unreturned") yield { ...envelope, type: "persona_returned", eventId: randomUUID(), sequence: 4 };
        yield { ...envelope, type: "terminal", eventId: randomUUID(), sequence: scenario === "unreturned" ? 4 : 5, capability: REPOSITORY_EVIDENCE_CAPABILITY,
          result: { status: "completed", usage: {}, result: { kind: "persona_verdict", verdict: {
            verdict: "pass", approvalDetails: { reason: "Verified", evidence: [] }, summary: "Verified", confidence: 1,
          } } } };
      },
      async cancel(workloadId, generation) {
        cancellationRequested = true;
        await new Promise<void>(resolve => setImmediate(resolve));
        cancellations.push({ workloadId, generation });
        if (scenario === "unresponsive") await new Promise<void>(() => {});
      },
      async reconcile(workloadId, after) {
        return { workloadId, state: scenario === "cancel acknowledged" ? "running" : "terminal",
          events: replayed.filter(event => event.sequence > after) };
      },
    };
    if (scenario === "revoked during cleanup") {
      const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
      const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
      t.mock.method(LocalPersonaWorkloadExecutor.prototype, "dispatch", executor.dispatch);
      const close = LocalRepositoryWorkloadOwnership.prototype.confirmClosed;
      t.mock.method(LocalRepositoryWorkloadOwnership.prototype, "confirmClosed", async function (
        this: InstanceType<typeof LocalRepositoryWorkloadOwnership>, ...args: Parameters<typeof close>
      ) {
        await close.apply(this, args);
        applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false });
      });
    }
    const response = new RepositoryReview(store, scenario === "revoked during cleanup" ? undefined : executor).run({
      attemptId, submissionId, persona: reviewer, execution: { provider: "claude", model: "fake-model" },
      accounting: { runId, purpose: "persona_review", attempt: 1, callId }, images: [], prompt: "Review",
      deadline: Date.now() + (scenario === "unresponsive" ? 100 : 30_000),
    }, signal);
    if (scenario === "equal replay") assert.equal(JSON.parse(await response).verdict, "pass");
    else await assert.rejects(response, {
      unsupported: /executor capability mismatch/i, "cancel acknowledged": /has not confirmed cleanup/i, conflict: /conflicting repository event/i,
      gap: /sequence mismatch/i, "failed query": /query failed: unavailable/i, stale: /ownership expired/i,
      "revoked before materialization": { code: "artifact_unavailable" },
      "revoked during cleanup": /ownership expired before verdict acceptance/i,
      unresponsive: /failed to confirm cancellation/i,
      unreturned: /no verified repository execution/i,
      "returned before start": /returned before it started/i,
      "returned after terminal": /sequence mismatch/i,
    }[scenario]);
    if (scenario === "unreturned" || scenario === "returned before start" || scenario === "returned after terminal") {
      assert.equal(openDb().prepare("SELECT state FROM workflow_repository_workloads WHERE id=?").get(callId)?.state, "failed");
      assert.equal(openDb().prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind IN ('terminal','persona_returned')").get(callId), undefined);
    }
    assert.equal(launches, scenario === "unsupported" ? 0 : 1);
    assert.equal(leaseOpened, scenario === "equal replay", scenario);
    if (scenario === "unresponsive" || scenario === "cancel acknowledged") {
      assert.ok(store.pendingRepositoryCancellations(runId, "p1").some(row => row.id === callId && row.generation === 1));
    }
    if (scenario === "revoked during cleanup") {
      assert.equal(openDb().prepare("SELECT state FROM workflow_repository_workloads WHERE id=?").get(callId)?.state, "failed");
    }
    if (scenario === "revoked before materialization" || scenario === "revoked during cleanup") {
      applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
    }
    assert.deepEqual(cancellations, scenario === "unsupported" || scenario === "equal replay" || scenario === "revoked during cleanup"
      ? [] : [{ workloadId: callId, generation: 1 }], scenario);
    const rows = openDb().prepare("SELECT sequence FROM workflow_repository_events WHERE workload_id=? ORDER BY sequence").all(callId);
    assert.deepEqual(rows.map(row => row.sequence), {
      unsupported: [], "cancel acknowledged": [1], conflict: [1], gap: [1], "failed query": [1, 2, 3, 4], "revoked before materialization": [1],
      unresponsive: [1], stale: [1, 2, 3], "equal replay": [1, 2, 3, 4, 5], "revoked during cleanup": [1, 2, 3, 4, 5], unreturned: [1, 2, 3], "returned before start": [1, 2], "returned after terminal": [1, 2, 3],
    }[scenario]);
  }
});

for (const { id, description, query, severity } of [
  { id: "local-inspector-repair", description: "carries off-diff findings across restart and waits for a verified repair before Pull Request", query: true, severity: "major" },
  { id: "local-inspector-removal", description: "resolves an off-diff finding after verified removal of its newly added file", query: true, severity: "major" },
  { id: "local-inspector-without-query", description: "rejects a terminal verdict without a verified repository query", query: false, severity: "major" },
  { id: "local-inspector-saved-severity", description: "uses the saved minor threshold to fail before Pull Request", query: true, severity: "minor" },
  { id: "local-inspector-revoked", description: "does not dispatch if Commands permission is revoked while waiting for a review slot", query: false, severity: "major" },
  { id: "local-inspector-retention", description: "spends the allowance after review and blocks a skip retry when retention failed", query: true, severity: "major" },
] as const) {
  test(`Local Inspector ${description}`, async t => {
    const { execFileSync } = await import("node:child_process");
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { fingerprint } = await import("../src/server/inspector/marker.ts");
    const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
    const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
    const { REPOSITORY_EVIDENCE_CAPABILITY } = await import("../src/shared/repository-access.ts");
    const { InspectorConfigPatchSchema, WorkflowCheckOutcomeSchema } = await import("../src/shared/protocol.ts");
    const prior = InspectorConfigPatchSchema.parse(getInspectorConfig());
    applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
    setInspectorConfig({ enabled: true, localReview: true, runner: "codex", model: "gpt-5.6-sol" });
    t.after(() => {
      setInspectorConfig(prior);
      applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
    });
    const repo = tempDir("mission-local-inspector-engine-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const commit = (name: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", name);
    git("init", "-q");
    commit("base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const runId = `run-${id}`;
    const first = `submission-${id}`;
    const store = seedSubmission(id, {
      nodes: [
        graph.nodes[0]!,
        { id: "inspect", kind: "check", slot: "inspector", position: { x: 200, y: 0 } },
        { id: "pr", kind: "session_action", position: { x: 400, y: 0 }, action: {
          sourceSessionActionId: "builtin:pull-request", sourceRevision: 1, name: "Pull Request",
          description: "", promptMarkdown: "Open the pull request", requiredSkillId: null,
          completion: { kind: "pull_request" },
        } },
        graph.nodes.at(-1)!,
      ],
      edges: [
        { id: "inspect", source: "session", sourcePort: "submitted", target: "inspect", targetPort: "activate" },
        { id: "publish", source: "inspect", sourcePort: "pass", target: "pr", targetPort: "activate" },
        { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "end", source: "pr", sourcePort: "complete", target: "end", targetPort: "terminal" },
      ],
    }, context, repo);
    const retentionFailed = id === "local-inspector-retention";
    if (severity === "minor" || retentionFailed) {
      const { WorkflowCommandManager } = await import("../src/server/workflows/commands.ts");
      const catalog = new WorkflowCommandManager(new Registry(), store);
      const command = catalog.get("inspector");
      assert.ok(command);
      assert.equal(command.inspectorSeverity, "major");
      const saved = catalog.replace("inspector", {
        ...command, expectedRevision: command.revision, inspectorSeverity: severity,
        ...(retentionFailed ? { maxRuns: 1, onBudgetExhausted: "skip" } : {}),
      });
      assert.ok(saved.ok);
      t.after(() => {
        assert.ok(catalog.replace("inspector", { ...command, expectedRevision: saved.view.revision }).ok);
      });
    }
    const artifacts = WorkflowRepositoryArtifactService.forRoot(store);
    const capture = async (id: string, text: string, path = "submitted.txt") => {
      writeFileSync(join(repo, path), text + "\n");
      git("add", path);
      commit(text);
      const head = git("rev-parse", "HEAD");
      const evidence = { ...context.evidence, headSha: head, reviewCommit: head, localInspectorEnabled: true,
        contentTreeOid: git("rev-parse", "HEAD^{tree}") };
      store.setSubmissionState(id, "capturing");
      const candidate = await artifacts.prepare({ checkout: repo, sourceBase: base }, new AbortController().signal);
      const claim = await artifacts.promote(candidate, id);
      store.commitRepositoryCaptureActivation({ ...claim, capture: {
        context: workflowJson({ ...context, evidence }), evidence: workflowJson(evidence),
        readiness: null, fingerprint: head, repositoryFingerprint: head,
      } });
    };

    const finding = { path: "submitted.txt", line: 1, severity, title: "Remove placeholder", body: "The task still contains a placeholder." } as const;
    const fp = fingerprint(finding.path, finding.title);
    const removeFindingFile = id === "local-inspector-removal";
    let allowed = true;
    let providerCalls = 0;
    const commandArtifacts = new WorkflowCommandArtifactService();
    if (retentionFailed) t.mock.method(commandArtifacts, "retainFindings", () => { throw new Error("fixture disk failure"); });
    const options: ConstructorParameters<typeof WorkflowEngine>[2] = {
      commandArtifacts,
      workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: allowed ? [repo] : [] }),
      ...(id === "local-inspector-revoked" ? { schedule: async fn => {
        allowed = false;
        return fn();
      } } : {}),
      repositoryExecutor: {
        repositoryEvidenceCapability: REPOSITORY_EVIDENCE_CAPABILITY,
        async *dispatch(request) {
          providerCalls++;
          assert.equal(request.accounting.purpose, "inspector_review");
          assert.equal(request.execution.provider, "codex");
          assert.equal(request.persona, undefined);
          assert.equal(store.hasActiveRepositoryClaim(request.submissionId), true);
          let next = 0;
          const event = () => ({ eventId: randomUUID(), sequence: ++next, timestamp: Date.now(),
            workloadId: request.workloadId, attemptId: request.attemptId });
          yield { ...event(), type: "accepted" };
          yield { ...event(), type: "repository_verified" };
          yield { ...event(), type: "persona_started" };
          const subsequent = request.submissionId !== first;
          if (subsequent) assert.match(request.prompt, new RegExp(fp));
          if (query) {
            const read = (path: string, readLayer: "worktree" | "index", absent = false): PersonaWorkloadEvent => {
              const operationId = randomUUID();
              const binding = { operationId, workloadId: request.workloadId, attemptId: request.attemptId,
                snapshotDigest: request.artifact.digest, operation: "read", truncated: false } as const;
              return { ...event(), type: "repository_query", audit: { ...binding, readLayer, inputHash: "a".repeat(64),
                status: "ok", code: null, bytes: 10, items: 1, durationMs: 1,
                ...(absent ? { absentWorktreePath: path, handles: [] } : { handles: [{ ...binding, path,
                  evidenceHandleId: randomUUID(), itemOrdinal: 0, policyVersion: 1,
                  range: { kind: "line", startLine: 1, endLineExclusive: 2 },
                }] }),
              } };
            };
            if (request.submissionId.endsWith("-unrelated")) {
              yield read("notes.txt", "worktree");
              yield read("unrelated-removed.txt", "worktree", true);
              yield read(finding.path, "index");
            } else {
              yield read(finding.path, "worktree", removeFindingFile && subsequent);
            }
          }
          const resolved = subsequent ? [fp] : [];
          yield { ...event(), type: "persona_returned" };
          yield { ...event(), type: "terminal", capability: REPOSITORY_EVIDENCE_CAPABILITY,
            result: { status: "completed", usage: {}, result: { kind: "inspector_verdict", verdict: {
              summary: "Fixture review", findings: subsequent || !query ? [] : [finding], resolved,
            } } } };
        },
        async reconcile(workloadId) { return { workloadId, state: "terminal", events: [] }; },
        async cancel() {},
      },
    };
    await capture(first, "placeholder");
    let engine = new WorkflowEngine(store, undefined, options);
    t.after(async () => { await engine.stop(); });
    engine.start();
    engine.activateSubmission(first);
    if (severity === "minor") {
      await waitFor(() => store.latestAttemptForNode(first, "inspect")?.state === "completed");
      const outcome = WorkflowCheckOutcomeSchema.parse(store.latestAttemptForNode(first, "inspect")?.output);
      assert.equal(outcome.status, "failed");
      assert.partialDeepStrictEqual(outcome.localInspector, { status: "failed", blockingSeverity: "minor", findingCount: 1 });
    }
    if (retentionFailed) {
      await waitFor(() => store.getRun(runId)?.currentPhase === "command_action_required");
      const blocked = store.latestAttemptForNode(first, "inspect")!;
      assert.match(blocked.error ?? "", /fixture disk failure/);
      assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
      await engine.stop();
      store.manualInfrastructureRetry(runId, first, blocked, randomUUID(), randomUUID(), Date.now());
      engine = new WorkflowEngine(store, undefined, options);
      engine.start();
      engine.activateSubmission(first);
      await waitFor(() => store.getRun(runId)?.currentPhase === "command_action_required");
      assert.match(store.latestAttemptForNode(first, "inspect")?.error ?? "", /earlier review could not be completed/i);
      assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
      assert.equal(store.latestAttemptForNode(first, "pr"), null);
      assert.equal(providerCalls, 1);
      return;
    }
    await waitFor(() => store.getRun(runId)?.status === (query ? "waiting_for_session" : "blocked"));
    assert.equal(store.latestAttemptForNode(first, "pr"), null);
    if (!query) {
      assert.equal(store.getRun(runId)?.currentPhase, "command_action_required");
      const revoked = id === "local-inspector-revoked";
      // A provider that returned a verdict spent its execution even though the verdict was
      // rejected; a review that was never dispatched spent nothing.
      assert.equal(store.checkRunsSpent(runId, "inspector", null), revoked ? 0 : 1);
      assert.equal(providerCalls, revoked ? 0 : 1);
      assert.match(store.latestAttemptForNode(first, "inspect")?.error ?? "",
        revoked ? /not on the workflow allowlist/ : /verified repository query/);
      return;
    }
    assert.match(JSON.stringify(store.getRun(runId)?.gateState), /Remove placeholder/);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    if (severity === "minor") return;

    await engine.stop();
    // The next base already contains the original defect, so the unrelated submission's
    // diff omits its file even though the sealed checkout still contains the defect.
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    const second = `${first}-unrelated`;
    store.createRepairSubmission({ id: second, runId, round: 2, triggerSource: "manual",
      triggerKey: `manual:${id}:unrelated`, context: {}, evidence: {}, now: Date.now() });
    await capture(second, "unrelated", "notes.txt");
    assert.equal(git("diff", "--name-only", "refs/remotes/origin/main", "HEAD"), "notes.txt");
    engine = new WorkflowEngine(store, undefined, options);
    engine.start();
    engine.activateSubmission(second);
    await waitFor(() => ["completed", "error"].includes(store.latestAttemptForNode(second, "inspect")?.state ?? ""));
    assert.equal(store.latestAttemptForNode(second, "inspect")?.error, null);
    const carried = WorkflowCheckOutcomeSchema.parse(store.latestAttemptForNode(second, "inspect")?.output);
    assert.partialDeepStrictEqual(carried.localInspector, { status: "failed", findingCount: 1 });
    assert.match(carried.output, /Remove placeholder/);
    assert.equal(store.latestAttemptForNode(second, "pr"), null);
    await waitFor(() => store.getRun(runId)?.status === "waiting_for_session");

    const third = `${first}-repair`;
    store.createRepairSubmission({ id: third, runId, round: 3, triggerSource: "manual",
      triggerKey: `manual:${id}:repair`, context: {}, evidence: {}, now: Date.now() });
    if (removeFindingFile) {
      git("rm", finding.path);
      git("update-ref", "refs/remotes/origin/main", base);
    } else {
      writeFileSync(join(repo, finding.path), "fixed\n");
      git("add", finding.path);
      commit("upstream fix");
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    }
    await capture(third, "unrelated revision", "notes.txt");
    assert.equal(git("diff", "--name-only", "refs/remotes/origin/main", "HEAD"), "notes.txt");
    engine.activateSubmission(third);
    await waitFor(() => store.latestAttemptForNode(third, "pr")?.state === "waiting");
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 3);
    assert.match(JSON.stringify(store.latestAttemptForNode(third, "inspect")?.output), /"status":"passed"/);
  });
}

test("live duration drains the running Persona, keeps its normal verdict and leaves queued work for restart", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const store = seedSubmission("duration-drain", graph);
  let finish!: (value: string) => void;
  let calls = 0;
  const result = new Promise<string>(resolve => { finish = resolve; });
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 1,
    runnerFor: () => ({ ...claudeRunner, run: async () => { calls++; return result; } }),
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  t.after(() => engine.stop());
  // Expiry leaves queued work behind by design; cancel it so no later engine claims it.
  t.after(() => { store.cancelRun("run-duration-drain", "test_cleanup"); });
  engine.start();
  engine.activateSubmission("submission-duration-drain");
  await waitFor(() => calls === 1);
  admitting = false;
  assert.equal(engine.hasInFlightWork(), true);
  finish(JSON.stringify({ verdict: "pass", summary: "Completed normally during drain", approvalDetails: { reason: "Intent met", evidence: [] }, confidence: 0.9 }));
  await waitFor(() => !engine.hasInFlightWork());
  const attempts = store.listAttempts("submission-duration-drain").filter(attempt => attempt.nodeId === "p1" || attempt.nodeId === "p2");
  assert.equal(calls, 1, "a scheduler slot released after expiry cannot start its queued sibling");
  assert.equal(attempts.filter(attempt => attempt.state === "completed").length, 1);
  assert.equal(attempts.filter(attempt => attempt.state === "queued").length, 1);
  assert.equal(Number((openDb().prepare("SELECT count(*) AS n FROM workflow_llm_calls WHERE run_id = ? AND state = ?").get("run-duration-drain", "succeeded") as { n: number }).n), 1);
  // Restarting the worker reuses admission, rather than granting another live window.
  await engine.stop();
  engine.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1);
});

test("a Persona claimed before expiry returns to its original queued state when preparation reaches the deadline", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  let resolved = false;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const store = seedSubmission("duration-claimed", graph);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 1,
    runnerFor: () => {
      resolved = true;
      admitting = false;
      return { ...claudeRunner, run: async () => assert.fail("a deferred provider must never run") };
    },
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config" },
    }),
  });
  t.after(() => engine.stop());
  // Expiry leaves queued work behind by design; cancel it so no later engine claims it.
  t.after(() => { store.cancelRun("run-duration-claimed", "test_cleanup"); });
  engine.start();
  engine.activateSubmission("submission-duration-claimed");
  await waitFor(() => resolved && !engine.hasInFlightWork());
  const attempts = store.listAttempts("submission-duration-claimed").filter(attempt => attempt.persona);
  assert.equal(attempts.length, 2);
  for (const attempt of attempts) {
    assert.equal(attempt.state, "queued");
    assert.equal(attempt.startedAt, null);
    assert.equal(attempt.finishedAt, null);
    assert.equal(attempt.runner, null);
    assert.equal(attempt.model, null);
    assert.equal(attempt.error, null);
  }
});

test("a Persona refused after its call record was created is interrupted, not a failed execution", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const submissionId = "submission-duration-call";
  const store = seedSubmission("duration-call", graph);
  const engine = new WorkflowEngine(store, () => {}, {
    concurrency: 1,
    runnerFor: () => ({ ...claudeRunner, run: async () => {
      admitting = false;
      throw new LiveRunDraining();
    } }),
    resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null },
      model: { id: "fake-model", source: "config", unknown: null },
    }),
  });
  t.after(() => engine.stop());
  // Expiry leaves queued work behind by design; cancel it so no later engine claims it.
  t.after(() => { store.cancelRun("run-duration-call", "test_cleanup"); });
  engine.start();
  engine.activateSubmission(submissionId);
  await waitFor(() => !admitting && !engine.hasInFlightWork());
  const call = openDb().prepare("SELECT state, error_code FROM workflow_llm_calls WHERE submission_id = ?").get(submissionId);
  assert.equal(call?.state, "interrupted");
  assert.equal(call?.error_code, "live_run_draining");
  assert.ok(store.listAttempts(submissionId).filter(attempt => attempt.persona).every(attempt => attempt.state === "queued"));
});
