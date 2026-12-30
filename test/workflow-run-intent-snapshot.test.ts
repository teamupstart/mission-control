/**
 * What is at stake: a review that judges a submission against Mission Control's own words.
 *
 * The session Goal is a live field, and the harness prompt hook reports every prompt typed
 * into the pane back to it - including the repair packets a workflow types there itself. On
 * the run this phase was written for, that channel replaced the human's request with the
 * review's previous complaint, and the acceptance criteria were then distilled from the
 * complaint. Eight repair rounds against a budget of seven, six of eight failing verdicts
 * caused by the plumbing rather than by the code.
 *
 * The fix is a freeze, not a filter: a run copies the ask when it is created and reviews
 * against that copy for its whole life. These tests pin the three halves of that - what is
 * frozen, that nothing later moves it, and that the criteria distilled from it are compacted
 * exactly once - plus the compatibility path a run created before the freeze existed keeps.
 */
import { shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_LIMITS, REVIEW_TRUNCATION_MARKER } from "../src/shared/review.ts";
import { requestInputReview } from "../src/shared/request-input.ts";
import { clampPrompt } from "../src/server/util/prompt-text.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { deferred } from "./helpers/deferred.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { Session } from "../src/shared/types.ts";
import type { InjectDeps, PromptWriteGuard } from "../src/server/actions.ts";
import type { WorkflowBinding, WorkflowJudgeRepairPolicy, WorkflowOperatorAnswer } from "../src/shared/workflow.ts";
import { emptyWorkflowCommandView, WORKFLOW_LIMITS, WORKFLOW_OPERATOR_ANSWERS_BYTES } from "../src/shared/workflow.ts";
import { WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE } from "../src/shared/workflow-lifecycle.ts";
import { EDITABLE_INTENT_FLAG_ID, WORKFLOW_DECISION_RECORDING_FLAG } from "../src/shared/feature-flag-registry.ts";
import type { WorkflowEngineOptions } from "../src/server/workflows/engine.ts";
import type { WorkflowRunIntentInput } from "../src/server/workflows/intent-fingerprint.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

const home = tempDir("mission-workflow-run-intent-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const {
  compactWorkflowContext,
  fallbackWorkflowContext,
  readWorkflowContextRaw,
  readWorkflowIntentSnapshot,
  workflowIntentFingerprint,
} = await import("../src/server/workflows/context.ts");
const { buildPersonaPrompt } = await import("../src/server/workflows/prompt.ts");
const { freezeWorkflowRunIntent, workflowRunIntentFingerprint } =
  await import("../src/server/workflows/intent-fingerprint.ts");
const { WorkflowContextSnapshotSchema, WorkflowOperatorAnswersSchema, WorkflowRunIntentSnapshotSchema } =
  await import("../src/shared/protocol.ts");
const { getWorkflowPolicy, setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { closeDb, insertReview, loadReview, openDb, updateReviewStatus } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildVerifyPrompt } = await import("../src/server/foreman/queue-prompt.ts");
const { classifyWorkflowGoalProvenance } = await import("../src/server/workflows/goal-provenance.ts");
const { normalizePersonaName, normalizeWorkflowName } = await import("../src/shared/workflow.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");

const repositoryRoot = process.cwd();
setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repositoryRoot] });
applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_DECISION_RECORDING_FLAG, enabled: true });

/** The human's actual request, and the packet that overwrote it on the observed run. */
const HUMAN_ASK = "Make the diff link stop showing a busy spinner after the diff loads";
const REPAIR_PACKET = [
  "# Evidence preflight needs repair",
  "",
  "Declare and link an author-controlled coverage claim for each material acceptance",
  "criterion, then submit again.",
].join("\n");

function discovered(id: string, transcriptPath?: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: id,
    nameSource: "process",
    cwd: repositoryRoot,
    gitBranch: "feature",
    gitRoot: repositoryRoot,
    repoRoot: repositoryRoot,
    pid: 9100 + id.length,
    tty: `ttys-${id}`,
    terminals: [],
    startedAt: 1,
    ...(transcriptPath ? { transcriptPath } : {}),
  } as DiscoveredSession;
}

function bindingFor(registry: InstanceType<typeof Registry>, id: string): {
  session: Session;
  binding: WorkflowBinding;
} {
  const session = registry.getSession(id)!;
  return {
    session,
    binding: {
      id: `${id}-binding`,
      sessionId: session.id,
      noteKey: noteKeyFor(session),
    } as WorkflowBinding,
  };
}

const { editIntent } = await import("../src/server/intent/edit.ts");
const { readSessionIntent } = await import("../src/server/intent/read.ts");
const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
const { inSessionGoalTransaction, loadSessionIntentChanges } = await import("../src/server/db.ts");
const { INTENT_ADOPT_ERRORS } = await import("../src/shared/intent.ts");

test("a run reviews the ask it froze, and no later prompt can reach it", async () => {
  const transcriptPath = join(home, "frozen-intent.jsonl");
  const humanTurn = {
    type: "user",
    uuid: "human-scope",
    timestamp: "2026-09-08T10:00:00.000Z",
    message: { role: "user", content: "Keep the existing keyboard shortcut working" },
  };
  writeFileSync(transcriptPath, `${JSON.stringify(humanTurn)}\n`);

  const registry = new Registry();
  registry.applyDiscovery([discovered("frozen-intent-session", transcriptPath)]);
  const { session, binding } = bindingFor(registry, "frozen-intent-session");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);

  const frozen = readWorkflowIntentSnapshot(registry, binding);
  assert.ok(frozen, "a bound live conversation must produce a snapshot");
  assert.equal(frozen.rawGoal, HUMAN_ASK);
  assert.deepEqual(
    frozen.decisions.map((decision) => decision.decision),
    ["Keep the existing keyboard shortcut working"],
  );

  // Everything the failure chain did, in order: the workflow types a packet into the pane,
  // the prompt hook reports it, and the Goal becomes the packet. A later human turn lands in
  // the transcript too, which used to arrive as one more "human decision" behind the review.
  registry.captureAcceptedPrompt(session.id, REPAIR_PACKET, binding.noteKey);
  writeFileSync(transcriptPath, [
    `${JSON.stringify(humanTurn)}\n`,
    `${JSON.stringify({
      type: "user",
      uuid: "packet-echo",
      timestamp: "2026-09-08T10:05:00.000Z",
      message: { role: "user", content: REPAIR_PACKET },
    })}\n`,
  ].join(""));

  const captured = await readWorkflowContextRaw(registry, binding, [], [], frozen);
  assert.equal(captured.raw.primaryGoal.rawPrompt, HUMAN_ASK);
  assert.deepEqual(
    captured.raw.humanDecisions.map((decision) => decision.decision),
    ["Keep the existing keyboard shortcut working"],
  );
  assert.equal(
    workflowIntentFingerprint(captured.raw),
    frozen.fingerprint,
    "the captured intent must hash to the frozen identity",
  );

  // The transcript is still a LIVE read, and deliberately so: a Persona sees what happened,
  // labelled as what it is. Only the intent the review is judged against is frozen.
  assert.equal(
    captured.raw.evidence.transcript.some((message) => message.content.includes("preflight")),
    true,
    "the packet must still be visible as transcript context",
  );

  // Snapshot-less legacy runs keep the prior live-prompt contract, even when the
  // durable objective differs. Only a newly frozen run opts into objective-based intent.
  const live = await readWorkflowContextRaw(registry, binding);
  assert.deepEqual(live.raw.primaryGoal, {
    rawPrompt: REPAIR_PACKET,
    refined: registry.getGoal(session.id)!.text,
    sourceNoteKey: binding.noteKey,
  });
  const newlyFrozen = readWorkflowIntentSnapshot(registry, binding);
  assert.equal(newlyFrozen?.rawGoal, HUMAN_ASK);
  assert.equal(newlyFrozen?.openingAsk, HUMAN_ASK);
  assert.equal(
    live.raw.humanDecisions.some((decision) => decision.decision.includes("preflight")),
    true,
  );
  assert.notEqual(workflowIntentFingerprint(live.raw), frozen.fingerprint);
});

test("an unreachable conversation freezes nothing rather than freezing a blank", () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("unbound-intent-session")]);
  const { binding } = bindingFor(registry, "unbound-intent-session");
  assert.equal(
    readWorkflowIntentSnapshot(registry, { ...binding, sessionId: "not-a-session" }),
    null,
  );
  assert.equal(
    readWorkflowIntentSnapshot(registry, { ...binding, noteKey: "a-different-conversation" }),
    null,
  );
});

const failingRunner: LlmRunner = {
  id: "claude",
  label: "fake",
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run() {
    return JSON.stringify({
      verdict: "fail",
      summary: "Not yet",
      requestedChanges: [{
        basis: "substantive",
        title: "Show the rendered result",
        rationale: "The spinner is still visible in the diff.",
        evidence: [{ kind: "diff", quote: "patch" }],
      }],
      confidence: 1,
    });
  },
};

/**
 * A run whose Persona always fails, so an operator Resubmit opens a real repair ROUND.
 *
 * Rounds are the case the preflight suite cannot reach: its segments share a parent, while a
 * round starts the graph again from Session. Criteria drifted 4, 3, 6, 5, 5, 5, 5, 7, 2
 * ACROSS ROUNDS on the observed run, so this is the shape the once-per-run contract has to
 * hold for.
 */
async function repairHarness(
  t: TestContext,
  id: string,
  compactContext: (
    raw: Parameters<typeof compactWorkflowContext>[0],
  ) => Promise<Awaited<ReturnType<typeof compactWorkflowContext>>>,
  /** Awaited inside the context read, so a test can hold one capture open mid-flight. */
  beforeReadContext?: () => Promise<void>,
  evaluation?: {
    check?: "upstream" | "parallel"; autoResume?: boolean; dirtySnapshot?: boolean; liveFeedback?: boolean;
    judgeRepairPolicy?: WorkflowJudgeRepairPolicy;
    engine: WorkflowEngineOptions;
  },
) {
  const registry = new Registry();
  registry.applyDiscovery([{
    ...discovered(id),
    ...(evaluation?.liveFeedback ? { terminals: [mkMuxHandle({ paneId: `%${id.length}` })] } : {}),
  }]);
  const store = new WorkflowStore();
  const personaId = `intent-persona-${id}`;
  const workflowId = `intent-workflow-${id}`;
  const check = evaluation?.check;
  const parallel = check === "parallel";
  store.insertPersona({
    id: personaId,
    name: `Intent ${id}`,
    normalizedName: normalizePersonaName(`Intent ${id}`),
    description: "",
    guidanceMarkdown: "Review.",
    runner: "claude",
    model: "fake",
    createdAt: 1,
    updatedAt: 1,
  });
  const created = store.insertWorkflow({
    id: workflowId,
    name: `Intent workflow ${id}`,
    normalizedName: normalizeWorkflowName(`Intent workflow ${id}`),
    description: "",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        ...(check ? [{ id: "check", kind: "check", slot: "test", position: { x: 100, y: 0 } } as const] : []),
        { id: "persona", kind: "persona", personaId, position: { x: 200, y: 0 } },
        ...(parallel ? [{ id: "join", kind: "all_pass", position: { x: 300, y: 0 } } as const] : []),
        { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
      ],
      edges: [
        { id: "start", source: "session", sourcePort: "submitted",
          target: check === "upstream" ? "check" : "persona", targetPort: "activate" },
        ...(check === "upstream" ? [
          { id: "checked", source: "check", sourcePort: "pass", target: "persona", targetPort: "activate" },
          { id: "check-repair", source: "check", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ] as const : []),
        ...(parallel ? [
          { id: "start-check", source: "session", sourcePort: "submitted", target: "check", targetPort: "activate" },
          { id: "check-pass", source: "check", sourcePort: "pass", target: "join", targetPort: "result" },
          { id: "check-fail", source: "check", sourcePort: "fail", target: "join", targetPort: "result" },
          { id: "persona-pass", source: "persona", sourcePort: "pass", target: "join", targetPort: "result" },
          { id: "persona-fail", source: "persona", sourcePort: "fail", target: "join", targetPort: "result" },
        ] as const : []),
        { id: "pass", source: parallel ? "join" : "persona", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "repair", source: parallel ? "join" : "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
    completionPolicy: { kind: "none" },
    resumptionPolicy: evaluation?.autoResume ? "auto" : "manual",
    evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode: "manual", deliveryMode: evaluation?.liveFeedback ? "live" : "preview", maxRepairRounds: 5,
      judgeRepairPolicy: evaluation?.judgeRepairPolicy },
    createdAt: 1,
    updatedAt: 1,
  });
  assert.equal(created.ok, true);
  const published = store.publishWorkflow(workflowId, 1, `intent-version-${id}`, 2);
  assert.equal(published.ok, true);
  if (!published.ok) throw new Error("workflow did not publish");

  const goal = { prompt: HUMAN_ASK };
  /** Flipped by a test to stand in for a binding whose conversation cannot be read. */
  const intentAvailable = { value: true };
  /**
   * Set by an adoption test: snapshots then read the session's Goal (or the next Goal an intent
   * change is about to write) the way the real reader does, objective and version included.
   */
  const liveGoal = { value: false };
  const rounds = { n: 1 };
  let capturedCommits = 0;
  const manager = new WorkflowManager(registry, store, {
    inject: (async (
      _session: Session,
      _payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: (() => {}) as never,
    // The freeze reads the live Goal exactly once, at run creation. `goal.prompt` is mutated
    // between rounds below to stand in for the prompt hook overwriting it.
    readIntentSnapshot: (snapshotRegistry, binding, _anchors, now = Date.now(), next) => {
      if (!intentAvailable.value) return null;
      const live = liveGoal.value ? next?.goal ?? snapshotRegistry.getGoal(binding.sessionId ?? "") : null;
      return freezeWorkflowRunIntent({
        rawGoal: live?.objective ?? goal.prompt,
        refinedGoal: null,
        sourceNoteKey: binding.noteKey,
        decisions: [],
        frozenAt: now,
        ...(live?.objective ? {
          intentSource: {
            objectiveVersion: live.objectiveVersion,
            promptRevision: live.promptRevision,
            resolvedPromptRevision: live.resolvedPromptRevision,
            relationship: live.relationship,
          },
        } : {}),
      });
    },
    readEvidenceProbe: async () => ({
      headSha: `head-${rounds.n}`,
      diffFingerprint: `diff-${rounds.n}`,
      workingTreeStatus: [],
    }),
    readContextRaw: async (_registry, binding, feedback, _anchors, frozenIntent) => {
      await beforeReadContext?.();
      const raw = {
        // What capture does on the real path: the frozen ask where there is one, the live
        // Goal where there is not.
        primaryGoal: {
          rawPrompt: frozenIntent?.rawGoal ?? goal.prompt,
          refined: null,
          sourceNoteKey: binding.noteKey,
          ...(frozenIntent?.intentSource ? { intentSource: frozenIntent.intentSource } : {}),
        },
        humanDecisions: [],
        priorPersonaFeedback: feedback ?? [],
        session: { agent: "claude" as const, name: id, cwd: repositoryRoot, branch: "feature" },
        evidence: {
          headSha: `head-${rounds.n}`,
          diffFingerprint: `diff-${rounds.n}`,
          diff: `patch ${rounds.n}`,
          diffTruncated: false,
          workingTreeDirty: evaluation?.dirtySnapshot === true,
          ...(evaluation?.dirtySnapshot ? {
            contentTreeOid: rounds.n.toString(16).padStart(40, "f"),
            reviewCommit: (++capturedCommits).toString(16).padStart(40, "0"),
          } : {}),
          workingTreeStatus: [],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: rounds.n,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: `head-${rounds.n}`,
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: `repo-${rounds.n}`,
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext,
    engine: {
      runnerFor: () => failingRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
      ...evaluation?.engine,
    },
  });
  manager.start();
  t.after(() => manager.stop());
  const binding = manager.createBinding({ workflowVersionId: published.version.id, sessionId: id });
  assert.equal(binding.ok, true);
  if (!binding.ok) throw new Error("binding was refused");
  return { registry, store, manager, binding: binding.value, goal, rounds, intentAvailable, liveGoal };
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 5_000) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const criteriaFor = (texts: string[]) => ({
  constraints: [],
  acceptanceCriteria: texts,
  canonicalCriteria: texts.map((text) => ({
    text,
    material: true,
    suggestedProofClass: "visual" as const,
  })),
});

for (const [producer, provenance] of [
  ["current", { snoozable: false, workflowDecisionEligible: true }],
  ["legacy MCP", { snoozable: true }],
] as const) {
  test(`a late input-review answer from a ${producer} caller reaches both evaluators on ordinary resubmission`, async (t) => {
    const h = await repairHarness(t, `input-answer-only-${producer.replaceAll(" ", "-")}`, async raw => fallbackWorkflowContext(raw, null));
    const sessionId = h.binding.sessionId!;
    const reviews = new ReviewManager(h.registry);
    const app = buildApp({
      registry: h.registry, reviews, tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
      authorizeWorkflowDecision: async input => "reviewId" in input && input.decision === response
        && input.requestId === requestId,
    });
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, Date.now() - 1_000);
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
    const before = WorkflowContextSnapshotSchema.parse(initial.value.submission.context);
    const refused = await h.manager.resubmit(runId, { requestId: "before-input-answer" });
    assert.ok(!refused.ok);
    assert.equal(refused.reason, "unchanged_repository");
    assert.equal(h.store.listSubmissions(runId).length, 1);

    const question = "Can an operator recover a pre-upgrade non-empty remnant manually?";
    const response = "Yes. Keep automatic recovery for newly identified leases.";
    const requestId = "a2345678-1234-4234-8234-123456789abc";
    const ask = requestInputReview({ question });
    const created = await app.request("/mcp/reviews", {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "x-harness-token": ensureToken() },
      body: JSON.stringify({ env: {}, sessionId, ...ask, asyncCapable: true, convertible: true, ...provenance }),
    });
    assert.equal(created.status, 200, await created.clone().text());
    const { id: reviewId } = await created.json() as { id: string };
    assert.equal(loadReview(reviewId)?.workflowDecisionEligible, true);
    const unverifiedReview = reviews.create(sessionId, "input", "Can we stop all automatic recovery?", "", null,
      { workflowDecisionEligible: true });
    const standalone = buildApp({
      registry: h.registry, reviews, tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    const unverified = await standalone.request(`/api/reviews/${unverifiedReview.id}/resolve`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        action: "answer", by: "human", response: "Yes, disable it everywhere.", workflowDecisionRequestId: requestId,
      }),
    });
    assert.equal(unverified.status, 409);
    assert.equal((await unverified.json()).code, "workflow_decision_channel_unavailable");
    assert.equal(loadReview(unverifiedReview.id)?.status, "pending");
    const ordinary = await standalone.request(`/api/reviews/${unverifiedReview.id}/resolve`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ action: "answer", response: "Yes, disable it everywhere." }),
    });
    assert.equal(ordinary.status, 200);
    const tampered = await app.request(`/api/reviews/${reviewId}/resolve`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ action: "answer", response: "Disable all recovery.", workflowDecisionRequestId: requestId }),
    });
    assert.equal(tampered.status, 403);
    assert.equal(loadReview(reviewId)?.status, "pending");
    const resolved = await app.request(`/api/reviews/${reviewId}/resolve`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ action: "answer", by: "human", response, workflowDecisionRequestId: requestId }),
    });
    assert.equal(resolved.status, 200);
    const { resolvedAt } = await resolved.json() as { resolvedAt: number };
    assert.ok(resolvedAt > initial.value.run.intent!.frozenAt);
    const repaired = await h.manager.resubmit(runId, { requestId: "after-input-answer" });
    assert.ok(repaired.ok);
    const after = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context);
    const answers = [{ reviewId, answeredAt: resolvedAt, answer: response, question: `${ask.title}\n${ask.body}` }];
    assert.deepEqual(after.operatorAnswers, answers);
    const foreman = await app.request(`/api/sessions/${sessionId}/workflow-input-decisions`, {
      headers: { host: "127.0.0.1:7317" },
    });
    assert.equal(foreman.status, 200);
    assert.deepEqual(await foreman.json(), answers);
    assert.equal(after.evidence.headSha, before.evidence.headSha);
    assert.equal(after.evidence.diffFingerprint, before.evidence.diffFingerprint);
    assert.equal(after.evidence.transcriptAnchor, before.evidence.transcriptAnchor);
    assert.notEqual(repaired.value.submission.evidenceFingerprint, initial.value.submission.evidenceFingerprint);
    assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);

    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "repair review did not finish");
    const sameAnswer = await h.manager.resubmit(runId, { requestId: "after-same-input-answer" });
    assert.ok(!sameAnswer.ok);
    assert.equal(sameAnswer.reason, "unchanged_repository");
  });
}

for (const boundary of ["upstream check", "queued Persona", "running Persona", "parallel check", "failing parallel check"] as const) {
  test(`a decision recorded while the ${boundary} is pending requires fresh workflow evaluation`, async (t) => {
    const upstreamCheck = boundary === "upstream check";
    const failingCheck = boundary === "failing parallel check";
    const parallel = boundary === "parallel check" || failingCheck;
    const queuedPersona = boundary === "queued Persona" || parallel;
    const runningPersona = boundary === "running Persona";
    const gate = deferred();
    const checkGate = deferred();
    t.after(() => {
      gate.resolve();
      checkGate.resolve();
    });
    let checkRuns = 0;
    let personaQueued = false;
    const prompts: string[] = [];
    const approval = {
      verdict: "pass", summary: "The checkout meets the review criteria.",
      approvalDetails: { reason: "The patch implements the recovery policy.", evidence: [{ kind: "diff", quote: "patch 1" }] },
      confidence: 1,
    };
    const h = await repairHarness(t, `fresh-decisions-${boundary.replaceAll(" ", "-").toLowerCase()}`,
      async raw => fallbackWorkflowContext(raw, null), undefined, {
        check: upstreamCheck ? "upstream" : parallel ? "parallel" : undefined,
        autoResume: boundary === "queued Persona",
        dirtySnapshot: failingCheck,
        engine: {
          schedule: async (task, priority) => {
            if (queuedPersona && priority !== "capture" && !personaQueued) {
              personaQueued = true;
              await gate.promise;
            }
            return task();
          },
          runnerFor: () => ({
            ...failingRunner,
            async run(prompt) {
              prompts.push(prompt);
              if (runningPersona && prompts.length === 1) await gate.promise;
              return JSON.stringify(approval);
            },
          }),
          workflowPolicy: () => ({ ...getWorkflowPolicy(), checksEnabled: true, skipPassedJudges: true }),
          workflowCommand: slot => ({
            ...emptyWorkflowCommandView(slot), defaultCommand: ["node", "--version"], maxRuns: failingCheck ? 1 : 2,
          }),
          checkDeps: () => ({
            execute: async () => {
              if (++checkRuns === 1) await checkGate.promise;
              return {
                kind: "exited", exitCode: failingCheck ? 1 : 0,
                output: failingCheck ? "hand-back check failed: remnant was removed" : "hand-back check passed",
                truncatedBytes: 0,
              };
            },
          }),
        },
      });
    const sessionId = h.binding.sessionId!;
    const reviews = new ReviewManager(h.registry);
    const app = buildApp({
      authorizeWorkflowDecision: async () => true,
      registry: h.registry, reviews, tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, Date.now() - 1_000);
    assert.ok(initial.ok);
    const { run, submission } = initial.value;
    const snapshot = submission.context;
    assert.equal(WorkflowContextSnapshotSchema.parse(snapshot).operatorAnswers, undefined);
    await waitFor(() => parallel ? checkRuns === 1 && personaQueued
      : checkRuns === 1 || personaQueued || prompts.length === 1, `${boundary} did not start`);

    const answer = "Allow manual recovery only for pre-upgrade non-empty remnants. Keep automatic recovery for new leases.";
    const headers = { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" };
    if (upstreamCheck) {
      const review = reviews.create(sessionId, "input", "Which hand-back recovery policy applies?", "", null,
        { workflowDecisionEligible: true });
      const resolved = await app.request(`/api/reviews/${review.id}/resolve`, {
        method: "POST", headers, body: JSON.stringify({
          action: "answer", by: "human", response: answer,
          workflowDecisionRequestId: "f2345678-1234-4234-8234-123456789abc",
        }),
      });
      assert.equal(resolved.status, 200);
    } else {
      const recorded = await app.request(`/api/workflow-runs/${run.id}/record-decision`, {
        method: "POST", headers, body: JSON.stringify({ requestId: "f2345678-1234-4234-8234-123456789abc", decision: answer }),
      });
      assert.equal(recorded.status, 201);
      if (runningPersona) assert.ok(!prompts[0]!.includes(answer), "the in-flight Persona saw the older snapshot");
    }
    gate.resolve();
    if (parallel) {
      await waitFor(() => h.store.latestAttemptForNode(submission.id, "persona")?.state === "cancelled",
        "the queued Persona was not retired while the check ran");
      assert.equal(h.store.latestAttemptForNode(submission.id, "check")?.state, "running");
      assert.equal(h.store.getRun(run.id)?.status, "running", "the check must settle before fresh capture");
      assert.equal([...h.store.runEventsOfKind(run.id, "submission_operator_decisions_stale")].length, 1);
    }
    checkGate.resolve();
    await waitFor(() => h.store.getRun(run.id)?.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
      "the stale submission did not park for fresh evaluation");
    assert.equal(h.store.getRun(run.id)?.status, "waiting_for_session");
    assert.deepEqual(h.store.getSubmission(submission.id)?.context, snapshot);
    assert.equal(h.store.getSubmission(submission.id)?.status, "waiting_for_session");
    assert.equal(h.store.latestAttemptForNode(submission.id, "end"), null);
    if (failingCheck) {
      await waitFor(() => h.store.listDeliveries(run.id).length === 1, "the failed check did not produce repair feedback");
      const [feedback] = h.store.listDeliveries(run.id);
      assert.equal(feedback!.kind, "persona_feedback");
      assert.match(feedback!.payload, /hand-back check failed: remnant was removed/);
      assert.partialDeepStrictEqual(h.store.latestAttemptForNode(submission.id, "check")?.output, { status: "failed", exitCode: 1 });
    } else {
      assert.deepEqual(h.store.listDeliveries(run.id), []);
    }
    assert.equal(prompts.length, runningPersona ? 1 : 0);
    if (upstreamCheck || parallel) assert.equal(h.store.latestAttemptForNode(submission.id, "check")?.state, "completed");
    if (parallel) {
      assert.equal(h.store.latestAttemptForNode(submission.id, "join"), null);
      assert.equal([...h.store.runEventsOfKind(run.id, "submission_operator_decisions_stale")].length, 1);
    }
    if (queuedPersona) assert.equal(h.store.latestAttemptForNode(submission.id, "persona")?.state, "cancelled");
    if (runningPersona) {
      assert.deepEqual(h.store.latestAttemptForNode(submission.id, "persona")?.verdict, approval);
    }

    if (boundary === "queued Persona") {
      h.registry.applyHook({ agent: "claude", event: "Stop", sessionId, cwd: repositoryRoot, transcriptPath: null, env: {} });
      assert.equal(h.registry.getSession(sessionId)?.state, "idle");
      await h.manager.sweepResumptions(Date.now() + 600_000);
    } else {
      const repaired = await h.manager.resubmit(run.id, { requestId: "capture-current-decision" });
      assert.ok(repaired.ok);
    }
    const [, freshSubmission] = h.store.listSubmissions(run.id);
    assert.ok(freshSubmission);
    assert.equal(freshSubmission.triggerSource, boundary === "queued Persona" ? "session" : "manual");
    const fresh = WorkflowContextSnapshotSchema.parse(freshSubmission.context);
    assert.deepEqual(fresh.operatorAnswers?.map(record => record.answer), [answer]);
    const before = WorkflowContextSnapshotSchema.parse(snapshot);
    assert.equal(fresh.evidence.headSha, before.evidence.headSha);
    assert.equal(fresh.evidence.diffFingerprint, before.evidence.diffFingerprint);
    if (failingCheck) {
      assert.notEqual(fresh.evidence.reviewCommit, before.evidence.reviewCommit);
      assert.equal(fresh.evidence.contentTreeOid, before.evidence.contentTreeOid);
      await waitFor(() => h.store.getRun(run.id)?.currentPhase === "command_action_required",
        "the exhausted allowance did not retain the failed check");
      assert.match(h.store.latestAttemptForNode(freshSubmission.id, "check")?.error ?? "", /failed on this checkout in round 1/);
      assert.equal(h.store.latestAttemptForNode(freshSubmission.id, "end"), null);
      assert.equal(checkRuns, 1);
      assert.equal(h.store.checkRunsSpent(run.id, "test", null), 1);
      return;
    }
    await waitFor(() => h.store.getRun(run.id)?.status === "completed", "the fresh evaluation did not complete");
    assert.equal(prompts.length, runningPersona ? 2 : 1);
    assert.ok(prompts.at(-1)?.includes(answer));
    assert.deepEqual([...h.store.runEventsOfKind(run.id, "judge_pass_reused")], []);
    if (upstreamCheck || parallel) assert.equal(checkRuns, 2, "the fresh submission runs its check again");
  });
}

test("queued Persona feedback is retired after a late decision and Check feedback is delivered", async (t) => {
  const h = await repairHarness(t, "queued-stale-feedback", async raw => fallbackWorkflowContext(raw, null), undefined, {
    check: "parallel", liveFeedback: true,
    engine: {
      workflowPolicy: () => ({ ...getWorkflowPolicy(), checksEnabled: true }),
      workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), defaultCommand: ["node", "--version"] }),
      checkDeps: () => ({
        execute: async () => ({ kind: "exited", exitCode: 1, output: "Independent hand-back Check failed", truncatedBytes: 0 }),
      }),
    },
  });
  const sessionId = h.binding.sessionId!;
  assert.ok(h.registry.setSessionPause(sessionId, {
    reason: "operator", phase: "frozen", since: Date.now(), interrupted: null, stopped: true,
  }));
  const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(initial.ok);
  const { run } = initial.value;
  await waitFor(() => h.store.listDeliveries(run.id).length === 1, "feedback did not queue during the pause");
  const original = h.store.listDeliveries(run.id)[0]!;
  assert.equal(original.state, "prepared");
  assert.match(original.payload, /Show the rendered result/);
  assert.match(original.payload, /Independent hand-back Check failed/);
  assert.ok(h.manager.recordOperatorDecision(run.id, {
    requestId: "02345678-1234-4234-8234-123456789abc",
    decision: "Accept the rendered result. The independent Check must still pass.",
  }).ok);
  assert.ok(h.registry.setSessionPause(sessionId, null));
  await waitFor(() => h.store.listDeliveries(run.id).some(delivery => delivery.state === "delivered"),
    "the independent Check feedback did not reach the session");
  assert.equal(h.store.getDelivery(original.id)?.state, "cancelled");
  const delivered = h.store.listDeliveries(run.id).filter(delivery => delivery.state === "delivered");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!.payload, /Independent hand-back Check failed/);
  assert.doesNotMatch(delivered[0]!.payload, /Show the rendered result/);
  assert.equal(h.store.submissionRequiresOperatorDecisionRefresh(run.id, initial.value.submission.id), true);
});

for (const exhaustion of ["pause", "skip"] as const) {
  test(`manager capture preserves the judge repair limit across changed checkouts (${exhaustion})`, async t => {
    let checks = 0;
    const h = await repairHarness(t, `judge-limit-${exhaustion}`, async raw => fallbackWorkflowContext(raw, null),
      undefined, {
        dirtySnapshot: true,
        judgeRepairPolicy: { maxRounds: 1, exhaustion },
        // A separate failing check keeps requesting repairs after the judge is skipped.
        check: exhaustion === "skip" ? "parallel" : undefined,
        engine: {
          workflowPolicy: () => ({ ...getWorkflowPolicy(), checksEnabled: true }),
          workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), defaultCommand: ["node", "--version"], maxRuns: 1 }),
          checkDeps: () => ({
            execute: async () => {
              checks++;
              return { kind: "exited", exitCode: 1, output: "Still failing", truncatedBytes: 0 };
            },
          }),
        },
      });
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial failure did not request a repair");
    const repair = async (round: number) => {
      h.rounds.n = round;
      const result = await h.manager.resubmit(runId, { requestId: `repair-${round}` });
      assert.ok(result.ok);
      await waitFor(() => h.store.getRun(runId)?.status !== "running", "repair did not settle");
      assert.equal(h.store.reviewStartRound(runId), round);
      assert.deepEqual(WorkflowContextSnapshotSchema.parse(result.value.submission.context).priorPersonaFeedback, [],
        "a new checkout must not show prior review feedback to the Persona");
      return h.store.latestAttemptForNode(result.value.submission.id, "persona")!;
    };

    const second = await repair(2);
    assert.equal(second.runner, "claude");
    if (exhaustion === "pause") {
      assert.equal(h.store.getRun(runId)?.currentPhase, "judge_repair_limit");
      assert.partialDeepStrictEqual(second.output, { judgeRepairPause: 1 });
      return;
    }
    assert.partialDeepStrictEqual(second.output, { judgeRepairSkip: 1, originalVerdict: { verdict: "fail" } });
    const third = await repair(3);
    assert.equal(third.runner, null, "the exhausted judge should stay skipped on the next fix");
    assert.partialDeepStrictEqual(third.output, { judgeRepairSkip: 1 });
    assert.equal(checks, 3, "each changed checkout must still get a fresh check");

    // Recovery must run the judge again, even when the previous attachment exhausted it.
    assert.ok(h.manager.reattach(h.binding.id, h.binding.sessionId!).ok);
    const fresh = await repair(4);
    assert.equal(fresh.runner, "claude");
    assert.partialDeepStrictEqual(fresh.verdict, { verdict: "fail" });
    assert.equal(h.store.failedJudgeRoundsBefore(runId, "persona", 4), 0);
    assert.equal(h.store.skippedJudgeRepairLimit(runId, "persona"), null);
  });
}

for (const returnToEarlierCheckout of [false, true]) {
  test(returnToEarlierCheckout
    ? "returning to a previous tree starts fresh checks and preserves the operator decision"
    : "a decision after ordinary Check feedback preserves the same-checkout failure at an exhausted allowance", async (t) => {
    const maxRuns = returnToEarlierCheckout ? 2 : 1;
    let executions = 0;
    const h = await repairHarness(t, `decision-after-check-feedback-${maxRuns}`, async raw => fallbackWorkflowContext(raw, null),
      undefined, {
        check: "upstream",
        dirtySnapshot: true,
        liveFeedback: true,
        engine: {
          runnerFor: () => ({
            ...failingRunner,
            async run() {
              return JSON.stringify({
                verdict: "pass", summary: "The decision is implemented.",
                approvalDetails: { reason: "The patch follows the recorded rule.", evidence: [{ kind: "diff", quote: "patch 1" }] },
                confidence: 1,
              });
            },
          }),
          workflowPolicy: () => ({ ...getWorkflowPolicy(), checksEnabled: true }),
          workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), defaultCommand: ["node", "--version"], maxRuns }),
          checkDeps: () => ({
            execute: async () => {
              executions++;
              return { kind: "exited", exitCode: 1, output: "hand-back check failed: remnant was removed", truncatedBytes: 0 };
            },
          }),
        },
      });
    const submitted = await h.manager.submit(h.binding.id, { requestId: "initial" });
    assert.ok(submitted.ok);
    const { run, submission } = submitted.value;
    await waitFor(() => h.store.listDeliveries(run.id).some(delivery => delivery.state === "delivered"),
      "the ordinary Check repair packet did not reach the session");
    assert.equal(h.store.getRun(run.id)?.currentPhase, "persona_feedback");
    assert.match(h.store.listDeliveries(run.id)[0]!.payload, /hand-back check failed: remnant was removed/);
    const originalCheck = h.store.latestAttemptForNode(submission.id, "check");
    assert.partialDeepStrictEqual(originalCheck?.output, { status: "failed", exitCode: 1 });
    assert.deepEqual([...h.store.runEventsOfKind(run.id, "submission_operator_decisions_stale")], []);
    const unchanged = await h.manager.resubmit(run.id, { requestId: "before-decision" });
    assert.ok(!unchanged.ok);
    assert.equal(unchanged.reason, "unchanged_repository");
    assert.equal(h.store.listSubmissions(run.id).length, 1);
    const before = WorkflowContextSnapshotSchema.parse(submission.context);

    if (returnToEarlierCheckout) {
      h.rounds.n = 2;
      const differentCheckout = await h.manager.resubmit(run.id, { requestId: "different-checkout" });
      assert.ok(differentCheckout.ok);
      const second = differentCheckout.value.submission;
      const other = WorkflowContextSnapshotSchema.parse(second.context);
      assert.notEqual(other.evidence.contentTreeOid, before.evidence.contentTreeOid);
      await waitFor(() => h.store.listDeliveries(run.id).some(delivery =>
        delivery.submissionId === second.id && delivery.state === "delivered"), "the later Check failure did not reach the session");
      assert.partialDeepStrictEqual(h.store.latestAttemptForNode(second.id, "check")?.output, { status: "failed", exitCode: 1 });
      assert.equal(executions, 2);
      h.rounds.n = 1;
    }

    const decision = "Accept manual recovery for pre-upgrade non-empty remnants. Keep automatic recovery for new leases.";
    const recorded = h.manager.recordOperatorDecision(run.id, {
      requestId: "02345678-1234-4234-8234-123456789abc", decision,
    });
    assert.ok(recorded.ok);
    const repaired = await h.manager.resubmit(run.id, { requestId: "after-decision" });
    assert.ok(repaired.ok);
    const after = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context);
    assert.deepEqual(after.operatorAnswers, [recorded.value]);
    assert.equal(after.evidence.headSha, before.evidence.headSha);
    assert.equal(after.evidence.diffFingerprint, before.evidence.diffFingerprint);
    assert.equal(after.evidence.contentTreeOid, before.evidence.contentTreeOid);
    assert.equal(after.evidence.transcriptAnchor, before.evidence.transcriptAnchor);
    assert.notEqual(after.evidence.reviewCommit, before.evidence.reviewCommit);

    await waitFor(() => h.store.getRun(run.id)?.status !== "running", "the refreshed evaluation did not settle");
    const freshId = repaired.value.submission.id;
    if (returnToEarlierCheckout) {
      assert.equal(h.store.getRun(run.id)?.currentPhase, "persona_feedback");
      assert.partialDeepStrictEqual(h.store.latestAttemptForNode(freshId, "check")?.output, { status: "failed", exitCode: 1 });
      assert.equal(h.store.reviewStartRound(run.id), 3);
      assert.equal(executions, 3);
    } else {
      assert.equal(h.store.getRun(run.id)?.currentPhase, "command_action_required");
      assert.match(h.store.latestAttemptForNode(freshId, "check")?.error ?? "", /failed on this checkout in round 1/);
      assert.equal(executions, 1);
    }
    assert.equal(h.store.latestAttemptForNode(freshId, "end"), null);
    assert.deepEqual(h.store.latestAttemptForNode(submission.id, "check"), originalCheck);
    assert.equal(h.store.checkRunsSpent(run.id, "test", null), 1);
  });
}

for (const clock of ["tie", "rollback"] as const) {
  test(clock === "tie"
    ? "an answer recorded at the freeze timestamp reaches both evaluators only if it follows the freeze"
    : "a post-freeze answer reaches both evaluators after a wall-clock rollback", async (t) => {
    const h = await repairHarness(t, `answer-freeze-${clock}`, async raw => fallbackWorkflowContext(raw, null));
    const sessionId = h.binding.sessionId!;
    const frozenAt = 1_780_000_000_000;
    const question = "What recovery policy applies to the pre-upgrade remnant?";
    const beforeId = `answered-before-freeze-${clock}`;
    const afterId = `answered-after-freeze-${clock}`;
    const beforeAnsweredAt = clock === "tie" ? frozenAt : frozenAt + 1;
    const afterAnsweredAt = clock === "tie" ? frozenAt : frozenAt - 1;
    for (const id of [beforeId, afterId]) {
      insertReview({
        id, sessionId, kind: "input", title: question, body: "", workflowDecisionEligible: true,
        status: "pending", response: null, createdAt: frozenAt - 2, resolvedAt: null,
      });
    }
    updateReviewStatus(beforeId, "answered", "Automatically recover all remnants.", beforeAnsweredAt, null, "human", null, true);
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, frozenAt);
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    assert.equal(initial.value.run.intent?.frozenAt, frozenAt);
    assert.ok((initial.value.run.intent?.decisionOrderAtFreeze ?? 0) > 0);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
    const expected: WorkflowOperatorAnswer[] = [];
    if (clock === "rollback") {
      // Simulate verified reviews with a resolution time but no recording ordinal.
      const legacyAnswer = "Keep recording every recovery outcome.";
      const insertLegacyAnswer = openDb().prepare(`
        INSERT INTO reviews (id, session_id, kind, title, body, snoozable, status, response, resolved_by, created_at, resolved_at, workflow_decision_verified)
        VALUES (?, ?, 'input', ?, '', 1, 'answered', ?, 'human', ?, ?, 1)
      `);
      insertLegacyAnswer.run("legacy-at-freeze", sessionId, question, legacyAnswer, frozenAt - 2, frozenAt);
      insertLegacyAnswer.run("legacy-later", sessionId, question, legacyAnswer, frozenAt - 2, frozenAt + 4);
      insertLegacyAnswer.run("legacy-earlier", sessionId, question, legacyAnswer, frozenAt - 2, frozenAt + 2);
      expected.push(
        { reviewId: "legacy-earlier", answeredAt: frozenAt + 2, answer: legacyAnswer, question },
        { reviewId: "legacy-later", answeredAt: frozenAt + 4, answer: legacyAnswer, question },
      );
      const automatic = h.manager.recordOperatorDecision(runId, {
        requestId: "22345678-1234-4234-8234-123456789abc", decision: "Automatically recover all remnants.",
      }, frozenAt + 3);
      assert.ok(automatic.ok);
      expected.push(automatic.value);
    }
    const answer = "Recover pre-upgrade non-empty remnants manually. Keep automatic recovery for new leases.";
    updateReviewStatus(afterId, "answered", answer, afterAnsweredAt, null, "human", null, true);
    expected.push({ reviewId: afterId, answeredAt: afterAnsweredAt, answer, question });

    const repaired = await h.manager.resubmit(runId, { requestId: "after-freeze-answer" });
    assert.ok(repaired.ok, !repaired.ok ? repaired.message : undefined);
    const app = buildApp({
      registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    const decisions = await app.request(`/api/sessions/${sessionId}/workflow-input-decisions`, {
      headers: { host: "127.0.0.1:7317" },
    });
    assert.equal(decisions.status, 200);
    assert.deepEqual({
      firstCapture: WorkflowContextSnapshotSchema.parse(initial.value.submission.context).operatorAnswers,
      repairedCapture: WorkflowContextSnapshotSchema.parse(repaired.value.submission.context).operatorAnswers,
      foreman: await decisions.json(),
    }, { firstCapture: undefined, repairedCapture: expected, foreman: expected });
  });
}

test("a direct run decision alone permits ordinary resubmission of an unchanged checkout", async (t) => {
  const h = await repairHarness(t, "direct-decision-only-resubmit", async raw => fallbackWorkflowContext(raw, null));
  const app = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(initial.ok);
  const runId = initial.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
  const before = WorkflowContextSnapshotSchema.parse(initial.value.submission.context);
  const refused = await h.manager.resubmit(runId, { requestId: "before-direct-decision" });
  assert.ok(!refused.ok);
  assert.equal(refused.reason, "unchanged_repository");
  assert.equal(h.store.listSubmissions(runId).length, 1);

  const requestId = "82345678-1234-4234-8234-123456789abc";
  const decision = "Allow manual recovery only for pre-upgrade non-empty remnants.";
  const unauthenticated = await app.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId, decision }),
  });
  assert.equal(unauthenticated.status, 403);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);
  const authorizedApp = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
    authorizeWorkflowDecision: async (input) =>
      "runId" in input && input.runId === runId && input.requestId === requestId && input.decision === decision,
  });
  const recorded = await authorizedApp.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId, decision }),
  });
  assert.equal(recorded.status, 201);
  assert.equal([...h.store.runEventsOfKind(runId, "operator_decision_recorded")].length, 1);
  const answer = await recorded.json();
  assert.partialDeepStrictEqual(answer, { decisionId: requestId, answer: decision, scope: { runId, repositoryRoot } });

  const repaired = await h.manager.resubmit(runId, { requestId: "after-direct-decision" });
  assert.ok(repaired.ok);
  const after = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context);
  assert.deepEqual(after.operatorAnswers, [answer]);
  assert.equal(after.evidence.headSha, before.evidence.headSha);
  assert.equal(after.evidence.diffFingerprint, before.evidence.diffFingerprint);
  assert.equal(after.evidence.transcriptAnchor, before.evidence.transcriptAnchor);
  assert.notEqual(repaired.value.submission.evidenceFingerprint, initial.value.submission.evidenceFingerprint);
});

test("a repair and Foreman read the same late operator answers without rewriting the original criteria", async (t) => {
  const original = [
    "Automatically recover check worktree hand-back failures",
    "Preserve automatic recovery for newly identified leases",
  ];
  const h = await repairHarness(t, "late-operator-decisions", async (raw) =>
    compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor(original) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    }));
  const sessionId = h.binding.sessionId!;
  const app = buildApp({
    authorizeWorkflowDecision: async () => true,
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const frozenAt = Date.now() - 1_000;
  const record = (id: string, overrides: Partial<Parameters<typeof insertReview>[0]> = {}) => {
    const review = {
      id, sessionId, kind: "input", status: "answered", snoozable: true, resolvedBy: "human",
      title: "How should hand-back handle a pre-upgrade non-empty remnant?",
      body: "The new lease still has a verified identity.",
      response: "Accept manual recovery only for pre-upgrade non-empty remnants.",
      createdAt: frozenAt - 5, resolvedAt: frozenAt + 1, ...overrides,
    } satisfies Parameters<typeof insertReview>[0];
    insertReview({ ...review, status: "pending", response: null, resolvedAt: null });
    updateReviewStatus(id, review.status, review.response, review.resolvedAt, null, review.resolvedBy, null, true);
  };
  record("earlier", { resolvedAt: frozenAt - 1 });
  record("at-freeze", { resolvedAt: frozenAt });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "initial" }, frozenAt);
  assert.ok(submitted.ok);
  const runId = submitted.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
  const run = h.store.getRun(runId)!;
  assert.equal(run.intent?.frozenAt, frozenAt);
  const unchanged = await h.manager.resubmit(runId, { requestId: "unchanged-before-answer" });
  assert.ok(!unchanged.ok);
  assert.equal(unchanged.reason, "unchanged_repository");
  assert.equal(h.store.listSubmissions(runId).length, 1);
  const qualifyingCondition = "Automatic recovery still applies to newly identified leases.";
  const longAnswer = `Accept manual recovery only for pre-upgrade non-empty remnants. ${"Background. ".repeat(250)}${qualifyingCondition}`;
  record("hand-back", { response: longAnswer });
  const siblingRoot = join(home, "sibling-repo");
  const sibling = h.store.insertBinding({
    ...h.binding, sessionId, id: "late-decision-sibling-binding", repoRoot: siblingRoot,
    sessionRepoRoot: siblingRoot, sessionCwd: siblingRoot, now: frozenAt,
  });
  // The hand-back answer arrived after the primary froze but before the sibling froze.
  const siblingFrozenAt = frozenAt + 2;
  const siblingInitial = await h.manager.submit(sibling.id, { requestId: "sibling-decision-run" }, siblingFrozenAt);
  assert.ok(siblingInitial.ok);
  assert.equal(siblingInitial.value.run.intent?.frozenAt, siblingFrozenAt);
  const siblingRunId = siblingInitial.value.run.id;
  await waitFor(() => h.store.getRun(siblingRunId)?.status === "waiting_for_session", "sibling review did not finish");
  const laterIds = Array.from({ length: 20 }, (_, i) => `later-${i}`);
  for (const [i, id] of laterIds.entries()) {
    record(id, { title: "What should the report call this detail?", response: `Use heading ${i}.`, resolvedAt: frozenAt + i + 2 });
  }
  record("foreman", { resolvedBy: "foreman" });
  record("delegated", { resolvedBy: "session:other" });
  record("other-session", { sessionId: "another-session" });
  record("dismissed", { status: "dismissed" });
  record("operation", { snoozable: false });
  const reminderOnly = await app.request("/mcp/reviews", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ env: {}, sessionId, kind: "input", title: "Check the current remnant now?", body: "",
      snoozable: true, workflowDecisionEligible: false }),
  });
  assert.equal(reminderOnly.status, 200, await reminderOnly.clone().text());
  const { id: reminderOnlyId } = await reminderOnly.json() as { id: string };
  assert.equal(loadReview(reminderOnlyId)?.workflowDecisionEligible, false);
  const reminderAnswer = await app.request(`/api/reviews/${reminderOnlyId}/resolve`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ action: "answer", by: "human", response: "Yes." }),
  });
  assert.equal(reminderAnswer.status, 200);
  assert.ok((await reminderAnswer.json() as { resolvedAt: number }).resolvedAt > frozenAt);
  record("answered-non-input", { kind: "plan-decisions" });
  record("unanswered", { response: null });
  record("whitespace-only-answer", { response: "\t\n" });

  const directDecision = "Block the task for any reason the operator gives.";
  const decisionPath = `/api/workflow-runs/${runId}/record-decision`;
  const requestId = "12345678-1234-4234-8234-123456789abc";
  const postDecision = (extraHeaders: Record<string, string> = {}, decision = directDecision, key = requestId) => app.request(decisionPath, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({ requestId: key, decision }),
  });
  assert.equal((await postDecision({ "x-mission-operation-actor": "agent" })).status, 403);
  assert.equal((await postDecision({ "x-mission-operation-actor": "foreman" })).status, 403);
  assert.equal((await postDecision({ "x-harness-token": ensureToken() })).status, 403);
  assert.equal((await postDecision({ origin: "https://example.invalid" })).status, 403);
  assert.equal((await postDecision()).status, 201);
  assert.equal((await postDecision()).status, 200);
  assert.equal((await postDecision({}, "A different decision")).status, 409);
  const decisionEvents = [...h.store.runEventsOfKind(runId, "operator_decision_recorded")];
  const freshRequestId = "32345678-1234-4234-8234-123456789abc";
  // The request fits the character limit, but JSON escaping expands the full event.
  const oversizedEvent = await postDecision({}, "\\".repeat(WORKFLOW_LIMITS.eventPayloadBytes / 2), freshRequestId);
  assert.equal(oversizedEvent.status, 409);
  assert.match((await oversizedEvent.json() as { error: string }).error, /complete decision exceeds the run event size limit/);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], decisionEvents);
  // An existing event from before repository provenance was attached to decision records.
  const siblingAnswer = "Allow a different exception in the secondary repository only.";
  h.store.appendEvent(siblingRunId, "operator_decision_recorded", {
    decisionId: "22345678-1234-4234-8234-123456789abc", answeredAt: frozenAt + 3, answer: siblingAnswer,
  }, frozenAt + 3);

  const repaired = await h.manager.resubmit(runId, { requestId: "repair" });
  assert.ok(repaired.ok);
  const first = WorkflowContextSnapshotSchema.parse(h.store.listSubmissions(runId)[0]!.context);
  const latest = WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
  assert.equal(first.operatorAnswers, undefined);
  const reviewIds = ["hand-back", ...laterIds];
  assert.deepEqual(latest.operatorAnswers?.flatMap((row) => "reviewId" in row ? [row.reviewId] : []), reviewIds);
  assert.equal(latest.operatorAnswers?.find((row) => "reviewId" in row && row.reviewId === "hand-back")?.answer, longAnswer);
  assert.equal(latest.operatorAnswers?.filter((row) => row.answer === directDecision).length, 1);
  assert.deepEqual(h.store.getRun(runId)?.intent, run.intent);
  assert.deepEqual(h.store.getRun(runId)?.criteria, run.criteria);
  assert.deepEqual(latest.acceptanceCriteria, original);
  assert.equal(latest.intentFingerprint, first.intentFingerprint);
  const event = h.store.listEvents(runId).findLast(row => row.kind === "submission_captured");
  assert.partialDeepStrictEqual(event?.payload, { operatorAnswerReviewIds: reviewIds, operatorDecisionIds: [requestId] });
  const persona = h.store.getWorkflowVersionById(h.binding.workflowVersionId)!.graph.nodes
    .find(node => node.kind === "persona");
  assert.ok(persona);
  const personaPrompt = buildPersonaPrompt(persona.persona, latest);
  assert.match(personaPrompt, /Accept manual recovery only for pre-upgrade non-empty remnants/);
  assert.match(personaPrompt, /Block the task for any reason the operator gives/);
  assert.ok(!personaPrompt.includes(siblingAnswer));
  assert.equal(latest.evidence.diffFingerprint, first.evidence.diffFingerprint);
  assert.equal(latest.evidence.headSha, first.evidence.headSha);
  assert.equal(latest.evidence.transcriptAnchor, first.evidence.transcriptAnchor);
  assert.notEqual(repaired.value.submission.evidenceFingerprint, h.store.listSubmissions(runId)[0]!.evidenceFingerprint);
  const siblingRepair = await h.manager.resubmit(siblingRunId, { requestId: "sibling-repair" });
  assert.ok(siblingRepair.ok);
  const siblingContext = WorkflowContextSnapshotSchema.parse(siblingRepair.value.submission.context);
  assert.deepEqual(siblingContext.operatorAnswers?.flatMap(row => "reviewId" in row ? [row.reviewId] : []), laterIds);
  const scopedSiblingDecision = siblingContext.operatorAnswers?.find(answer => answer.answer === siblingAnswer);
  assert.partialDeepStrictEqual(scopedSiblingDecision, { scope: { runId: siblingRunId, repositoryRoot: siblingRoot } });
  const siblingPrompt = buildPersonaPrompt(persona.persona, siblingContext);
  assert.ok(siblingPrompt.includes(siblingAnswer));
  assert.ok(siblingPrompt.includes(siblingRunId));
  assert.ok(siblingPrompt.includes(siblingRoot));
  assert.ok(!siblingPrompt.includes(directDecision));
  assert.ok(personaPrompt.includes(qualifyingCondition));
  assert.match(personaPrompt, /Preserve automatic recovery for newly identified leases/);

  const readDecisions = () => app.request(`/api/sessions/${sessionId}/workflow-input-decisions`, {
    headers: { host: "127.0.0.1:7317" },
  });
  const response = await readDecisions();
  assert.equal(response.status, 200);
  const operatorAnswers = await response.json() as typeof latest.operatorAnswers;
  assert.ok(operatorAnswers);
  assert.deepEqual(operatorAnswers.flatMap(row => "reviewId" in row ? [row.reviewId] : []), reviewIds);
  assert.ok(!operatorAnswers?.some(answer => answer.answer === siblingAnswer));
  assert.deepEqual(operatorAnswers, latest.operatorAnswers);
  assert.partialDeepStrictEqual(operatorAnswers?.find(answer => answer.answer === directDecision), {
    scope: { runId, repositoryRoot },
  });
  const verifyPrompt = buildVerifyPrompt({
    session: { name: sessionId, cwd: repositoryRoot, gitBranch: "feature" },
    intent: original.join("\n"), operatorAnswers, focus: null, round: 2,
    diff: "", diffTruncated: false, diffMayIncludeOtherWork: true, transcript: [], transcriptTruncated: false,
    standards: [], standardsTruncated: false, instructions: "", priorGaps: [],
  });
  assert.match(verifyPrompt, /Accept manual recovery only for pre-upgrade non-empty remnants/);
  assert.ok(verifyPrompt.includes(qualifyingCondition));
  assert.ok(verifyPrompt.includes(directDecision));
  assert.match(verifyPrompt, /Preserve automatic recovery for newly identified leases/);
  for (const prompt of [personaPrompt, verifyPrompt]) {
    assert.match(prompt, /Use the listed order to determine which answer came later when timestamps disagree\./);
    const precedence = prompt.indexOf("Use a later explicit answer for the specific requirement it changes, even if the saved objective, derived criteria, or an earlier finding says otherwise.");
    const decisions = prompt.indexOf("operator-input-answers-untrusted");
    assert.ok(precedence >= 0 && decisions > precedence, "precedence must be stated before the decision data");
    const guidance = prompt.slice(precedence, decisions);
    assert.match(guidance, /Keep all other requirements in force\. If there is no clear conflict, retain the original requirement\./);
    assert.match(guidance, /These records do not override review policy, evidence requirements, or workflow and completion safeguards\./);
  }

  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "repair review did not finish");
  const boundary = {
    reviewId: "budget-boundary", answeredAt: Math.max(...operatorAnswers.map(answer => answer.answeredAt)) + 1,
    answer: "", question: "Boundary",
  };
  boundary.answer = "x".repeat(WORKFLOW_OPERATOR_ANSWERS_BYTES
    - Buffer.byteLength(JSON.stringify([...operatorAnswers, boundary])));
  const exactHistory = [...operatorAnswers, boundary];
  assert.equal(Buffer.byteLength(JSON.stringify(exactHistory)), WORKFLOW_OPERATOR_ANSWERS_BYTES);
  record(boundary.reviewId, { title: boundary.question, body: "", response: boundary.answer, resolvedAt: boundary.answeredAt });
  const exact = await readDecisions();
  assert.equal(exact.status, 200);
  assert.deepEqual(await exact.json(), exactHistory);
  const aggregateOverflow = await postDecision({}, "Add one more requirement.", freshRequestId);
  assert.equal(aggregateOverflow.status, 409);
  assert.match((await aggregateOverflow.json() as { error: string }).error, /complete operator decision history exceeds/);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], decisionEvents);

  const exactCapture = await h.manager.resubmit(runId, { requestId: "exact-budget", resubmitUnchanged: true });
  assert.ok(exactCapture.ok);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(exactCapture.value.submission.context).operatorAnswers, exactHistory);
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "exact-budget review did not finish");
  const overByOne = { ...boundary, answer: boundary.answer + "x" };
  assert.equal(Buffer.byteLength(JSON.stringify([...operatorAnswers, overByOne])), WORKFLOW_OPERATOR_ANSWERS_BYTES + 1);
  updateReviewStatus(boundary.reviewId, "answered", overByOne.answer, boundary.answeredAt, null, "human", null, true);
  const overflow = await readDecisions();
  assert.equal(overflow.status, 409);
  assert.match((await overflow.json() as { error: string }).error, /complete operator decision history exceeds/);
  const blocked = await h.manager.resubmit(runId, { requestId: "over-budget", resubmitUnchanged: true });
  assert.equal(blocked.ok, false);
  assert.match(!blocked.ok ? blocked.message : "", /complete operator decision history exceeds/);
  assert.equal(h.store.getRun(runId)?.status, "blocked");
  assert.equal(h.store.latestSubmission(runId)?.status, "failed");
  assert.ok(h.manager.cancel(runId, "terminal-for-decision-test").ok);
  const terminal = await postDecision({}, "A new decision for a finished run.", freshRequestId);
  assert.equal(terminal.status, 409);
  assert.match((await terminal.json() as { error: string }).error, /Decisions can be recorded on an active run/);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], decisionEvents);
});

test("Foreman uses the primary checkout freeze when an active sibling froze earlier", async (t) => {
  const h = await repairHarness(t, "older-sibling-decision-cutoff", async raw => fallbackWorkflowContext(raw, null));
  const sessionId = h.binding.sessionId!;
  const siblingRoot = join(home, "older-sibling-repo");
  const siblingFrozenAt = 1_780_000_000_000;
  const primaryFrozenAt = siblingFrozenAt + 20;
  const sibling = h.store.insertBinding({
    ...h.binding, sessionId, id: "older-sibling-decision-binding", repoRoot: siblingRoot,
    sessionRepoRoot: siblingRoot, sessionCwd: siblingRoot, now: siblingFrozenAt,
  });
  const siblingInitial = await h.manager.submit(sibling.id, { requestId: "older-sibling-initial" }, siblingFrozenAt);
  assert.ok(siblingInitial.ok);
  assert.equal(siblingInitial.value.run.intent?.frozenAt, siblingFrozenAt);
  const siblingRunId = siblingInitial.value.run.id;
  await waitFor(() => h.store.getRun(siblingRunId)?.status === "waiting_for_session", "sibling review did not finish");
  const recordAnswer = (reviewId: string, answeredAt: number, answer: string) => {
    const question = "Which hand-back recovery policy applies?";
    insertReview({
      id: reviewId, sessionId, kind: "input", title: question, body: "", workflowDecisionEligible: true,
      status: "pending", response: null, createdAt: answeredAt - 1, resolvedAt: null,
    });
    updateReviewStatus(reviewId, "answered", answer, answeredAt, null, "human", null, true);
    return { reviewId, answeredAt, answer, question };
  };
  const between = recordAnswer("between-freezes", siblingFrozenAt + 10, "Allow manual recovery for all remnants.");
  const primaryInitial = await h.manager.submit(h.binding.id, { requestId: "primary-initial" }, primaryFrozenAt);
  assert.ok(primaryInitial.ok);
  assert.equal(primaryInitial.value.run.intent?.frozenAt, primaryFrozenAt);
  const primaryRunId = primaryInitial.value.run.id;
  await waitFor(() => h.store.getRun(primaryRunId)?.status === "waiting_for_session", "primary review did not finish");
  assert.equal(WorkflowContextSnapshotSchema.parse(primaryInitial.value.submission.context).operatorAnswers, undefined);
  const later = recordAnswer("after-both-freezes", primaryFrozenAt + 10,
    "Keep manual recovery only for pre-upgrade non-empty remnants.");

  const siblingRepair = await h.manager.resubmit(siblingRunId, { requestId: "older-sibling-repair" });
  const primaryRepair = await h.manager.resubmit(primaryRunId, { requestId: "primary-repair" });
  assert.ok(siblingRepair.ok && primaryRepair.ok);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(siblingRepair.value.submission.context).operatorAnswers, [between, later]);
  const primaryAnswers = WorkflowContextSnapshotSchema.parse(primaryRepair.value.submission.context).operatorAnswers;
  assert.deepEqual(primaryAnswers, [later]);
  const app = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const response = await app.request(`/api/sessions/${sessionId}/workflow-input-decisions`, {
    headers: { host: "127.0.0.1:7317" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(WorkflowOperatorAnswersSchema.parse(await response.json()), primaryAnswers);
});

for (const orphanFirst of [false, true]) {
  test(`both evaluators keep decisions within attachment periods when ${orphanFirst ? "an orphaned run" : "a live run"} returns to its first session`, async (t) => {
    const fixture = orphanFirst ? "orphaned-decision-reattach" : "live-decision-reattach";
    const h = await repairHarness(t, fixture, async raw => fallbackWorkflowContext(raw, null));
    const sourceId = h.binding.sessionId!;
    const replacementId = `${fixture}-replacement`;
    const unrelatedId = `${fixture}-unrelated`;
    const frozenAt = Date.now() - 1_000;
    const recordAnswer = (sessionId: string, suffix: string, answeredAt: number, answer: string) => {
      const reviewId = `${fixture}-${suffix}`;
      const question = "Which hand-back recovery policy applies?";
      insertReview({
        id: reviewId, sessionId, kind: "input", title: question, body: "", workflowDecisionEligible: true,
        status: "pending", response: null, createdAt: answeredAt - 1, resolvedAt: null,
      });
      updateReviewStatus(reviewId, "answered", answer, answeredAt, null, "human", null, true);
      return { reviewId, answeredAt, answer, question };
    };
    recordAnswer(sourceId, "before-freeze", frozenAt - 1, "Automatic recovery still applies.");
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, frozenAt);
    assert.ok(initial.ok);
    const { id: runId, intent } = initial.value.run;
    assert.equal(intent?.frozenAt, frozenAt);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
    const originalAnswer = recordAnswer(sourceId, "after-freeze", Date.now(),
      "Allow manual recovery for the pre-upgrade non-empty remnant. Keep automatic recovery for new leases.");
    recordAnswer(replacementId, "before-first-attachment", Date.now(), "Recover every remnant automatically.");
    assert.equal(WorkflowContextSnapshotSchema.parse(initial.value.submission.context).operatorAnswers, undefined);

    if (orphanFirst) {
      h.registry.emit("event", { type: "session_remove", id: sourceId });
      assert.equal(h.store.getBinding(h.binding.id)?.sessionId, null);
    }
    h.registry.applyDiscovery([
      discovered(sourceId), discovered(replacementId), discovered(unrelatedId),
    ]);
    const app = buildApp({
      registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    const headers = { host: "127.0.0.1:7317" };
    shareWorkflowUnit(h.store, h.binding.id, replacementId, h.binding.noteKey);
    const reattached = await app.request(`/api/workflow-bindings/${h.binding.id}/reattach`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: replacementId }),
    });
    assert.equal(reattached.status, 200, await reattached.clone().text());
    assert.equal(h.store.getBinding(h.binding.id)?.sessionId, replacementId);
    assert.equal(h.store.getRun(runId)?.currentPhase, "reattached_resubmit_required");

    const returnAt = Date.now();
    recordAnswer(sourceId, "after-detach", returnAt, "Delete every remnant.");
    recordAnswer(unrelatedId, "unrelated", Date.now(), "Never recover any remnant.");
    const replacementAnswer = recordAnswer(replacementId, "replacement", returnAt, "Keep recording every recovery outcome.");
    const repaired = await h.manager.resubmit(runId, { requestId: "reattached-repair" });
    assert.ok(repaired.ok, !repaired.ok ? repaired.message : undefined);
    assert.deepEqual(repaired.value.run.intent, intent);
    const captured = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context).operatorAnswers;
    const foreman = await app.request(`/api/sessions/${replacementId}/workflow-input-decisions`, { headers });
    assert.equal(foreman.status, 200);
    assert.deepEqual({ captured, foreman: await foreman.json() }, {
      captured: [originalAnswer, replacementAnswer],
      foreman: [originalAnswer, replacementAnswer],
    });

    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "replacement review did not finish");
    // The gap answer and the next applicable answer share the return's timestamp.
    assert.ok(h.manager.reattach(h.binding.id, sourceId, returnAt).ok);
    const returnedAnswer = recordAnswer(sourceId, "after-return", returnAt, "Document the manual recovery steps.");
    const returned = await h.manager.resubmit(runId, { requestId: "returned-repair" });
    assert.ok(returned.ok, !returned.ok ? returned.message : undefined);
    assert.deepEqual(returned.value.run.intent, intent);
    const returnedCapture = WorkflowContextSnapshotSchema.parse(returned.value.submission.context).operatorAnswers;
    const returnedForeman = await app.request(`/api/sessions/${sourceId}/workflow-input-decisions`, { headers });
    assert.equal(returnedForeman.status, 200);
    assert.deepEqual({ captured: returnedCapture, foreman: await returnedForeman.json() }, {
      captured: [originalAnswer, replacementAnswer, returnedAnswer],
      foreman: [originalAnswer, replacementAnswer, returnedAnswer],
    });
    // An upgrade can find the reattachment event without an ordinal boundary.
    const boundary = openDb().prepare(
      "SELECT attached_at, recording_order FROM workflow_run_review_attachment_boundaries WHERE run_id = ?",
    ).get(runId) as { attached_at: number; recording_order: number };
    openDb().prepare("DELETE FROM workflow_run_review_attachment_boundaries WHERE run_id = ?").run(runId);
    const laterAnswer = recordAnswer(sourceId, "after-legacy-return", returnAt + 1, "Keep the recovery log.");
    const legacy = await app.request(`/api/sessions/${sourceId}/workflow-input-decisions`, { headers });
    assert.equal(legacy.status, 200);
    assert.deepEqual(await legacy.json(), [originalAnswer, replacementAnswer, laterAnswer]);
    openDb().prepare(
      "INSERT INTO workflow_run_review_attachment_boundaries (run_id, attached_at, recording_order) VALUES (?, ?, ?)",
    ).run(runId, boundary.attached_at, boundary.recording_order);

    // Closing A's second attachment must not retain the answer from the earlier gap.
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "returned review did not finish");
    assert.ok(h.manager.reattach(h.binding.id, replacementId, returnAt).ok);
    const movedAgain = await app.request(`/api/sessions/${replacementId}/workflow-input-decisions`, { headers });
    assert.equal(movedAgain.status, 200);
    assert.deepEqual(await movedAgain.json(), [originalAnswer, replacementAnswer, returnedAnswer, laterAnswer]);
  });
}

test("both evaluators retain a legacy decision once scope pushes it beyond the event byte limit", async (t) => {
  const h = await repairHarness(t, "enriched-legacy-decision", async raw => fallbackWorkflowContext(raw, null));
  const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(initial.ok);
  const runId = initial.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
  const legacy = {
    decisionId: "e2345678-1234-4234-8234-123456789abc",
    answeredAt: initial.value.run.intent!.frozenAt + 1,
    answer: "",
  };
  legacy.answer = "x".repeat(WORKFLOW_LIMITS.eventPayloadBytes - Buffer.byteLength(JSON.stringify(legacy)));
  assert.equal(Buffer.byteLength(JSON.stringify(legacy)), WORKFLOW_LIMITS.eventPayloadBytes);
  h.store.appendEvent(runId, "operator_decision_recorded", legacy, legacy.answeredAt);
  const expected = [{ ...legacy, scope: { runId, repositoryRoot } }];
  assert.ok(Buffer.byteLength(JSON.stringify(expected[0])) > WORKFLOW_LIMITS.eventPayloadBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(expected)) < WORKFLOW_OPERATOR_ANSWERS_BYTES);

  const repaired = await h.manager.resubmit(runId, { requestId: "recorded-legacy-decision" });
  assert.ok(repaired.ok);
  assert.deepEqual(WorkflowContextSnapshotSchema.parse(repaired.value.submission.context).operatorAnswers, expected);
  const app = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const response = await app.request(`/api/sessions/${h.binding.sessionId}/workflow-input-decisions`, {
    headers: { host: "127.0.0.1:7317" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(WorkflowOperatorAnswersSchema.parse(await response.json()), expected);
});

for (const sameMillisecond of [false, true]) {
  test(`workflow capture and Foreman use recording order when mixed decision timestamps ${sameMillisecond ? "tie" : "disagree"}`, async (t) => {
    const fixture = sameMillisecond ? "tied-operator-decision-order" : "mixed-operator-decision-order";
    const h = await repairHarness(t, fixture, async raw => fallbackWorkflowContext(raw, null));
    const frozenAt = 1_780_000_000_000;
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, frozenAt);
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    assert.equal(initial.value.run.intent?.frozenAt, frozenAt);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
    const sessionId = h.binding.sessionId!;
    const earlyReviewId = `${fixture}-z-first-review`;
    const lateReviewId = `${fixture}-a-last-review`;
    const directId = "d2345678-1234-4234-8234-123456789abc";
    const question = "What recovery policy applies to older remnants?";
    for (const id of [lateReviewId, earlyReviewId]) {
      insertReview({
        id, sessionId, kind: "input", title: question, body: "", snoozable: true,
        status: "pending", response: null, createdAt: frozenAt + 1, resolvedAt: null,
      });
    }
    const earlyAnswerAt = frozenAt + (sameMillisecond ? 20 : 10);
    const lateAnswerAt = frozenAt + (sameMillisecond ? 20 : 30);
    const lateAnswer = "Keep manual recovery for pre-upgrade non-empty remnants only.";
    if (!sameMillisecond) updateReviewStatus(lateReviewId, "answered", lateAnswer, lateAnswerAt, null, "human", null, true);
    updateReviewStatus(earlyReviewId, "answered", "Use automatic recovery.", earlyAnswerAt, null, "human", null, true);
    const direct = h.manager.recordOperatorDecision(runId, {
      requestId: directId, decision: "Allow manual recovery for all pre-upgrade remnants.",
    }, frozenAt + 20);
    assert.ok(direct.ok);
    if (sameMillisecond) updateReviewStatus(lateReviewId, "answered", lateAnswer, lateAnswerAt, null, "human", null, true);

    const repaired = await h.manager.resubmit(runId, { requestId: "mixed-order-repair" });
    assert.ok(repaired.ok);
    const expected = sameMillisecond
      ? [[earlyReviewId, earlyAnswerAt], [directId, frozenAt + 20], [lateReviewId, lateAnswerAt]]
      : [[lateReviewId, lateAnswerAt], [earlyReviewId, earlyAnswerAt], [directId, frozenAt + 20]];
    const captured = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context);
    assert.deepEqual(captured.operatorAnswers?.map(answer => [
      "reviewId" in answer ? answer.reviewId : answer.decisionId, answer.answeredAt,
    ]), expected);

    const app = buildApp({
      registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    const response = await app.request(`/api/sessions/${sessionId}/workflow-input-decisions`, {
      headers: { host: "127.0.0.1:7317" },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(WorkflowOperatorAnswersSchema.parse(await response.json()), captured.operatorAnswers);
  });
}

for (const offset of [-1, 0]) {
  test(`capture retains every operator answer ${offset === 0 ? "at" : "one byte below"} the event ID threshold`, async (t) => {
    const h = await repairHarness(t, `operator-answer-event-budget-${offset}`, async raw => fallbackWorkflowContext(raw, null));
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "initial review did not finish");
    const frozenAt = initial.value.run.intent!.frozenAt;
    const sessionId = h.binding.sessionId!;
    const reviews = Array.from({ length: 90 }, (_, index) => ({
      reviewId: `event-budget-${offset}-${index}-`,
      answeredAt: frozenAt + index + 1,
      answer: "Keep it.",
      question: "Keep this detail?",
    }));
    const decisionId = "92345678-1234-4234-8234-123456789abc";
    const eventIds = () => ({ operatorAnswerReviewIds: reviews.map(review => review.reviewId), operatorDecisionIds: [decisionId] });
    const targetBytes = WORKFLOW_LIMITS.eventPayloadBytes / 2 + offset;
    const padding = targetBytes - Buffer.byteLength(JSON.stringify(eventIds()));
    const perId = Math.floor(padding / reviews.length);
    for (const [index, review] of reviews.entries()) {
      review.reviewId += "x".repeat(perId + (index < padding % reviews.length ? 1 : 0));
    }
    assert.equal(Buffer.byteLength(JSON.stringify(eventIds())), targetBytes);
    for (const review of reviews) {
      insertReview({
        id: review.reviewId, sessionId, kind: "input", title: review.question, body: "",
        snoozable: true, status: "pending", response: null, createdAt: frozenAt, resolvedAt: null,
      });
      updateReviewStatus(review.reviewId, "answered", review.answer, review.answeredAt, null, "human", null, true);
    }
    const direct = h.manager.recordOperatorDecision(runId, {
      requestId: decisionId, decision: "Keep the verification requirement.",
    }, frozenAt + reviews.length + 1);
    assert.ok(direct.ok);
    const answers = [...reviews, direct.value];
    assert.ok(Buffer.byteLength(JSON.stringify(answers)) <= WORKFLOW_OPERATOR_ANSWERS_BYTES);

    const repaired = await h.manager.resubmit(runId, { requestId: "capture-large-id-list" });
    assert.ok(repaired.ok);
    const captured = WorkflowContextSnapshotSchema.parse(repaired.value.submission.context);
    assert.deepEqual(captured.operatorAnswers, answers);
    const event = h.store.listEvents(runId).findLast(row => row.kind === "submission_captured");
    const payload = event?.payload;
    assert.ok(payload && typeof payload === "object" && !Array.isArray(payload));
    assert.equal(payload.submissionId, repaired.value.submission.id);
    assert.equal(payload.operatorAnswerCount, answers.length);
    if (offset === 0) {
      assert.equal(Object.hasOwn(payload, "operatorAnswerReviewIds"), false);
      assert.equal(Object.hasOwn(payload, "operatorDecisionIds"), false);
    } else {
      assert.partialDeepStrictEqual(payload, eventIds());
    }
  });
}

test("Foreman distinguishes an empty decision list from missing and exited sessions", async (t) => {
  const h = await repairHarness(t, "foreman-without-frozen-run", async raw => fallbackWorkflowContext(raw, null));
  const sessionId = h.binding.sessionId!;
  const app = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const live = h.registry.getSession(sessionId);
  assert.ok(live && live.state !== "exited");
  assert.equal(h.store.activeRunForBinding(h.binding.id), null);
  const readDecisions = (id: string) => app.request(`/api/sessions/${id}/workflow-input-decisions`, {
    headers: { host: "127.0.0.1:7317" },
  });
  const response = await readDecisions(sessionId);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
  const missing = "unknown-decision-session";
  assert.equal(h.registry.getSession(missing), undefined);
  const absent = await readDecisions(missing);
  assert.equal(absent.status, 404);
  assert.partialDeepStrictEqual(await absent.json(), { code: "workflow_session_unavailable" });

  // Keep the session visible to the route during its exited linger.
  const getSession = h.registry.getSession.bind(h.registry);
  const lookup = t.mock.method(h.registry, "getSession", (id: string) =>
    id === sessionId ? { ...live, state: "exited" } : getSession(id));
  try {
    const exited = await readDecisions(sessionId);
    assert.equal(exited.status, 404);
    assert.partialDeepStrictEqual(await exited.json(), { code: "workflow_session_unavailable" });
  } finally {
    lookup.mock.restore();
  }
});

test("direct operator recording rejects an unknown run without writing an event", async (t) => {
  const h = await repairHarness(t, "unknown-direct-decision-run", async raw => fallbackWorkflowContext(raw, null));
  const runId = "unknown-run-for-operator-decision";
  const app = buildApp({
    authorizeWorkflowDecision: async () => true,
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  assert.equal(h.store.getRun(runId), null);
  const response = await app.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "a2345678-1234-4234-8234-123456789abc",
      decision: "Allow manual recovery for the pre-upgrade remnant.",
    }),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "No such workflow run", code: "workflow_not_found", current: null });
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);
});

test("direct operator recording rejects an active pre-migration run without frozen intent", async (t) => {
  const h = await repairHarness(t, "legacy-direct-decision-refusal", async raw => fallbackWorkflowContext(raw, null));
  const initial = await h.manager.submit(h.binding.id, { requestId: "legacy-fixture" });
  assert.ok(initial.ok);
  const runId = initial.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "legacy fixture did not park");
  // Only existing data from before the migration can lack the snapshot.
  openDb().prepare("UPDATE workflow_runs SET intent_json = NULL, run_criteria_json = NULL WHERE id = ?").run(runId);
  assert.equal(h.store.activeRunForBinding(h.binding.id)?.id, runId);
  assert.equal(h.store.getRun(runId)?.intentState, "never_frozen");
  assert.equal(h.store.getBinding(h.binding.id)?.state, "active");
  assert.ok(h.registry.getSession(h.binding.sessionId!));

  const app = buildApp({
    authorizeWorkflowDecision: async () => true,
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const response = await app.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "62345678-1234-4234-8234-123456789abc",
      decision: "Allow manual recovery for the pre-upgrade remnant.",
    }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "Decisions can be recorded on an active run with frozen intent and an attached session",
    code: "workflow_conflict",
    current: null,
  });
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);
});

for (const attachment of ["inactive binding", "mismatched note key", "missing session", "exited session"] as const) {
  test(`direct operator recording rejects an active frozen run with ${attachment}`, async (t) => {
    const h = await repairHarness(t, `decision-${attachment.replaceAll(" ", "-")}`, async raw => fallbackWorkflowContext(raw, null));
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "fixture run did not park");
    // Change only the attachment. A normal detach may also pause or cancel the run.
    const db = openDb();
    if (attachment === "inactive binding") {
      db.prepare("UPDATE workflow_bindings SET state = 'paused' WHERE id = ?").run(h.binding.id);
    } else if (attachment === "mismatched note key") {
      db.prepare("UPDATE workflow_bindings SET note_key = ? WHERE id = ?").run("different-decision-conversation", h.binding.id);
    }
    const run = h.store.getRun(runId);
    assert.equal(run?.status, "waiting_for_session");
    assert.equal(run?.intentState, "frozen");
    assert.ok(run?.intent);
    const binding = h.store.getBinding(h.binding.id);
    assert.ok(binding);
    const session = h.registry.getSession(binding.sessionId!);
    assert.ok(session && session.state !== "exited");
    assert.equal(binding.state === "active", attachment !== "inactive binding");
    assert.equal(binding.noteKey === noteKeyFor(session), attachment !== "mismatched note key");

    const app = buildApp({
      authorizeWorkflowDecision: async () => true,
      registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager,
    });
    if (attachment === "missing session" || attachment === "exited session") {
      // Simulate the registry changing before the durable attachment gets reconciled.
      const getSession = h.registry.getSession.bind(h.registry);
      t.mock.method(h.registry, "getSession", (id: string) => {
        if (id !== session.id) return getSession(id);
        return attachment === "exited session" ? { ...session, state: "exited" as const } : undefined;
      });
    }
    const response = await app.request(`/api/workflow-runs/${runId}/record-decision`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "72345678-1234-4234-8234-123456789abc",
        decision: "Allow manual recovery for the pre-upgrade remnant.",
      }),
    });
    assert.equal(response.status, 409);
    assert.partialDeepStrictEqual(await response.json(), {
      code: "workflow_conflict",
      error: "Decisions can be recorded on an active run with frozen intent and an attached session",
    });
    assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);
  });
}

test("direct operator recording validates UUIDs and accepts a body at the exact HTTP limit", async (t) => {
  const h = await repairHarness(t, "direct-decision-http-validation", async raw => fallbackWorkflowContext(raw, null));
  const initial = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(initial.ok);
  const runId = initial.value.run.id;
  const app = buildApp({
    authorizeWorkflowDecision: async () => true,
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const record = (body: string) => app.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:7317", "content-type": "application/json", "content-length": String(Buffer.byteLength(body)),
    },
    body,
  });
  const decision = "Allow manual recovery for the pre-upgrade remnant.";
  const malformed = await record(JSON.stringify({ requestId: "not-a-uuid", decision }));
  assert.equal(malformed.status, 400);
  const validation = JSON.parse((await malformed.json() as { error: string }).error);
  assert.partialDeepStrictEqual(validation, [{ code: "invalid_format", format: "uuid", path: ["requestId"] }]);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], []);

  // Pad the wire body without changing the decision or the serialized event size.
  const limit = WORKFLOW_LIMITS.eventPayloadBytes * 6 + 1024;
  const atSize = (requestId: string, bytes: number) => {
    const json = JSON.stringify({ requestId, decision });
    return json + " ".repeat(bytes - Buffer.byteLength(json));
  };
  const decisionId = "b2345678-1234-4234-8234-123456789abc";
  const exactBody = atSize(decisionId, limit);
  assert.equal(Buffer.byteLength(exactBody), limit);
  const exact = await record(exactBody);
  assert.equal(exact.status, 201);
  const events = [...h.store.runEventsOfKind(runId, "operator_decision_recorded")];
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0]!.payload, { decisionId, answer: decision });
  assert.deepEqual(await exact.json(), events[0]!.payload);

  const oversized = atSize("c2345678-1234-4234-8234-123456789abc", limit + 1);
  assert.equal(Buffer.byteLength(oversized), limit + 1);
  assert.equal((await record(oversized)).status, 413);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], events);
});

test("direct operator recording accepts the exact event byte limit and rejects one byte over or blank input", async (t) => {
  const h = await repairHarness(t, "operator-decision-event-limit", async raw => fallbackWorkflowContext(raw, null));
  const started = await h.manager.submit(h.binding.id, { requestId: "initial" });
  assert.ok(started.ok);
  const runId = started.value.run.id;
  const app = buildApp({
    authorizeWorkflowDecision: async () => true,
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
  });
  const record = (requestId: string, decision: string) => app.request(`/api/workflow-runs/${runId}/record-decision`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId, decision }),
  });
  const decisionId = "42345678-1234-4234-8234-123456789abc";
  const overhead = Buffer.byteLength(JSON.stringify({
    decisionId, answeredAt: Date.now(), answer: "", scope: { runId, repositoryRoot },
  }));
  const answer = "x".repeat(WORKFLOW_LIMITS.eventPayloadBytes - overhead);
  const exact = await record(decisionId, answer);
  assert.equal(exact.status, 201);
  const events = [...h.store.runEventsOfKind(runId, "operator_decision_recorded")];
  assert.equal(events.length, 1);
  assert.equal(Buffer.byteLength(JSON.stringify(events[0]!.payload)), WORKFLOW_LIMITS.eventPayloadBytes);
  assert.deepEqual(await exact.json(), events[0]!.payload);
  assert.partialDeepStrictEqual(events[0]!.payload, { answer });
  const rejectedId = "52345678-1234-4234-8234-123456789abc";
  const oversized = await record(rejectedId, answer + "x");
  assert.equal(oversized.status, 409);
  assert.match((await oversized.json() as { error: string }).error, /complete decision exceeds the run event size limit/);
  const blank = await record(rejectedId, " \n\t ");
  assert.equal(blank.status, 400);
  const validation = JSON.parse((await blank.json() as { error: string }).error);
  assert.partialDeepStrictEqual(validation, [{ code: "too_small", path: ["decision"] }]);
  assert.deepEqual([...h.store.runEventsOfKind(runId, "operator_decision_recorded")], events);
});

test("criteria are compacted once per run and survive every repair round", async (t) => {
  let compactions = 0;
  const h = await repairHarness(t, "round-stable-intent", async (raw) => {
    compactions += 1;
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      // The compactor answers from the goal it is given, which is what made drift visible in
      // production: a criteria set distilled from the packet reads like the packet.
      execute: async () => ({
        kind: "ok",
        value: criteriaFor([`Satisfies: ${raw.primaryGoal.rawPrompt}`]),
      }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });

  const submitted = await h.manager.submit(h.binding.id, { requestId: "round-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );
  assert.equal(compactions, 1);
  const frozen = h.store.getRun(runId)?.criteria ?? null;
  assert.ok(frozen, "the first compaction froze the run's criteria");
  assert.deepEqual(frozen.acceptanceCriteria, [`Satisfies: ${HUMAN_ASK}`]);
  assert.equal(h.store.getRun(runId)?.intent?.rawGoal, HUMAN_ASK);

  // Four repair rounds, with the Goal replaced by a packet before each one - the shape of the
  // observed run, where seven of eight decisions and the goal itself were Mission Control's.
  for (let round = 2; round <= 5; round++) {
    h.goal.prompt = `${REPAIR_PACKET}\n\nRound ${round}`;
    h.rounds.n = round;
    const repaired = await h.manager.resubmit(runId, { requestId: `round-${round}` });
    assert.equal(repaired.ok, true, `round ${round} was refused`);
    await waitFor(
      () => h.store.latestSubmission(runId)?.round === round
        && h.store.getRun(runId)?.status === "waiting_for_session",
      `round ${round} never parked for repair`,
    );
  }

  const submissions = h.store.listSubmissions(runId);
  assert.equal(submissions.length, 5);
  assert.equal(compactions, 1, "every round after the first reused the run's criteria");
  const contexts = submissions.map((row) => WorkflowContextSnapshotSchema.parse(row.context));
  assert.deepEqual(
    new Set(contexts.map((context) => JSON.stringify(context.canonicalCriteria))),
    new Set([JSON.stringify(frozen.canonicalCriteria)]),
    "the criteria a submission is judged by must be identical in every round",
  );
  assert.deepEqual(
    new Set(contexts.map((context) => context.intentFingerprint)),
    new Set([h.store.getRun(runId)!.intent!.fingerprint]),
    "every round carries the run's one intent identity",
  );
  for (const context of contexts) {
    assert.equal(context.primaryGoal.rawPrompt, HUMAN_ASK);
    assert.equal(
      context.acceptanceCriteria.some((criterion) => criterion.includes("preflight")),
      false,
      "no repair packet may appear in the criteria a Persona reviews against",
    );
  }
  assert.deepEqual(h.store.getRun(runId)?.criteria, frozen, "reuse never rewrites the run");
});

test("a failed first compaction freezes nothing and the next round retries it", async (t) => {
  let compactions = 0;
  const h = await repairHarness(t, "retry-intent", async (raw) => {
    compactions += 1;
    if (compactions === 1) return fallbackWorkflowContext(raw, "provider unavailable");
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor(["Diff link settles"]) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });

  const submitted = await h.manager.submit(h.binding.id, { requestId: "retry-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );
  assert.equal(compactions, 1);
  assert.equal(
    h.store.getRun(runId)?.criteria ?? null,
    null,
    "a fallback compaction is a record of a failure, not the run's criteria",
  );

  h.rounds.n = 2;
  const repaired = await h.manager.resubmit(runId, { requestId: "retry-2" });
  assert.equal(repaired.ok, true);
  await waitFor(
    () => h.store.latestSubmission(runId)?.round === 2
      && h.store.getRun(runId)?.status === "waiting_for_session",
    "round 2 never parked for repair",
  );
  assert.equal(compactions, 2, "the failed compaction retried on the next round");
  const frozen = h.store.getRun(runId)?.criteria ?? null;
  assert.ok(frozen, "the recovered compaction froze the run's criteria");
  assert.deepEqual(frozen.acceptanceCriteria, ["Diff link settles"]);
  assert.equal(frozen.compactedFromSubmissionId, h.store.latestSubmission(runId)!.id);

  h.rounds.n = 3;
  const third = await h.manager.resubmit(runId, { requestId: "retry-3" });
  assert.equal(third.ok, true);
  await waitFor(
    () => h.store.latestSubmission(runId)?.round === 3
      && h.store.getRun(runId)?.status === "waiting_for_session",
    "round 3 never parked for repair",
  );
  assert.equal(compactions, 2, "the recovered criteria are reused, not recompacted");
});

/**
 * Two captures of one run, overlapping, spending exactly one compaction between them.
 *
 * The run-level reuse decision is made AFTER the capture read, which shells out to git and
 * can take seconds. A capture that decided from the run row it resolved BEFORE that read
 * would see a null criteria column that another capture has since filled, and buy a second
 * canonical compaction for a run that already had one.
 *
 * Round 1 falls back so the column is genuinely still null when round 2 resolves its run row.
 * The hold then stands exactly in the window: round 2 is inside its context read while the
 * criteria are frozen underneath it, which is what a concurrent winner does.
 */
test("a capture that started before the run's criteria were frozen still reuses them", async (t) => {
  let compactions = 0;
  let holdContextRead = false;
  let markContextRead!: () => void;
  let releaseContextRead!: () => void;
  const contextEntered = new Promise<void>((resolve) => { markContextRead = resolve; });
  const contextHeld = new Promise<void>((resolve) => { releaseContextRead = resolve; });
  const h = await repairHarness(
    t,
    "stale-read-intent",
    async (raw) => {
      compactions += 1;
      if (compactions === 1) return fallbackWorkflowContext(raw, "provider unavailable");
      return compactWorkflowContext(raw, {
        runner: "claude",
        model: "fake",
        execute: async () => ({ kind: "ok", value: criteriaFor(["A second compaction"]) }),
        reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
      });
    },
    async () => {
      if (!holdContextRead) return;
      markContextRead();
      await contextHeld;
    },
  );

  const submitted = await h.manager.submit(h.binding.id, { requestId: "stale-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );
  assert.equal(compactions, 1);
  assert.equal(h.store.getRun(runId)?.criteria ?? null, null, "round 1 froze nothing");

  // Round 2 enters capture and is held inside its context read. Its view of the run - taken
  // before the hold - says this run has no criteria. That view is about to go stale.
  holdContextRead = true;
  h.rounds.n = 2;
  const repairing = h.manager.resubmit(runId, { requestId: "stale-2" });
  let raced: ReturnType<typeof h.store.freezeRunCriteria>;
  try {
    const premature = await Promise.race([contextEntered, repairing]);
    if (premature) assert.fail(`round 2 finished before reading context: ${JSON.stringify(premature)}`);
    assert.equal(h.store.latestSubmission(runId)?.round, 2);
    // The concurrent winner, through the store's own write-once door.
    raced = h.store.freezeRunCriteria(runId, {
      intentFingerprint: h.store.getRun(runId)!.intent!.fingerprint,
      constraints: [],
      acceptanceCriteria: ["The winning capture's criteria"],
      canonicalCriteria: [{
        id: "criterion-1-raced",
        text: "The winning capture's criteria",
        material: true,
        suggestedProofClass: null,
      }],
      compaction: {
        status: "model",
        runner: "claude",
        model: "fake",
        error: null,
        reusedFromSubmissionId: null,
      },
      compactedFromSubmissionId: h.store.listSubmissions(runId)[0]!.id,
      compactedAt: 20,
    });
    assert.ok(raced, "the racing writer froze the run's criteria");
  } finally {
    holdContextRead = false;
    releaseContextRead();
  }
  const repaired = await repairing;
  assert.equal(repaired.ok, true);
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "round 2 never parked for repair",
  );

  assert.equal(compactions, 1, "the held capture must reuse the run's criteria, not recompact");
  assert.deepEqual(h.store.getRun(runId)?.criteria, raced, "reuse never rewrites the run");
  const second = WorkflowContextSnapshotSchema.parse(
    h.store.submissionForRepairRound(runId, 2)!.context,
  );
  assert.deepEqual(
    second.acceptanceCriteria,
    ["The winning capture's criteria"],
    "round 2 is judged by the criteria the run holds, not by a second set of its own",
  );
});

/**
 * A damaged frozen basis is refused, not quietly downgraded to the live Goal.
 *
 * `intent` being null used to mean three different things - a genuine pre-migration run, a
 * run whose conversation could not be read, and a row whose payload will not parse - and the
 * live-read path is correct for exactly one of them. Taking it for the other two would hand a
 * review back to the mutable Goal through a corrupted row instead of a hook, which is the same
 * failure by another route.
 */
test("a run whose frozen basis cannot be read is blocked, not reverted to the live Goal", async (t) => {
  let compactions = 0;
  const h = await repairHarness(t, "unreadable-intent", async (raw) => {
    compactions += 1;
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor(["Diff link settles"]) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "unreadable-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );
  assert.equal(h.store.getRun(runId)?.intentState, "frozen");

  openDb().prepare("UPDATE workflow_runs SET intent_json = ? WHERE id = ?")
    .run('{"rawGoal":"but the rest of this shape is wrong"}', runId);
  // The run survives the damage as a readable, diagnosable row. Reporting it as `unreadable`
  // rather than throwing is what keeps it visible: every other JSON column on this row throws
  // through `parseNullableJson`, which `getRun` catches by returning null - so one bad byte
  // would otherwise erase the run from every listing an operator has.
  const damaged = h.store.getRun(runId);
  assert.ok(damaged, "a damaged snapshot must not erase the run");
  assert.equal(damaged.intentState, "unreadable");
  assert.equal(damaged.intent, null);

  h.rounds.n = 2;
  const repaired = await h.manager.resubmit(runId, { requestId: "unreadable-2" });
  assert.equal(repaired.ok, false);
  if (repaired.ok) return;
  assert.equal(compactions, 1, "a run with no trustworthy basis must not compact a new one");
  const blocked = h.store.getRun(runId);
  assert.equal(blocked?.status, "blocked");
  assert.equal(blocked?.currentPhase, "capture_error");
  assert.deepEqual(repaired.current, h.manager.presentRun(blocked));
  assert.equal(
    h.store.listEvents(runId).some((event) => event.kind === "run_intent_unreadable"),
    true,
    "the refusal is durable and nameable, not just a returned error",
  );
});

test("a binding with no live conversation cannot create a run at all", async (t) => {
  const h = await repairHarness(t, "no-conversation-intent", async (raw) =>
    compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor(["Diff link settles"]) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    }));
  // The one condition under which the freeze has no answer. A run created here would carry no
  // snapshot and would then be indistinguishable from a pre-migration run - a NEW run silently
  // entitled to the live-read path. Refusing keeps `never_frozen` meaning only what it says.
  h.intentAvailable.value = false;
  const submitted = await h.manager.submit(h.binding.id, { requestId: "no-conversation" });
  assert.equal(submitted.ok, false);
  if (submitted.ok) return;
  assert.equal(submitted.reason, "incompatible_session");
  // Scoped to this binding: the suite shares one database, so a global count would be reading
  // every other test's runs.
  assert.equal(
    h.store.latestRunForBinding(h.binding.id),
    null,
    "no run may exist without an ask to review against",
  );
});

/**
 * A run created before the snapshot existed, driven end to end on the path it was created for.
 *
 * The other tests here all prove what a FROZEN run does. This one proves the freeze did not
 * quietly take the old path away: a row with no snapshot is what every run in an upgrading
 * installation looks like, and its reviews have to keep working exactly as they did - live
 * intent read per submission, criteria compacted per submission, nothing frozen onto the run.
 *
 * `intent_json` is nulled directly because that IS a pre-migration row, and because the
 * manager now refuses to create one: production cannot mint a snapshot-less run, so the only
 * honest way to obtain one is the way an upgrade produces it.
 */
test("a pre-migration run keeps reading intent live and compacting per submission", async (t) => {
  let compactions = 0;
  const goals: string[] = [];
  const h = await repairHarness(t, "pre-migration-intent", async (raw) => {
    compactions += 1;
    goals.push(raw.primaryGoal.rawPrompt);
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({
        kind: "ok",
        value: criteriaFor([`Satisfies: ${raw.primaryGoal.rawPrompt}`]),
      }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });

  const submitted = await h.manager.submit(h.binding.id, { requestId: "legacy-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );

  // Demote the run to what an upgrading installation's in-flight runs actually are.
  openDb().prepare(
    "UPDATE workflow_runs SET intent_json = NULL, run_criteria_json = NULL WHERE id = ?",
  ).run(runId);
  const legacy = h.store.getRun(runId);
  assert.equal(legacy?.intentState, "never_frozen");
  assert.equal(legacy?.intent, null);
  assert.equal(legacy?.criteria, null);
  assert.equal(compactions, 1);

  // The live Goal moves, which for a legacy run is the whole point: it has no frozen ask, so
  // the review is judged against whatever the Goal says now. That is the OLD behaviour, and a
  // pre-migration run is entitled to keep it rather than be silently switched mid-flight.
  h.goal.prompt = "A later objective this legacy run should read";
  h.rounds.n = 2;
  const repaired = await h.manager.resubmit(runId, { requestId: "legacy-2" });
  assert.equal(repaired.ok, true);
  await waitFor(
    () => h.store.latestSubmission(runId)?.round === 2
      && h.store.getRun(runId)?.status === "waiting_for_session",
    "round 2 never parked for repair",
  );

  assert.equal(compactions, 2, "a run with no frozen intent still compacts per submission");
  assert.equal(goals[1], "A later objective this legacy run should read");
  assert.equal(
    h.store.getRun(runId)?.criteria ?? null,
    null,
    "a legacy run freezes no run-level criteria",
  );
  assert.equal(h.store.getRun(runId)?.intentState, "never_frozen");
  const second = WorkflowContextSnapshotSchema.parse(
    h.store.submissionForRepairRound(runId, 2)!.context,
  );
  assert.equal(second.primaryGoal.rawPrompt, "A later objective this legacy run should read");
  assert.deepEqual(
    second.acceptanceCriteria,
    ["Satisfies: A later objective this legacy run should read"],
    "the legacy path recompacts from the goal it read this submission",
  );
});

/**
 * A row with criteria but no ask is corruption, and capture must refuse it.
 *
 * The pre-migration test above demotes a row by nulling `intent_json` ALONE, which is what an
 * upgrade genuinely leaves and which correctly takes the live-read path. This one nulls the
 * ask while leaving criteria behind - a shape no upgrade produces, reachable from a partial
 * restore or two rows mixed together. Reading it as legacy would hand a corrupted run to the
 * mutable Goal, which is precisely the substitution the freeze exists to prevent.
 */
test("a run with criteria but no frozen ask is blocked, not treated as pre-migration", async (t) => {
  let compactions = 0;
  const h = await repairHarness(t, "mixed-row-intent", async (raw) => {
    compactions += 1;
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor(["Diff link settles"]) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "mixed-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "the failing persona never parked the run for repair",
  );
  assert.ok(h.store.getRun(runId)?.criteria, "round 1 froze the run's criteria");

  // The ask alone goes missing. The criteria it produced stay behind.
  openDb().prepare("UPDATE workflow_runs SET intent_json = NULL WHERE id = ?").run(runId);
  const mixed = h.store.getRun(runId);
  assert.ok(mixed, "a mixed row must not erase the run");
  assert.equal(mixed.intentState, "unreadable", "this is not the pre-migration shape");
  assert.equal(mixed.criteria, null);

  h.goal.prompt = "A later objective a corrupted run must never be judged against";
  h.rounds.n = 2;
  const repaired = await h.manager.resubmit(runId, { requestId: "mixed-2" });
  assert.equal(repaired.ok, false, "capture must refuse rather than read the live Goal");
  assert.equal(compactions, 1, "a corrupted run must not compact against the live Goal");
  const blocked = h.store.getRun(runId);
  assert.equal(blocked?.status, "blocked");
  assert.equal(blocked?.currentPhase, "capture_error");
  assert.equal(
    h.store.listEvents(runId).some((event) => event.kind === "run_intent_unreadable"),
    true,
  );
  // The decisive assertion: nothing was reviewed against the goal that replaced the ask.
  const contexts = h.store.listSubmissions(runId)
    .map((row) => WorkflowContextSnapshotSchema.safeParse(row.context))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  assert.equal(
    contexts.some((context) => context.primaryGoal.rawPrompt.includes("A later objective")),
    false,
    "no submission may carry the live Goal a corrupted run fell back to",
  );
});

test("run criteria freeze once, and a second writer adopts the first", () => {
  const store = new WorkflowStore();
  const now = 10;
  const intent = {
    rawGoal: HUMAN_ASK,
    openingAsk: "Please fix the spinner",
    intentSource: {
      objectiveVersion: 2, promptRevision: 3, resolvedPromptRevision: 3, relationship: "steer" as const,
    },
    refinedGoal: null,
    sourceNoteKey: "note",
    decisions: [],
    frozenAt: now,
  };
  // What the store will derive. A caller cannot supply an identity any more, so a test that
  // needs to name one computes it exactly as the store does rather than inventing it.
  const frozenFingerprint = workflowRunIntentFingerprint(intent);
  const binding = store.insertBinding({
    id: "intent-binding",
    workflowVersionId: "intent-version",
    noteKey: "intent-note",
    sessionId: "intent-session",
    sessionAgent: "claude",
    sessionName: "intent",
    sessionCwd: repositoryRoot,
    sessionRepoRoot: repositoryRoot,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
    now,
  });
  const created = store.createInitialSubmission(
    {
      id: "intent-run",
      binding,
      triggerSource: "manual",
      triggerKey: "intent-trigger",
      now,
      intent,
    },
    {
      id: "intent-submission",
      triggerSource: "manual",
      triggerKey: "intent-trigger",
      context: {},
      evidence: {},
      now,
    },
  );
  assert.deepEqual(created.run.intent, { ...intent, fingerprint: frozenFingerprint });
  assert.equal(created.run.criteria ?? null, null);

  const first = {
    intentFingerprint: frozenFingerprint,
    constraints: [],
    acceptanceCriteria: ["The first writer's criteria"],
    canonicalCriteria: [],
    compaction: {
      status: "model" as const,
      runner: "claude" as const,
      model: "fake",
      error: null,
      reusedFromSubmissionId: null,
    },
    compactedFromSubmissionId: "intent-submission",
    compactedAt: now,
  };
  assert.deepEqual(store.freezeRunCriteria("intent-run", first), first);
  // A second capture of the same run must adopt what is already in play rather than review
  // against a set nobody else can see. The answer is what the ROW holds, not what was offered.
  assert.deepEqual(
    store.freezeRunCriteria("intent-run", {
      ...first,
      acceptanceCriteria: ["A second, later set"],
      compactedFromSubmissionId: "another-submission",
    }),
    first,
  );
  assert.deepEqual(store.getRun("intent-run")?.criteria, first);

  // A fallback is a record that compaction FAILED. Freezing one would give the run an empty
  // canonical criteria set that every later submission dutifully reuses - the same standstill
  // as drifting criteria, reached from the other direction. The durable type does not admit
  // one, and the store refuses it at its own boundary so a caller that bypasses
  // `workflowRunCriteriaFrom` cannot reintroduce the state.
  assert.throws(
    () => store.freezeRunCriteria("intent-run", {
      ...first,
      compaction: { ...first.compaction, status: "fallback" as unknown as "model" },
    }),
    /invalid_value/,
    "a fallback compaction must never become durable run criteria",
  );
  assert.deepEqual(store.getRun("intent-run")?.criteria, first, "the refusal wrote nothing");

  // Criteria distilled from a different ask are refused BEFORE the write. Catching this only
  // on read would be a poor second best: the column is write-once, so a bad write could never
  // be repaired through this path and the run would stay unreadable for good.
  const otherRun = store.createInitialSubmission(
    {
      id: "foreign-criteria-run",
      binding,
      intent,
      triggerSource: "manual",
      triggerKey: "foreign-criteria-trigger",
      now,
    },
    {
      id: "foreign-criteria-submission",
      triggerSource: "manual",
      triggerKey: "foreign-criteria-trigger",
      context: {},
      evidence: {},
      now,
    },
  );
  assert.equal(otherRun.run.intentState, "frozen");
  assert.throws(
    () => store.freezeRunCriteria("foreign-criteria-run", {
      ...first,
      intentFingerprint: "d".repeat(64),
      compactedFromSubmissionId: "foreign-criteria-submission",
    }),
    /different intent/,
    "criteria from another ask must not reach the write-once column",
  );
  assert.equal(
    store.getRun("foreign-criteria-run")?.criteria ?? null,
    null,
    "the refused write left the run repairable rather than permanently unreadable",
  );
  assert.equal(store.getRun("foreign-criteria-run")?.intentState, "frozen");

  // Schema-valid and too large to read back is the same trap by another route: both columns
  // are write-once, so a payload the read path refuses would block its run for good with
  // nothing able to repair it. 200 decisions at 16,000 characters each is 6.4M against a 2M
  // ceiling, so the schema alone genuinely permits it.
  const oversized = {
    rawGoal: HUMAN_ASK,
    refinedGoal: null,
    sourceNoteKey: "note",
    decisions: Array.from({ length: 200 }, (_unused, index) => ({
      decision: "d".repeat(16_000),
      rationale: `${index}`.padEnd(16_000, "r"),
      source: { kind: "transcript" as const, id: `oversized-${index}` },
    })),
    frozenAt: now,
  };
  assert.throws(
    () => store.createInitialSubmission(
      {
        id: "oversized-run",
        binding,
        intent: oversized,
        triggerSource: "manual",
        triggerKey: "oversized-trigger",
        now,
      },
      {
        id: "oversized-submission",
        triggerSource: "manual",
        triggerKey: "oversized-trigger",
        context: {},
        evidence: {},
        now,
      },
    ),
    /the read path can load back/,
    "a snapshot the read path could not load back must be refused at the write",
  );
  assert.equal(store.getRun("oversized-run"), null, "the refused run was never created");
});

/**
 * Creation always produces a run with a frozen ask. There is no other spelling.
 *
 * `intent` is required on both run-creating store inputs and takes a real snapshot, so no
 * caller - present or future, production or fixture - can create a run that reads the mutable
 * live Goal for its lifetime. That was the last way a NEW run could end up indistinguishable
 * from historical data: an optional field and an explicit "no ask" marker both ended at the
 * same SQL NULL as a genuine pre-migration row.
 *
 * The legacy shape stays reachable, because the pre-migration path must keep working, but only
 * by DEMOTING a row - see the pre-migration test above, which nulls `intent_json` exactly as a
 * daemon upgrade leaves it.
 */
test("every created run carries a frozen ask, whatever the caller", () => {
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: "always-frozen-binding",
    workflowVersionId: "always-frozen-version",
    noteKey: "always-frozen-note",
    sessionId: "always-frozen-session",
    sessionAgent: "claude",
    sessionName: "frozen",
    sessionCwd: repositoryRoot,
    sessionRepoRoot: repositoryRoot,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
    now: 30,
  });
  const created = store.createInitialSubmission(
    {
      id: "always-frozen-run",
      binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: "always-frozen-trigger",
      now: 30,
    },
    {
      id: "always-frozen-submission",
      triggerSource: "manual",
      triggerKey: "always-frozen-trigger",
      context: {},
      evidence: {},
      now: 30,
    },
  );
  // The fields the caller supplied, plus an identity the caller did NOT supply and could not
  // have got wrong. The fingerprint is derived at the store boundary from exactly these
  // fields, so a snapshot whose identity disagrees with its own ask is not constructible.
  assert.deepEqual(created.run.intent, {
    ...FIXTURE_RUN_INTENT,
    fingerprint: workflowRunIntentFingerprint(FIXTURE_RUN_INTENT),
  });
  assert.equal(created.run.intentState, "frozen");
  assert.equal(created.run.criteria, null);

  // And checked again on the way out, because deriving on write says nothing about a row an
  // older build wrote from a caller-supplied fingerprint, or one a partial write left behind.
  openDb().prepare("UPDATE workflow_runs SET intent_json = ? WHERE id = ?").run(
    JSON.stringify({ ...FIXTURE_RUN_INTENT, fingerprint: "c".repeat(64) }),
    "always-frozen-run",
  );
  const lying = store.getRun("always-frozen-run");
  assert.ok(lying, "a mismatched fingerprint must not erase the run");
  assert.equal(lying.intentState, "unreadable");
  assert.equal(lying.intent, null, "an ask whose identity is a lie is never handed back");

  openDb().prepare("UPDATE workflow_runs SET intent_json = ? WHERE id = ?").run(
    JSON.stringify(freezeWorkflowRunIntent(FIXTURE_RUN_INTENT)),
    "always-frozen-run",
  );
  assert.equal(store.getRun("always-frozen-run")?.intentState, "frozen");

  // Criteria distilled from OTHER intent are not a value to recompute, they are evidence the
  // row is wrong. Both stored halves parse here; only their relationship is broken, which is
  // why the check has to live where both are read.
  const foreign = {
    intentFingerprint: "b".repeat(64),
    constraints: [],
    acceptanceCriteria: ["Criteria from somebody else's ask"],
    canonicalCriteria: [],
    compaction: {
      status: "model" as const,
      runner: "claude" as const,
      model: "fake",
      error: null,
      reusedFromSubmissionId: null,
    },
    compactedFromSubmissionId: "always-frozen-submission",
    compactedAt: 31,
  };
  openDb().prepare("UPDATE workflow_runs SET run_criteria_json = ? WHERE id = ?")
    .run(JSON.stringify(foreign), "always-frozen-run");
  const mismatched = store.getRun("always-frozen-run");
  assert.ok(mismatched, "a mismatched criteria row must not erase the run");
  assert.equal(mismatched.intentState, "unreadable");
  assert.equal(mismatched.criteria, null, "criteria from another ask are never handed back");
  assert.deepEqual(
    mismatched.intent,
    { ...FIXTURE_RUN_INTENT, fingerprint: workflowRunIntentFingerprint(FIXTURE_RUN_INTENT) },
    "the ask itself is still readable",
  );
});


test("steering freezes the durable objective and preserves opening provenance across amendments and replacement", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("objective-contract")]);
  const { session, binding } = bindingFor(registry, "objective-contract");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);
  const amended = `${HUMAN_ASK}. Keep the keyboard shortcut working.`;
  registry.captureAcceptedPrompt(session.id, "Keep the keyboard shortcut working", binding.noteKey);
  seedGoal(registry, session.id, {
    objective: amended, text: amended, objectiveVersion: 2,
    resolvedPromptRevision: 2, relationship: "amend", pendingPrompts: [],
  });
  registry.captureAcceptedPrompt(session.id, "create pr", binding.noteKey);
  registry.upsertGoal(session.id, { relationship: "steer", resolvedPromptRevision: 3, pendingPrompts: [] });
  const frozen = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(frozen.rawGoal, amended);
  assert.equal(frozen.openingAsk, HUMAN_ASK);
  assert.deepEqual(frozen.intentSource, {
    objectiveVersion: 2, promptRevision: 3, resolvedPromptRevision: 3, relationship: "steer",
  });
  const captured = await readWorkflowContextRaw(registry, binding, [], [], frozen);
  assert.equal(captured.raw.primaryGoal.openingAsk, HUMAN_ASK);
  assert.deepEqual(captured.raw.primaryGoal.intentSource, frozen.intentSource);
  let compactionInput = "";
  const compacted = await compactWorkflowContext(captured.raw, {
    runner: "claude", model: "fake",
    execute: async (request) => {
      compactionInput = request;
      return { kind: "ok", value: criteriaFor([amended]) };
    },
    reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
  });
  assert.ok(compactionInput.includes(amended));
  assert.ok(!compactionInput.includes("create pr"));
  assert.equal(compacted.primaryGoal.openingAsk, HUMAN_ASK);
  const persona = {
    sourcePersonaId: "reviewer", sourceRevision: 1, name: "Reviewer", description: "",
    guidanceMarkdown: "Review the contract", runner: null, model: null,
  };
  const prompt = buildPersonaPrompt(persona, compacted);
  assert.match(prompt, /# Original human intent\nReview contract/);
  assert.ok(prompt.includes(amended));
  assert.ok(prompt.includes("Opening request this contract was derived from"));
  assert.match(prompt, /Captured objective version 2; prompt revision 3; resolved revision 3; relationship steer/);
  const sameOpening = buildPersonaPrompt(persona, {
    ...compacted, primaryGoal: { ...compacted.primaryGoal, openingAsk: amended },
  });
  const intentSection = sameOpening.split("# Original human intent")[1]!.split("# Published Persona guidance")[0]!;
  assert.ok(!intentSection.includes("Opening request this contract was derived from"));
  registry.captureAcceptedPrompt(session.id, "Replace the spinner with a static link", binding.noteKey);
  seedGoal(registry, session.id, {
    objective: "Replace the spinner with a static link", text: "Static link",
    objectiveVersion: 3, resolvedPromptRevision: 4, relationship: "replace", pendingPrompts: [],
  });
  assert.equal(readWorkflowIntentSnapshot(registry, binding)?.openingAsk, HUMAN_ASK);
  assert.equal(frozen.rawGoal, amended, "a later replacement never rewrites frozen intent");
});

test("Persona intent reports an unresolved relationship for a captured pending instruction", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("unresolved-intent-source")]);
  const { session, binding } = bindingFor(registry, "unresolved-intent-source");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);
  registry.upsertGoal(session.id, {
    relationship: "initial", resolvedPromptRevision: 1, pendingPrompts: [],
  });
  registry.captureAcceptedPrompt(session.id, "continue", binding.noteKey);

  const frozen = readWorkflowIntentSnapshot(registry, binding)!;
  assert.deepEqual(frozen.intentSource, {
    objectiveVersion: 1, promptRevision: 2, resolvedPromptRevision: 1, relationship: null,
  });
  const captured = await readWorkflowContextRaw(registry, binding, [], [], frozen);
  const prompt = buildPersonaPrompt({
    sourcePersonaId: "reviewer", sourceRevision: 1, name: "Reviewer", description: "",
    guidanceMarkdown: "Review the contract", runner: null, model: null,
  }, fallbackWorkflowContext(captured.raw, null));
  // Inspect only intent: the live diff also contains these test assertions.
  const intentSection = prompt.split("# Original human intent")[1]!.split("# Published Persona guidance")[0]!;
  assert.ok(intentSection.includes(HUMAN_ASK));
  assert.match(intentSection, /Captured objective version 1; prompt revision 2; resolved revision 1; relationship unresolved\./);
  assert.doesNotMatch(intentSection, /relationship (?:null|undefined|initial|steer)/);
});

test("a run frozen after the objective is accepted as is carries the former pending asks as steering", () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("accepted-objective")]);
  const { session, binding } = bindingFor(registry, "accepted-objective");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);
  registry.upsertGoal(session.id, { relationship: "initial", resolvedPromptRevision: 1, pendingPrompts: [] });
  registry.captureAcceptedPrompt(session.id, "B", binding.noteKey);
  registry.captureAcceptedPrompt(session.id, "B, but rename the heading to Advisor Overrides", binding.noteKey);
  // Stalled exactly as the incident was: the head was latched `unclear` and left pending.
  registry.upsertGoal(session.id, { relationship: "unclear", rationale: "latched" });

  const stalled = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(classifyWorkflowGoalProvenance({ rawGoal: stalled.rawGoal, intentSource: stalled.intentSource, now: 1 }).verdict,
    "unreconciled", "a run frozen around the stall is labelled, not blocked");
  assert.deepEqual(stalled.steering, []);

  const result = registry.acceptGoalObjective(session.id, 42);
  assert.ok(result && result.accepted);
  const frozen = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(frozen.rawGoal, HUMAN_ASK, "the contract was confirmed, not rewritten");
  assert.deepEqual(frozen.intentSource, {
    objectiveVersion: 1, promptRevision: 3, resolvedPromptRevision: 3, relationship: "steer",
  });
  assert.equal(frozen.steeringResolvedRevision, 3);
  assert.deepEqual(frozen.steering?.map((n) => [n.revision, n.instruction, n.relationship]), [
    [2, "B", "steer"],
    [3, "B, but rename the heading to Advisor Overrides", "steer"],
  ]);
  assert.ok(frozen.steering?.every((n) => n.rationale.startsWith("Accepted by you:")));
  assert.equal(
    classifyWorkflowGoalProvenance({ rawGoal: frozen.rawGoal, intentSource: frozen.intentSource, now: 1 }).verdict,
    "objective",
  );
});

test("a session without an objective falls back to its prompt without inventing provenance", () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("no-objective")]);
  const { session, binding } = bindingFor(registry, "no-objective");
  registry.upsertGoal(session.id, { prompt: HUMAN_ASK });
  const frozen = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(frozen.rawGoal, HUMAN_ASK);
  assert.equal(frozen.openingAsk, null);
  assert.equal(frozen.intentSource, null);
});

test("the opening request stays verbatim through capture while Persona input stays bounded", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("long-opening")]);
  const { session, binding } = bindingFor(registry, "long-opening");
  const prompt = "\n  Opening\n" + "long request 🦊\t".repeat(20_000) + "\nFinal requirement  \n";
  assert.ok(prompt.length > REVIEW_LIMITS.section);
  const captured = registry.captureAcceptedPrompt(session.id, prompt, binding.noteKey)!;
  assert.equal(captured.openingPrompt?.length, prompt.length, "capture must retain the entire request");
  assert.equal(captured.openingPrompt, prompt);
  const frozen = WorkflowRunIntentSnapshotSchema.parse(readWorkflowIntentSnapshot(registry, binding));
  assert.equal(frozen.openingAsk, prompt);
  assert.equal(frozen.rawGoal, clampPrompt(prompt.trim()), "the objective keeps its existing bound");
  const read = await readWorkflowContextRaw(registry, binding, [], [], frozen);
  const context = WorkflowContextSnapshotSchema.parse(fallbackWorkflowContext(read.raw, null));
  assert.equal(context.primaryGoal.openingAsk, prompt);
  const personaPrompt = buildPersonaPrompt({
    sourcePersonaId: "reviewer", sourceRevision: 1, name: "Reviewer", description: "",
    guidanceMarkdown: "Review the contract", runner: null, model: null,
  }, context);
  const openingSection = personaPrompt.split(
    "Opening request this contract was derived from (as recorded by the Goal pipeline):\n",
  )[1]!.split("\nCaptured objective version")[0];
  assert.equal(openingSection, `${prompt.slice(0, REVIEW_LIMITS.section)}\n${REVIEW_TRUNCATION_MARKER}`);
  assert.equal(context.primaryGoal.openingAsk, prompt, "bounding the Persona never mutates stored context");
});

test("opening provenance does not change the fingerprint or legacy frozen rows", () => {
  const old = freezeWorkflowRunIntent(FIXTURE_RUN_INTENT);
  const augmented = { ...old, openingAsk: HUMAN_ASK, intentSource: {
    objectiveVersion: 2, promptRevision: 4, resolvedPromptRevision: 3, relationship: "amend" as const,
  } };
  assert.equal(workflowRunIntentFingerprint(augmented), old.fingerprint);
  assert.deepEqual(WorkflowRunIntentSnapshotSchema.parse(old), old);
  assert.deepEqual(WorkflowRunIntentSnapshotSchema.parse(augmented), augmented);
});

test("intent and context schemas accept steering only together with its resolved cutoff", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered("atomic-steering-context")]);
  const { binding } = bindingFor(registry, "atomic-steering-context");
  const legacyIntent = freezeWorkflowRunIntent({ ...FIXTURE_RUN_INTENT, sourceNoteKey: binding.noteKey });
  const captured = await readWorkflowContextRaw(registry, binding, [], [], legacyIntent);
  const legacyContext = WorkflowContextSnapshotSchema.parse(fallbackWorkflowContext(captured.raw, null));
  const note = { revision: 2, instruction: "do the smaller one first", relationship: "steer" as const,
    rationale: "Change the sequence", timestamp: 100 };
  // @ts-expect-error The constructor input must preserve the atomic steering state too.
  const partialInput: WorkflowRunIntentInput = { ...FIXTURE_RUN_INTENT, steering: [note], steeringResolvedRevision: undefined };
  assert.equal(WorkflowRunIntentSnapshotSchema.safeParse({ ...partialInput, fingerprint: legacyIntent.fingerprint }).success, false);
  for (const [schema, legacy] of [
    [WorkflowRunIntentSnapshotSchema, legacyIntent],
    [WorkflowContextSnapshotSchema, legacyContext],
  ] as const) {
    assert.ok(!("steering" in legacy));
    assert.ok(!("steeringResolvedRevision" in legacy));
    assert.deepEqual(schema.parse(legacy), legacy, "historical snapshots retain their shape");
    for (const steering of [[], [note]]) {
      const complete: Record<string, unknown> = { ...legacy, steering, steeringResolvedRevision: 2 };
      assert.deepEqual(schema.parse(complete), complete, "empty and populated steering retain their cutoff");
      assert.equal(schema.safeParse({ ...legacy, steering }).success, false,
        "steering without a cutoff must be rejected, including an empty list");
    }
    for (const steeringResolvedRevision of [0, 2]) {
      assert.equal(schema.safeParse({ ...legacy, steeringResolvedRevision }).success, false,
        "a cutoff without steering must be rejected, including revision zero");
    }
  }
});

test("intent and context schemas enforce the aggregate steering UTF-8 byte budget", async () => {
  const { WORKFLOW_STEERING_LIMITS } = await import("../src/shared/workflow.ts");
  const registry = new Registry();
  registry.applyDiscovery([discovered("steering-schema-budget")]);
  const { binding } = bindingFor(registry, "steering-schema-budget");
  const intent = freezeWorkflowRunIntent({ ...FIXTURE_RUN_INTENT, sourceNoteKey: binding.noteKey });
  const captured = await readWorkflowContextRaw(registry, binding, [], [], intent);
  const context = WorkflowContextSnapshotSchema.parse(fallbackWorkflowContext(captured.raw, null));
  const note = { revision: 1, instruction: "a".repeat(3_100), relationship: "steer" as const,
    rationale: "", timestamp: 100 };
  const atLimit = Array.from({ length: 10 }, (_, index) => ({ ...note, revision: index + 1 }));
  atLimit[0]!.instruction += "a".repeat(WORKFLOW_STEERING_LIMITS.bytes - Buffer.byteLength(JSON.stringify(atLimit)));
  assert.ok(atLimit[0]!.instruction.length <= WORKFLOW_STEERING_LIMITS.instruction);
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), WORKFLOW_STEERING_LIMITS.bytes);
  const overLimit = atLimit.map((item, index) => index === 1 ? { ...item, instruction: item.instruction + "a" } : item);
  const unicode = Array.from({ length: 4 }, (_, index) => ({ ...note, revision: index + 1,
    instruction: "界".repeat(3_000) }));
  assert.ok(JSON.stringify(unicode).length < WORKFLOW_STEERING_LIMITS.bytes);
  assert.ok(Buffer.byteLength(JSON.stringify(unicode)) > WORKFLOW_STEERING_LIMITS.bytes);
  for (const [schema, snapshot] of [
    [WorkflowRunIntentSnapshotSchema, intent],
    [WorkflowContextSnapshotSchema, context],
  ] as const) {
    assert.equal(schema.safeParse({ ...snapshot, steering: atLimit, steeringResolvedRevision: 10 }).success, true);
    for (const steering of [overLimit, unicode]) {
      const result = schema.safeParse({ ...snapshot, steering, steeringResolvedRevision: 10 });
      assert.equal(result.success, false, "oversized steering must be rejected by both snapshot boundaries");
      if (!result.success) assert.match(result.error.message, /Workflow steering exceeds 32000 UTF-8 bytes/);
    }
  }
});

test("steering freezes by resolved revision, reaches Personas, and stays out of decisions and compaction", async () => {
  const instruction = "skip the E2E for now, the harness is broken";
  const transcriptPath = join(home, "steering-context.jsonl");
  writeFileSync(transcriptPath, JSON.stringify({ type: "user", uuid: "steering-turn", timestamp: new Date().toISOString(),
    message: { role: "user", content: instruction } }) + "\n");
  const registry = new Registry();
  registry.applyDiscovery([discovered("steering-capture", transcriptPath)]);
  const { session, binding } = bindingFor(registry, "steering-capture");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);
  registry.upsertGoal(session.id, { relationship: "initial", resolvedPromptRevision: 1, pendingPrompts: [] });
  registry.captureAcceptedPrompt(session.id, instruction, binding.noteKey);
  registry.resolveGoal(session.id, { relationship: "steer", resolvedPromptRevision: 2, pendingPrompts: [],
    rationale: "The harness is temporarily unavailable" }, ` \t${instruction}\r\n`, 100);
  registry.captureAcceptedPrompt(session.id, "do the smaller one first", binding.noteKey);
  const snapshot = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(snapshot.steeringResolvedRevision, 2);
  assert.deepEqual(snapshot.steering?.map((note) => note.instruction), [instruction]);
  assert.ok(!snapshot.decisions.some((decision) => decision.decision.includes(instruction)));
  const { steering: _steering, steeringResolvedRevision: _cutoff, ...withoutSteering } = snapshot;
  assert.equal(snapshot.fingerprint, workflowRunIntentFingerprint(withoutSteering));
  assert.deepEqual(WorkflowRunIntentSnapshotSchema.parse(snapshot).steering, snapshot.steering);
  registry.resolveGoal(session.id, { relationship: "steer", resolvedPromptRevision: 3, pendingPrompts: [] }, "do the smaller one first", 100);
  const capture = await readWorkflowContextRaw(registry, binding, [], [], snapshot);
  assert.deepEqual(capture.raw.steering, snapshot.steering);
  assert.equal(capture.raw.steeringResolvedRevision, 2);
  assert.equal(readWorkflowIntentSnapshot(registry, binding)!.steering!.length, 2);
  let compactionPrompt = "";
  const context = await compactWorkflowContext(capture.raw, {
    execute: async (prompt) => { compactionPrompt = prompt; return { kind: "ok", value: criteriaFor([HUMAN_ASK]) }; },
    reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
  });
  assert.ok(!compactionPrompt.includes(instruction));
  assert.deepEqual(context.steering, snapshot.steering);
  const persona = { sourcePersonaId: "steering-persona", sourceRevision: 1, name: "Reviewer", description: "",
    guidanceMarkdown: "Review the contract", runner: null, model: null };
  const prompt = buildPersonaPrompt(persona, context);
  const steeringIndex = prompt.indexOf("# Human steering context");
  assert.ok(steeringIndex > prompt.indexOf("Acceptance criteria:"));
  assert.ok(steeringIndex < prompt.indexOf("# Published Persona guidance"));
  const section = prompt.slice(steeringIndex, prompt.indexOf("# Published Persona guidance"));
  assert.ok(section.includes(instruction));
  assert.match(section, /do not add, remove or narrow acceptance criteria/);
  assert.match(section, /legitimately skipped or deferred/);
  assert.match(section, /Frozen through resolved prompt revision 2/);
  assert.ok(!buildPersonaPrompt(persona, { ...context, steering: [], steeringResolvedRevision: 2 }).split("# Published Persona guidance")[0]!.includes("# Human steering context"));
});

test("steering is bounded by count, UTF-8 bytes and the snapshot's remaining serialized budget", async () => {
  const { withWorkflowSteering } = await import("../src/server/workflows/context.ts");
  const { WORKFLOW_EXECUTION_LIMITS, WORKFLOW_STEERING_LIMITS } = await import("../src/shared/workflow.ts");
  const registry = new Registry();
  registry.applyDiscovery([discovered("bounded-steering")]);
  const { session, binding } = bindingFor(registry, "bounded-steering");
  registry.captureAcceptedPrompt(session.id, HUMAN_ASK, binding.noteKey);
  registry.upsertGoal(session.id, { relationship: "initial", resolvedPromptRevision: 1, pendingPrompts: [] });
  for (let i = 0; i < 60; i++) {
    const instruction = `Method ${i}`;
    registry.captureAcceptedPrompt(session.id, instruction, binding.noteKey);
    registry.resolveGoal(session.id, { relationship: "steer", resolvedPromptRevision: i + 2, pendingPrompts: [] }, instruction, 100);
  }
  const snapshot = readWorkflowIntentSnapshot(registry, binding)!;
  assert.equal(snapshot.steering!.length, WORKFLOW_STEERING_LIMITS.count);
  assert.equal(snapshot.steering![0]!.revision, 12);
  const instruction = "界".repeat(4_000);
  for (let i = 62; i < 70; i++) {
    registry.captureAcceptedPrompt(session.id, instruction, binding.noteKey);
    registry.resolveGoal(session.id, { relationship: "steer", resolvedPromptRevision: registry.getGoal(session.id)!.promptRevision,
      pendingPrompts: [] }, instruction, 100);
  }
  const bounded = readWorkflowIntentSnapshot(registry, binding)!;
  assert.ok(bounded.steering!.length < 50);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.steering)) <= WORKFLOW_STEERING_LIMITS.bytes);
  const base = freezeWorkflowRunIntent({ ...FIXTURE_RUN_INTENT, openingAsk: "", steering: [], steeringResolvedRevision: 61 });
  const remaining = WORKFLOW_EXECUTION_LIMITS.contextJsonBytes - Buffer.byteLength(JSON.stringify(base));
  const full = { ...base, openingAsk: "a".repeat(remaining) };
  const dropped = withWorkflowSteering(full, snapshot.steering!, 61);
  assert.deepEqual(dropped.steering, []);
  assert.equal(Buffer.byteLength(JSON.stringify(dropped)), WORKFLOW_EXECUTION_LIMITS.contextJsonBytes);
  assert.doesNotThrow(() => WorkflowRunIntentSnapshotSchema.parse(dropped));
  const store = new WorkflowStore();
  const storedBinding = store.insertBinding({ id: "budget-binding", workflowVersionId: "budget-version",
    noteKey: binding.noteKey, sessionId: session.id, sessionAgent: "claude", sessionName: "Budget",
    sessionCwd: repositoryRoot, sessionRepoRoot: repositoryRoot, triggerMode: "manual", deliveryMode: "preview",
    maxRepairRounds: 3, now: 100 });
  const created = store.createInitialSubmission({ id: "budget-run", binding: storedBinding,
    triggerSource: "manual", triggerKey: "budget-trigger", now: 100, intent: dropped },
  { id: "budget-submission", triggerSource: "manual", triggerKey: "budget-trigger", context: {}, evidence: {}, now: 100 });
  assert.deepEqual(created.run.intent?.steering, []);
  assert.equal(store.getRun("budget-run")?.intentState, "frozen");
  // The additive metadata itself also yields when the pre-feature snapshot has no room.
  const { steering: _notes, steeringResolvedRevision: _revision, ...oldShape } = full;
  oldShape.openingAsk += "a".repeat(WORKFLOW_EXECUTION_LIMITS.contextJsonBytes - Buffer.byteLength(JSON.stringify(oldShape)));
  assert.deepEqual(withWorkflowSteering(oldShape, snapshot.steering!, 61), oldShape);
});

// Editable intent, phase 3 (docs/plans/editable-intent/phase-3-run-adoption.md): a run in progress
// reviews the intent the operator approved. A clicked change is applied to the run with the Goal
// and its log row; any other change leaves the run behind until the operator applies it.

const ASK_V1 = "Make the diff link settle once the diff loads";
const ASK_V2 = "Make the diff link settle and keep the keyboard shortcut working";
const ASK_V3 = "Make the diff link settle, keep the shortcut, and say why in the PR";

function setEditableIntent(t: TestContext, enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled }).ok, true);
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: false }));
}

/** A run parked after round 1 against intent version 1, with the live Goal as its basis. */
async function adoptionHarness(t: TestContext, id: string, duringCompaction?: (rawPrompt: string) => void) {
  setEditableIntent(t, true);
  const compacted: string[] = [];
  const h = await repairHarness(t, id, async (raw) => {
    compacted.push(raw.primaryGoal.rawPrompt);
    duringCompaction?.(raw.primaryGoal.rawPrompt);
    return compactWorkflowContext(raw, {
      runner: "claude",
      model: "fake",
      execute: async () => ({ kind: "ok", value: criteriaFor([`Satisfies: ${raw.primaryGoal.rawPrompt}`]) }),
      reconcile: async () => ({ kind: "ok", value: { criterionMappings: [] } }),
    });
  });
  h.liveGoal.value = true;
  seedGoal(h.registry, id, {
    objective: ASK_V1, text: ASK_V1, objectiveVersion: 1, relationship: "replace", pendingPrompts: [],
  });
  const submitted = await h.manager.submit(h.binding.id, { requestId: "round-1" });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) throw new Error("the run did not start");
  const runId = submitted.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_session", "round 1 never parked for repair");
  assert.equal(h.store.getRun(runId)?.intent?.intentSource?.objectiveVersion, 1);
  const creation = () => openDb().prepare("SELECT intent_json, run_criteria_json FROM workflow_runs WHERE id = ?")
    .get(runId) as { intent_json: string; run_criteria_json: string | null };
  const repair = async (round: number) => {
    h.rounds.n = round;
    const repaired = await h.manager.resubmit(runId, { requestId: `round-${round}` });
    assert.equal(repaired.ok, true, `round ${round} was refused`);
    await waitFor(
      () => h.store.latestSubmission(runId)?.round === round && h.store.getRun(runId)?.status === "waiting_for_session",
      `round ${round} never parked for repair`,
    );
    return WorkflowContextSnapshotSchema.parse(h.store.latestSubmission(runId)!.context);
  };
  const newestChange = () => loadSessionIntentChanges(h.binding.noteKey)[0]!;
  return { ...h, runId, compacted, creation, repair, newestChange };
}

const human = { actor: "human" as const, surface: "browser" as const };

test("a clicked edit applies the new intent to the run in progress, with the Goal and its log row", async (t) => {
  const h = await adoptionHarness(t, "adopt-clicked-edit");
  const before = h.creation();
  assert.deepEqual(h.compacted, [ASK_V1]);

  const edited = editIntent(h.registry, "adopt-clicked-edit", { objective: ASK_V2, expectedObjectiveVersion: 1 }, human);
  assert.equal(edited.ok, true);
  const change = h.newestChange();
  assert.equal(change.objectiveVersion, 2);
  const adoptions = h.store.listRunIntentAdoptions(h.runId);
  assert.deepEqual(adoptions.map(({ createdAt: _at, ...rest }) => rest), [{
    sequence: 1, objectiveVersion: 2, changeId: change.id, actor: "human", surface: "browser", afterRound: 1,
  }]);
  assert.ok(h.store.listEvents(h.runId).some((event) => event.kind === "intent_adopted"));
  const adopted = h.store.getRun(h.runId)!;
  assert.equal(adopted.intentState, "frozen");
  assert.equal(adopted.intent?.rawGoal, ASK_V2);
  assert.equal(adopted.intent?.intentSource?.objectiveVersion, 2);
  assert.equal(adopted.criteria, null, "the adopted intent has no criteria until its first round compacts them");
  assert.deepEqual(adopted.intentAdoption && { ...adopted.intentAdoption, createdAt: 0 },
    { sequence: 1, objectiveVersion: 2, afterRound: 1, createdAt: 0 });
  assert.deepEqual(h.creation(), before, "the intent a run was created with stays write-once");

  const round2 = await h.repair(2);
  assert.equal(round2.primaryGoal.rawPrompt, ASK_V2);
  assert.equal(round2.primaryGoal.intentSource?.objectiveVersion, 2);
  assert.deepEqual(h.compacted, [ASK_V1, ASK_V2], "the adopted intent is compacted once, in its first round");
  const criteria = h.store.getRun(h.runId)!.criteria;
  assert.deepEqual(criteria?.acceptanceCriteria, [`Satisfies: ${ASK_V2}`]);
  assert.deepEqual(h.creation(), before, "criteria for an adopted intent are stored on its adoption");

  const round3 = await h.repair(3);
  assert.deepEqual(h.compacted, [ASK_V1, ASK_V2], "a later round reuses the adopted intent's criteria");
  assert.deepEqual(round3.canonicalCriteria, round2.canonicalCriteria);
  assert.equal(round3.primaryGoal.intentSource?.objectiveVersion, 2);

  // With the preview off nothing more is applied, and what was applied stays in force.
  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: false });
  assert.equal(editIntent(h.registry, "adopt-clicked-edit", { objective: ASK_V3, expectedObjectiveVersion: 2 }, human).ok, true);
  assert.equal(h.store.listRunIntentAdoptions(h.runId).length, 1);
  assert.equal(h.store.getRun(h.runId)?.intent?.rawGoal, ASK_V2);
  const read = readSessionIntent(h.registry, "adopt-clicked-edit", testRouterForManager(h.manager, h.registry))!;
  assert.partialDeepStrictEqual(read.runs, [{ runId: h.runId, reviewingVersion: 2, liveVersion: 3, behind: true, canApply: false }]);
  const refusedOff = h.manager.adoptIntent(h.runId, 3, human);
  assert.equal(refusedOff.ok, true, "the manager itself is not the flag gate: the route is");
});

test("an intent change that cannot be applied to a run writes nothing at all", async (t) => {
  const h = await adoptionHarness(t, "adopt-rollback");
  const changes = loadSessionIntentChanges(h.binding.noteKey).length;
  h.store.adoptRunIntent = () => { throw new Error("adoption insert failed"); };
  assert.throws(
    () => editIntent(h.registry, "adopt-rollback", { objective: ASK_V2, expectedObjectiveVersion: 1 }, human),
    /adoption insert failed/,
  );
  assert.equal(h.registry.getGoal("adopt-rollback")?.objectiveVersion, 1);
  assert.equal(h.registry.getGoal("adopt-rollback")?.objective, ASK_V1);
  assert.equal(loadSessionIntentChanges(h.binding.noteKey).length, changes, "no log row outlives the failed adoption");
  const stored = openDb().prepare("SELECT objective, objective_version FROM session_goals WHERE note_key = ?")
    .get(h.binding.noteKey) as { objective: string; objective_version: number };
  assert.deepEqual({ ...stored }, { objective: ASK_V1, objective_version: 1 });
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM workflow_run_intent_adoptions WHERE run_id = ?")
    .get(h.runId)?.n, 0);
});

test("a change made without the operator's click leaves the run behind until it is applied", async (t) => {
  const h = await adoptionHarness(t, "adopt-unclicked");
  h.registry.applyIntentChange("adopt-unclicked", {
    patch: { objective: ASK_V2, text: ASK_V2, objectiveVersion: 2, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  assert.equal(h.newestChange().clicked, false);
  assert.deepEqual(h.store.listRunIntentAdoptions(h.runId), []);
  assert.equal(h.store.getRun(h.runId)?.intent?.rawGoal, ASK_V1, "the run reviews what it reviewed before");
  assert.equal(h.store.getRun(h.runId)?.intentAdoption, undefined);
  const read = readSessionIntent(h.registry, "adopt-unclicked", testRouterForManager(h.manager, h.registry))!;
  assert.partialDeepStrictEqual(read.runs, [{
    runId: h.runId, frozen: true, reviewingVersion: 1, liveVersion: 2, behind: true, canApply: true, adoptions: 0,
  }]);

  assert.deepEqual(h.manager.adoptIntent("no-such-run", 2, human), { ok: false, status: 404, error: INTENT_ADOPT_ERRORS.noRun });
  assert.deepEqual(h.manager.adoptIntent(h.runId, 1, human), { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.stale });
  const applied = h.manager.adoptIntent(h.runId, 2, human);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.partialDeepStrictEqual(applied.adoption, {
    sequence: 1, objectiveVersion: 2, changeId: h.newestChange().id, actor: "human", surface: "browser", afterRound: 1,
  });
  assert.equal(applied.run.intent?.rawGoal, ASK_V2);
  assert.deepEqual(h.manager.adoptIntent(h.runId, 2, human), { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.current });
  assert.partialDeepStrictEqual(readSessionIntent(h.registry, "adopt-unclicked", testRouterForManager(h.manager, h.registry))!.runs,
    [{ reviewingVersion: 2, liveVersion: 2, behind: false, canApply: false, adoptions: 1 }]);
  const round2 = await h.repair(2);
  assert.equal(round2.primaryGoal.rawPrompt, ASK_V2);

  // A revert is the operator's click: it reaches the run like an edit.
  h.registry.applyIntentChange("adopt-unclicked", {
    patch: { objective: ASK_V3, text: ASK_V3, objectiveVersion: 3, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  const unclicked = h.newestChange();
  const reverted = editIntent(h.registry, "adopt-unclicked", { revertChangeId: unclicked.id, expectedObjectiveVersion: 3 }, human);
  assert.equal(reverted.ok, true);
  const revert = h.newestChange();
  assert.equal(revert.origin, "revert");
  assert.partialDeepStrictEqual(h.store.listRunIntentAdoptions(h.runId).at(-1), {
    sequence: 2, objectiveVersion: 4, changeId: revert.id, afterRound: 2,
  });
  assert.equal(h.store.getRun(h.runId)?.intent?.rawGoal, ASK_V2);
});

test("a confirmed relayed amendment applies to no run", async (t) => {
  const h = await adoptionHarness(t, "adopt-relayed");
  const prepared = h.registry.prepareConfirmedAmendment("adopt-relayed", "Keep the keyboard shortcut working",
    ASK_V2, "other-session", "review-1");
  inSessionGoalTransaction(() => { prepared.persist(); });
  prepared.publish();
  assert.equal(h.newestChange().origin, "relayed_amendment");
  assert.deepEqual(h.store.listRunIntentAdoptions(h.runId), []);
  assert.equal(h.store.getRun(h.runId)?.intent?.rawGoal, ASK_V1);
});

test("an intent is applied only to a live run that froze its own", async (t) => {
  const h = await adoptionHarness(t, "adopt-refusals");
  const frozen = h.store.getRun(h.runId)!.intent!;
  const { fingerprint: _f, ...input } = frozen;
  const next = freezeWorkflowRunIntent({ ...input, rawGoal: ASK_V2, intentSource: { ...frozen.intentSource!, objectiveVersion: 2 } });

  assert.deepEqual(h.store.adoptRunIntent("no-such-run", { intent: next, changeId: null, actor: "human", surface: null }),
    { ok: false, reason: "missing" });
  const db = openDb();
  const original = h.creation();
  db.prepare("UPDATE workflow_runs SET intent_json = NULL, run_criteria_json = NULL WHERE id = ?").run(h.runId);
  assert.equal(h.store.getRun(h.runId)?.intentState, "never_frozen");
  assert.partialDeepStrictEqual(readSessionIntent(h.registry, "adopt-refusals", testRouterForManager(h.manager, h.registry))!.runs,
    [{ runId: h.runId, frozen: false, intentState: "never_frozen" }]);
  assert.deepEqual(h.store.adoptRunIntent(h.runId, { intent: next, changeId: null, actor: "human", surface: null }),
    { ok: false, reason: "not_frozen" });
  h.registry.applyIntentChange("adopt-refusals", {
    patch: { objective: ASK_V2, text: ASK_V2, objectiveVersion: 2, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  assert.deepEqual(h.manager.adoptIntent(h.runId, 2, human), { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.notFrozen });
  db.prepare("UPDATE workflow_runs SET intent_json = ?, run_criteria_json = ? WHERE id = ?")
    .run(original.intent_json, original.run_criteria_json, h.runId);

  // Two halves from different intents never read as one basis.
  assert.equal(h.store.adoptRunIntent(h.runId, { intent: next, changeId: null, actor: "human", surface: null }).ok, true);
  db.prepare("UPDATE workflow_run_intent_adoptions SET criteria_json = ? WHERE run_id = ?").run(original.run_criteria_json, h.runId);
  assert.equal(h.store.getRun(h.runId)?.intentState, "unreadable");
  // A damaged run is neither a legacy run nor current: it says so, and refuses an adoption for its own reason.
  assert.deepEqual(h.manager.adoptIntent(h.runId, 2, human), { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.unreadable });
  assert.partialDeepStrictEqual(readSessionIntent(h.registry, "adopt-refusals", testRouterForManager(h.manager, h.registry))!.runs,
    [{ runId: h.runId, frozen: false, intentState: "unreadable", behind: false, canApply: false }]);
  db.prepare("UPDATE workflow_run_intent_adoptions SET criteria_json = NULL WHERE run_id = ?").run(h.runId);
  assert.equal(h.store.getRun(h.runId)?.intentState, "frozen");

  db.prepare("UPDATE workflow_runs SET status = 'cancelled' WHERE id = ?").run(h.runId);
  assert.deepEqual(h.store.adoptRunIntent(h.runId, { intent: next, changeId: null, actor: "human", surface: null }),
    { ok: false, reason: "finished" });
  assert.deepEqual(h.manager.adoptIntent(h.runId, 2, human), { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.finished });
  assert.equal(h.store.listRunIntentAdoptions(h.runId).length, 1);
});

test("Apply to this run is the operator's, behind the preview, and labelled desktop for an armed click", async (t) => {
  const h = await adoptionHarness(t, "adopt-http");
  const CLICK = "5c1d7e2a-9b3f-4a61-8d2e-7f0a1b2c3d4e";
  const armed: unknown[] = [];
  const app = buildApp({
    registry: h.registry, reviews: new ReviewManager(h.registry), tasks: new TaskManager(h.registry),
    queues: new QueueManager(h.registry), workflows: h.manager,
    authorizeSessionControl: async (input) => {
      armed.push(input);
      return input.requestId === CLICK && input.intentClick === true;
    },
  });
  const operator = { host: "127.0.0.1:7317", "content-type": "application/json" };
  const adopt = (body: unknown, headers: Record<string, string> = operator) =>
    app.request(`/api/workflow-runs/${h.runId}/adopt-intent`, { method: "POST", headers, body: JSON.stringify(body) });
  const unclicked = (version: number, objective: string) => h.registry.applyIntentChange("adopt-http", {
    patch: { objective, text: objective, objectiveVersion: version, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  unclicked(2, ASK_V2);

  assert.equal((await adopt({ expectedObjectiveVersion: 2 }, { ...operator, "x-harness-token": ensureToken() })).status, 403,
    "a session holding the daemon token is not the operator");
  assert.equal((await adopt({ expectedObjectiveVersion: 2 }, { ...operator, "x-mission-operation-actor": "foreman" })).status, 403);
  assert.equal((await adopt({ expectedObjectiveVersion: "2" })).status, 400);
  assert.equal((await adopt({ expectedObjectiveVersion: 1 })).status, 409);

  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: false });
  const off = await adopt({ expectedObjectiveVersion: 2 });
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "This feature is disabled.", feature: EDITABLE_INTENT_FLAG_ID });
  assert.deepEqual(h.store.listRunIntentAdoptions(h.runId), []);
  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: true });

  const browser = await adopt({ expectedObjectiveVersion: 2, intentClick: "7d2a51f0-8f3c-4a91-b0d4-2b8e6f3c1a90" });
  assert.equal(browser.status, 200);
  const body = await browser.json() as { adoption: { surface: string; objectiveVersion: number }; run: { intent: { rawGoal: string } } };
  assert.partialDeepStrictEqual(body, { adoption: { surface: "browser", objectiveVersion: 2 }, run: { intent: { rawGoal: ASK_V2 } } });
  assert.equal((await adopt({ expectedObjectiveVersion: 2 })).status, 409, "a run that is current has nothing to apply");

  unclicked(3, ASK_V3);
  const desktop = await adopt({ expectedObjectiveVersion: 3, intentClick: CLICK });
  assert.equal(desktop.status, 200);
  assert.partialDeepStrictEqual(h.store.listRunIntentAdoptions(h.runId), [
    { sequence: 1, surface: "browser" }, { sequence: 2, objectiveVersion: 3, surface: "desktop", actor: "human" },
  ]);
  assert.deepEqual(armed.at(-1), { requestId: CLICK, enabled: true, sessionId: "adopt-http", intentClick: true });
  assert.equal((await app.request("/api/workflow-runs/no-such-run/adopt-intent", {
    method: "POST", headers: operator, body: JSON.stringify({ expectedObjectiveVersion: 3 }),
  })).status, 404);
});

test("an accepted intent card applies to the run like an edit", async (t) => {
  const h = await adoptionHarness(t, "adopt-card");
  // The accept route's write (`intentProposalAcceptance`): a clicked change, labelled by surface.
  h.registry.applyIntentChange("adopt-card", {
    patch: { objective: ASK_V2, text: ASK_V2, objectiveVersion: 2, relationship: "replace", pendingPrompts: [] },
    origin: "proposal_accepted", source: "classifier", actor: "human", surface: "desktop", clicked: true,
    operatorConfirmed: true,
  });
  const change = h.newestChange();
  assert.deepEqual([change.origin, change.clicked], ["proposal_accepted", true]);
  assert.partialDeepStrictEqual(h.store.listRunIntentAdoptions(h.runId), [
    { sequence: 1, objectiveVersion: 2, changeId: change.id, actor: "human", surface: "desktop", afterRound: 1 },
  ]);
  assert.equal(h.store.getRun(h.runId)?.intent?.rawGoal, ASK_V2);
});

test("with the preview off a run's detail carries no intent currency, and adoptions already written stay listed", async (t) => {
  const h = await adoptionHarness(t, "adopt-flag-off-detail");
  const detail = () => {
    const found = h.manager.run(h.runId);
    assert.equal(found.kind, "found");
    return found.kind === "found" ? found.detail : assert.fail("the run is missing");
  };
  // The Goal moves with no click while the preview is off, as a classifier amendment does today.
  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: false });
  h.registry.applyIntentChange("adopt-flag-off-detail", {
    patch: { objective: ASK_V2, text: ASK_V2, objectiveVersion: 2, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  assert.equal(detail().intentCurrency, null, "no Behind state without the preview");
  assert.deepEqual(detail().intentAdoptions, []);

  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: true });
  assert.deepEqual(detail().intentCurrency, { reviewingVersion: 1, liveVersion: 2, behind: true, canApply: true });
  assert.equal(h.manager.adoptIntent(h.runId, 2, human).ok, true);
  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: false });
  assert.equal(detail().intentCurrency, null);
  assert.partialDeepStrictEqual(detail().intentAdoptions, [{ sequence: 1, objectiveVersion: 2 }]);
  assert.equal(detail().run.intent?.rawGoal, ASK_V2, "an adoption already written stays in force");
});

test("the intent read's runs satisfy the mctl read contract", async (t) => {
  const { HomeDispatchIntentReadSchema } = await import("../src/shared/home-dispatch.ts");
  const h = await adoptionHarness(t, "adopt-read-contract");
  h.registry.applyIntentChange("adopt-read-contract", {
    patch: { objective: ASK_V2, text: ASK_V2, objectiveVersion: 2, relationship: "amend", pendingPrompts: [] },
    origin: "amend_auto", actor: "classifier",
  });
  const read = HomeDispatchIntentReadSchema.parse(readSessionIntent(h.registry, "adopt-read-contract", testRouterForManager(h.manager, h.registry)));
  assert.deepEqual(read.runs, [{
    runId: h.runId, workflowName: "Intent workflow adopt-read-contract", status: "waiting_for_session",
    repoRoot: read.runs[0]!.repoRoot, frozen: true, intentState: "frozen", reviewingVersion: 1, liveVersion: 2, behind: true,
    canApply: true, adoptions: 0,
  }]);
});

test("a session listener that throws cannot keep an applied intent off the run's summary", async (t) => {
  const h = await adoptionHarness(t, "adopt-publish-throws");
  assert.equal(h.store.runSummary(h.runId)?.intentAdoptionSequence, undefined, "a run with no adoption carries none");
  const published: Array<number | undefined> = [];
  let thrown = 0;
  const off = h.registry.subscribe((event) => {
    if (event.type === "session_upsert" && thrown++ === 0) throw new Error("a session listener failed");
    if (event.type === "workflow_run_upsert" && event.run.id === h.runId) published.push(event.run.intentAdoptionSequence);
  });
  t.after(off);
  const edited = editIntent(h.registry, "adopt-publish-throws", { objective: ASK_V2, expectedObjectiveVersion: 1 }, human);
  assert.equal(edited.ok, true);
  assert.ok(thrown > 0, "the session listener never ran");
  assert.deepEqual(published, [1], "the run that adopted the intent was not published");
  assert.equal(h.store.runSummary(h.runId)?.intentAdoptionSequence, 1);
});

test("criteria compacted while a newer intent is applied are kept for the round's own intent", async (t) => {
  let applyDuring: (() => void) | null = null;
  const h = await adoptionHarness(t, "adopt-criteria-race", (prompt) => {
    if (prompt === ASK_V2 && applyDuring) { const apply = applyDuring; applyDuring = null; apply(); }
  });
  assert.equal(editIntent(h.registry, "adopt-criteria-race", { objective: ASK_V2, expectedObjectiveVersion: 1 }, human).ok, true);
  // Round 2 compacts version 2; the operator applies version 3 while it does.
  applyDuring = () => assert.equal(
    editIntent(h.registry, "adopt-criteria-race", { objective: ASK_V3, expectedObjectiveVersion: 2 }, human).ok, true);
  const round2 = await h.repair(2);
  assert.equal(round2.primaryGoal.rawPrompt, ASK_V2);
  assert.deepEqual(h.store.listRunIntentAdoptions(h.runId).map((adoption) => [adoption.sequence, adoption.afterRound]), [[1, 1], [2, 2]]);
  const stored = openDb().prepare(
    "SELECT criteria_json FROM workflow_run_intent_adoptions WHERE run_id = ? AND sequence = 1",
  ).get(h.runId) as { criteria_json: string | null };
  assert.ok(stored.criteria_json, "round 2's criteria were not kept for its own intent");
  assert.deepEqual(h.store.getRunForRound(h.runId, 2)?.criteria?.acceptanceCriteria, [`Satisfies: ${ASK_V2}`]);
  assert.deepEqual(round2.canonicalCriteria, h.store.getRunForRound(h.runId, 2)?.criteria?.canonicalCriteria);
  // The next round compacts the newer intent once, onto its own adoption.
  const round3 = await h.repair(3);
  assert.equal(round3.primaryGoal.rawPrompt, ASK_V3);
  assert.deepEqual(h.compacted, [ASK_V1, ASK_V2, ASK_V3]);
  assert.deepEqual(h.store.getRun(h.runId)?.criteria?.acceptanceCriteria, [`Satisfies: ${ASK_V3}`]);
});

test("a round is judged against the intent it began with, and an adoption applies from the next round", async (t) => {
  const h = await adoptionHarness(t, "adopt-round-pin");
  const edited = editIntent(h.registry, "adopt-round-pin", { objective: ASK_V2, expectedObjectiveVersion: 1 }, human);
  assert.equal(edited.ok, true);
  // Written after round 1 was reserved: every segment of round 1 keeps version 1, round 2 on reads version 2.
  assert.equal(h.store.listRunIntentAdoptions(h.runId)[0]?.afterRound, 1);
  const round1 = h.store.getRunForRound(h.runId, 1)!;
  assert.equal(round1.intent?.rawGoal, ASK_V1);
  assert.equal(round1.intent?.intentSource?.objectiveVersion, 1);
  assert.equal(round1.intentAdoption, undefined);
  assert.ok(round1.criteria, "round 1 keeps the criteria its intent was compacted to");
  const round2 = h.store.getRunForRound(h.runId, 2)!;
  assert.equal(round2.intent?.rawGoal, ASK_V2);
  assert.equal(round2.intentAdoption?.sequence, 1);
  assert.deepEqual(h.store.getRunForRound(h.runId, 2)?.intent, h.store.getRun(h.runId)?.intent);

  // A second adoption after round 2 began leaves round 2 on version 2.
  await h.repair(2);
  assert.equal(editIntent(h.registry, "adopt-round-pin", { objective: ASK_V3, expectedObjectiveVersion: 2 }, human).ok, true);
  assert.equal(h.store.getRunForRound(h.runId, 2)?.intent?.rawGoal, ASK_V2);
  assert.equal(h.store.getRunForRound(h.runId, 3)?.intent?.rawGoal, ASK_V3);
  const round3 = await h.repair(3);
  assert.equal(round3.primaryGoal.rawPrompt, ASK_V3);
});

for (const { label, note, edited, eligible, leaveBlocked = false } of [
  { label: "alone does not invalidate its own submission", note: "", edited: false, eligible: false },
  { label: "with operator context requires a fresh review", note: "Also review the new requirement", edited: false, eligible: true },
  { label: "with an edited question and no extra text requires a fresh review", note: "", edited: true, eligible: true },
  { label: "form keeps an exact Leave blocked answer decision-eligible", note: "", edited: false, eligible: true, leaveBlocked: true },
]) {
  test(`verified recovery retry ${label}`, async t => {
    const { recoveryChoicesFor } = await import("../src/shared/workflow-recovery-moves.ts");
    const { formatResponse, decisionLead } = await import("../src/shared/review-item.ts");
    let calls = 0;
    const h = await repairHarness(t, "operational-retry-" + (leaveBlocked ? "leave" : edited ? "edited" : note.length), async raw => fallbackWorkflowContext(raw, null),
      undefined, { check: "upstream", engine: {
        workflowPolicy: () => ({ ...getWorkflowPolicy(), checksEnabled: true }),
        workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), defaultCommand: ["node", "--version"], onUnavailable: "block", maxRuns: 2 }),
        checkDeps: () => ({ execute: async () => ++calls === 1 ? { kind: "unavailable", note: "fixture unavailable" }
          : { kind: "exited", exitCode: 0, output: "verified", truncatedBytes: 0 } }),
      } });
    const reviews = new ReviewManager(h.registry);
    const app = buildApp({ registry: h.registry, reviews, tasks: new TaskManager(h.registry),
      queues: new QueueManager(h.registry), workflows: h.manager, authorizeWorkflowDecision: async () => true });
    const initial = await h.manager.submit(h.binding.id, { requestId: "initial" }, Date.now() - 1000);
    assert.ok(initial.ok);
    const { run, submission } = initial.value;
    await waitFor(() => h.store.getRun(run.id)?.status === "blocked", "expected a recoverable check failure");
    const found = h.manager.run(run.id);
    assert.equal(found.kind, "found");
    const offer = recoveryChoicesFor(found.detail);
    assert.ok(offer?.ask);
    const retry = offer.choices[0]!;
    assert.equal(retry.mode, "session");
    assert.equal(retry.kind, "retry");
    const form = requestInputReview(offer.ask);
    if (edited) form.decisions![0]!.question = "Retry and include the new requirement in this review?";
    const review = reviews.create(h.binding.sessionId!, "input", form.title, form.body, form.decisions!,
      { workflowDecisionEligible: true, snoozable: true });
    const decision = form.decisions![0]!;
    const option = decision.options.find(item => item.label === (leaveBlocked ? "Leave blocked" : retry.label));
    assert.ok(option);
    const selections = [{ decisionId: decision.id, selected: [option.id], other: note || null }];
    const response = formatResponse(form.decisions!, selections, decisionLead("input"));
    const resolved = await app.request(`/api/reviews/${review.id}/resolve`, {
      method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ action: "answer", by: "human", selections, response,
        workflowDecisionRequestId: "f2345678-1234-4234-8234-123456789abc" }),
    });
    assert.equal(resolved.status, 200);
    assert.equal(loadReview(review.id)?.workflowDecisionVerified, true);
    assert.equal(loadReview(review.id)?.workflowDecisionEligible, eligible);
    if (leaveBlocked) {
      assert.equal(loadReview(review.id)?.response, response);
      assert.equal(h.store.getRun(run.id)?.status, "blocked");
      assert.equal(calls, 1);
      return;
    }
    assert.ok(h.manager.retry(run.id, { requestId: retry.request.parameters.requestId }).ok);
    await waitFor(() => h.store.getRun(run.id)?.status === "waiting_for_session", "retry did not settle");
    assert.equal(h.store.getRun(run.id)?.currentPhase, eligible ? WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE : "persona_feedback");
    assert.deepEqual(h.store.getSubmission(submission.id)?.context, submission.context);
  });
}
