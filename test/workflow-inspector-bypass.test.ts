import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowInspectorGateState } from "../src/shared/workflow.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: Inspector-only repair is a narrow, published bypass. It may advance
// only to a genuinely new PR head, creates no Persona attempt, and leaves enough audit
// to prove exactly which failed head and findings were bypassed.
const home = tempDir("mission-workflow-inspector-bypass-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { DB_PATH } = await import("../src/server/config.ts");
assert.equal(
  DB_PATH,
  join(home, "harness.db"),
  "refusing to seed the Inspector bypass fixture outside its disposable home",
);

const {
  closeDb,
  adoptInspectorPr,
  getInspectorPr,
  openDb,
  updateInspectorPr,
  upsertInspectorComment,
} = await import("../src/server/db.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { Registry } = await import("../src/server/registry.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { priorFindingFingerprintAudit } = await import("../src/server/workflows/finding-audit.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { goldenWorkflowContext } = await import("./helpers/workflow-telemetry.ts");

const db = openDb();
setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
const policy = JSON.stringify({
  kind: "inspector",
  onFindings: "inspector_only",
  missingPrAction: "wait",
});
const defaults = JSON.stringify({
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 1,
});
const graph = JSON.stringify({
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ],
  edges: [],
});
db.prepare(
  `INSERT INTO workflow_definitions (
     id, name, normalized_name, description, draft_graph_json, completion_policy_json,
     binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
   ) VALUES ('w', 'Bypass', 'bypass', '', ?, ?, ?, 1, 'v', NULL, 1, 1)`,
).run(graph, policy, defaults);
db.prepare(
  `INSERT INTO workflow_versions (
     id, workflow_id, version, source_draft_revision, graph_json,
     completion_policy_json, binding_defaults_json, published_at
   ) VALUES ('v', 'w', 1, 1, ?, ?, ?, 1)`,
).run(graph, policy, defaults);

const store = new WorkflowStore(db);
adoptInspectorPr({
  key: "owner/repo#44",
  url: "https://github.com/owner/repo/pull/44",
  owner: "owner",
  repo: "repo",
  number: 44,
  repoRoot: "/repo",
  cwd: "/repo",
  sessionId: "session",
  source: "hook",
  state: "open",
  headSha: null,
  reviewPosture: "live",
  round: 1,
  lastReviewedAt: null,
  lastError: null,
  failCount: 0,
  lastFailKind: null,
  nextAttemptAt: null,
  lastAttemptSha: null,
  mergedAt: null,
  mergeBlock: null,
  observedHeadSha: null,
  observedState: null,
  observedAt: null,
  headRefName: null,
  title: null,
  adoptedAt: 1,
  updatedAt: 1,
});
const binding = store.insertBinding({
  id: "b",
  workflowVersionId: "v",
  noteKey: "agent-session",
  sessionId: "session",
  sessionAgent: "claude",
  sessionName: "work",
  sessionCwd: "/repo",
  sessionRepoRoot: "/repo",
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 1,
  now: 1,
});
store.createInitialSubmission(
  { id: "run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "manual:b:first", now: 2 },
  {
    id: "full-1",
    triggerSource: "manual",
    triggerKey: "manual:b:first",
    context: workflowJson(goldenWorkflowContext),
    evidence: workflowJson(goldenWorkflowContext.evidence),
    now: 2,
  },
);
const initial: WorkflowInspectorGateState = {
  prKey: "owner/repo#44",
  prUrl: "https://github.com/owner/repo/pull/44",
  targetHeadSha: "old-head",
  failedHeadSha: "old-head",
  enteredAt: 2,
  lastObservedAt: 3,
  observedHeadSha: "old-head",
  reviewPosture: "live",
  waitReason: "findings",
  findingFingerprints: ["finding-a"],
};
store.setSubmissionState("full-1", "completed", 3);
db.prepare(`UPDATE workflow_submissions SET pr_head_sha = 'old-head' WHERE id = 'full-1'`).run();
store.setRunState("run", "waiting_for_new_head", "inspector_findings", initial as never, 3);

test("large bypass audits retain identity without exceeding event limits", () => {
  const fingerprints = Array.from(
    { length: 2_000 },
    (_, index) => `${index.toString(16).padStart(64, "0")}`,
  );
  const audit = priorFindingFingerprintAudit(fingerprints);
  assert.equal(audit.priorFindingFingerprints.length, 100);
  assert.equal(audit.priorFindingFingerprintsTruncated, true);
  assert.equal(audit.priorFindingFingerprintCount, fingerprints.length);
  assert.match(audit.priorFindingFingerprintsSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(audit), "utf8") < 64_000);
});

test("same-head retry fails closed and a new head creates an attempt-free audited submission", () => {
  const same = store.createInspectorOnlySubmission({
    id: "same-head",
    runId: "run",
    triggerKey: "inspector-head:run:old-head",
    newHeadSha: "old-head",
    failedHeadSha: "old-head",
    priorFindingFingerprints: ["finding-a"],
    bypassReason: "Published Inspector-only findings policy",
    expectedState: initial,
    state: initial,
    now: 4,
  });
  assert.equal(same, null);

  const nextState: WorkflowInspectorGateState = {
    ...initial,
    targetHeadSha: "new-head",
    observedHeadSha: "new-head",
    waitReason: "review_pending",
  };
  const created = store.createInspectorOnlySubmission({
    id: "inspector-only-1",
    runId: "run",
    triggerKey: "inspector-head:run:new-head",
    newHeadSha: "new-head",
    failedHeadSha: "old-head",
    priorFindingFingerprints: ["finding-a"],
    bypassReason: "Published Inspector-only findings policy",
    expectedState: initial,
    state: nextState,
    now: 5,
  });
  assert.ok(created);
  assert.equal(created.submission.mode, "inspector_only");
  assert.equal(created.submission.status, "completed");
  assert.equal(created.submission.prHeadSha, "new-head");
  assert.equal(store.listAttempts(created.submission.id).length, 0);
  assert.equal(store.runSummary("run")?.bypassedPersonaReview, true);
  const audit = store.listEvents("run").find((event) => event.kind === "inspector_persona_bypass_used");
  assert.deepEqual(audit?.payload, {
    submissionId: "inspector-only-1",
    failedHeadSha: "old-head",
    newHeadSha: "new-head",
    priorFindingFingerprints: ["finding-a"],
    bypassReason: "Published Inspector-only findings policy",
  });
});

test("repeat findings survive a failed readback and cannot reuse any reviewed head", async t => {
  const current = store.getRun("run")!.gateState as unknown as WorkflowInspectorGateState;
  const findingsAgain: WorkflowInspectorGateState = {
    ...current,
    failedHeadSha: "new-head",
    waitReason: "findings",
    findingFingerprints: ["finding-b"],
  };
  const waiting = store.updateInspectorGate({
    runId: "run",
    expectedState: current,
    state: findingsAgain,
    status: "waiting_for_new_head",
    phase: "inspector_findings",
    now: 6,
  });
  assert.ok(waiting);
  const manager = new WorkflowManager(new Registry(), store);
  const writing = { version: 1 as const, source: "shipped" as const, digest: "0".repeat(64), markdown: "Review the change." };
  t.mock.method(manager.pullRequestWriting, "reviewed", () => ({
    kind: "reviewed", draft: {
      repoSlot: "repo-01", repoRoot: "/repo", checkout: "/repo", writing, candidate: { title: "Reviewed PR", body: "Evidence" },
    },
  }));
  t.mock.method(manager.pullRequestWriting, "readback", async () => ({
    kind: "unavailable", detail: "GitHub readback unavailable.",
  }));
  await (manager as unknown as {
    evaluateInspectorGate(id: string, observation: null): Promise<void>;
  }).evaluateInspectorGate("run", null);
  assert.ok(store.listEvents("run").some(event => event.kind === "pull_request_readback_unverified"));
  assert.equal(store.getRun("run")?.status, "waiting_for_new_head");
  assert.equal(store.getRun("run")?.currentPhase, "inspector_findings");
  await manager.stop();

  const reused = store.createInspectorOnlySubmission({
    id: "reused",
    runId: "run",
    triggerKey: "inspector-head:run:old-head-again",
    newHeadSha: "old-head",
    failedHeadSha: "new-head",
    priorFindingFingerprints: ["finding-b"],
    bypassReason: "Published Inspector-only findings policy",
    expectedState: findingsAgain,
    state: { ...findingsAgain, targetHeadSha: "old-head" },
    now: 7,
  });
  assert.equal(reused, null, "a prior full-workflow head cannot be recycled");

  const capped = store.createInspectorOnlySubmission({
    id: "over-cap",
    runId: "run",
    triggerKey: "inspector-head:run:newer-head",
    newHeadSha: "newer-head",
    failedHeadSha: "new-head",
    priorFindingFingerprints: ["finding-b"],
    bypassReason: "Published Inspector-only findings policy",
    expectedState: findingsAgain,
    state: { ...findingsAgain, targetHeadSha: "newer-head" },
    now: 8,
  });
  assert.equal(capped, null, "round 2 already exceeds maxRepairRounds 1");
});

test("a refused Inspector-only feedback retry returns to the new-head wait", () => {
  const current = store.getRun("run")!.gateState as unknown as WorkflowInspectorGateState;
  const delivery = store.prepareDelivery({
    id: "inspector-feedback-retry",
    runId: "run",
    submissionId: "inspector-only-1",
    kind: "inspector_feedback",
    sessionId: "session",
    noteKey: "agent-session",
    payload: "repair the current Inspector findings",
    payloadSha256: "a".repeat(64),
  }, 8).delivery;
  assert.equal(store.claimDeliverySend(delivery.id, false, 9)?.state, "sending");
  assert.equal(store.finishDeliverySend(delivery.id, "refused", "pane_blocked", 10)?.state, "refused");
  store.setRunState("run", "blocked", "delivery_refused", current as never, 10);

  assert.equal(store.claimDeliverySend(delivery.id, true, 11)?.state, "sending");
  const confirmed = store.confirmDeliverySend(delivery.id, null, false, 12);
  assert.ok(confirmed);
  assert.equal(store.getRun("run")?.status, "waiting_for_new_head");
  assert.deepEqual(store.getRun("run")?.gateState, current);
});

test("uncertain Inspector-only feedback cannot escape policy and confirmed delivery resumes the new-head wait", async () => {
  const current = store.getRun("run")!.gateState as unknown as WorkflowInspectorGateState;
  const delivery = store.prepareDelivery({
    id: "inspector-feedback-uncertain",
    runId: "run",
    submissionId: "full-1",
    kind: "inspector_feedback",
    sessionId: "session",
    noteKey: "agent-session",
    payload: "repair packet whose send result was lost",
    payloadSha256: "b".repeat(64),
  }, 13).delivery;
  store.claimDeliverySend(delivery.id, false, 14);
  store.finishDeliverySend(delivery.id, "uncertain", "daemon_restarted", 15);
  store.setRunState("run", "blocked", "delivery_uncertain", current as never, 15);

  const manager = new WorkflowManager(new Registry(), store);
  const beforeDiscard = store.listSubmissions("run").length;
  const discarded = await manager.resolveDelivery(delivery.id, {
    requestId: "discard-inspector-only",
    resolution: "discard_and_new_round",
    confirmation: "DISCARD AND SEND A NEW REPAIR ROUND",
    expectedSessionId: "session",
    expectedNoteKey: "agent-session",
  }, 16);
  assert.equal(discarded.ok, false);
  if (!discarded.ok) assert.equal(discarded.reason, "invalid_delivery_state");
  assert.equal(store.getDelivery(delivery.id)?.state, "uncertain");
  assert.equal(store.listSubmissions("run").length, beforeDiscard);

  const resolved = store.resolveUncertainDelivery(
    delivery.id,
    "mark_delivered",
    "mark-inspector-delivered",
    17,
  );
  assert.ok(resolved);
  assert.equal(store.getRun("run")?.status, "waiting_for_new_head");
  assert.equal(store.getRun("run")?.currentPhase, "inspector_findings");
  assert.deepEqual(store.getRun("run")?.gateState, current);
  await manager.stop();
});

test("a Foreman completion claim cannot create a full submission during the new-head wait", () => {
  db.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal, updated_at
     ) VALUES ('agent-session', '/repo', 'feature', NULL, NULL, NULL, 12)`,
  ).run();
  db.prepare(
    `INSERT INTO foreman_queue_items (
       id, note_key, seq, intent, state, round, gaps, revision, created_at, updated_at, completed_at
     ) VALUES (
       'inspector-foreman-item', 'agent-session', 0, 'repair findings', 'verified',
       1, '[]', 0, 12, 12, 12
     )`,
  ).run();
  const before = store.listSubmissions("run").length;

  const claim = store.claimForemanCompletion({
    binding,
    intent: FIXTURE_RUN_INTENT,
    completionKind: "drain",
    marker: "inspector-new-head-wait",
    expectedWorkCycle: null,
    summary: "Foreman observed a completed repair.",
    evidenceFingerprint: "foreman-head",
    expectedIntent: null,
    runId: "must-not-create-run",
    submissionId: "must-not-create-submission",
    now: 13,
  });

  assert.equal(claim.result.claimed, true);
  assert.equal(claim.result.state, "blocked");
  assert.equal(claim.result.submissionId, null);
  assert.equal(claim.created, false);
  assert.equal(store.listSubmissions("run").length, before);
  assert.equal(store.getRun("run")?.status, "waiting_for_new_head");
  assert.equal(
    store.listEvents("run").some((event) => event.kind === "workflow_completion_blocked"),
    true,
  );
});

test("PR switching blocks, and full restart requires confirmation before abandoning bypass", async () => {
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "session",
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 44,
    tty: "ttys44",
    terminals: [mkMuxHandle({ paneId: "%44" })],
    startedAt: 1,
  } as DiscoveredSession]);
  registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: "agent-session",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: "%44" },
    prUrl: "https://github.com/owner/repo/pull/45",
    prCreated: true,
  });
  const manager = new WorkflowManager(registry, store, {
    readContextRaw: async (_registry, activeBinding) => {
      const raw = {
        primaryGoal: {
          rawPrompt: "Ship the reviewed change",
          refined: null,
          sourceNoteKey: activeBinding.noteKey,
        },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "newer-head",
          diffFingerprint: "newer-diff",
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
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: activeBinding.noteKey,
          sessionId: activeBinding.sessionId!,
          headSha: "newer-head",
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: "repo-newer",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, null),
  });
  await (manager as unknown as {
    evaluateInspectorGate(id: string, observation: null): Promise<void>;
  }).evaluateInspectorGate("run", null);
  assert.equal(store.getRun("run")?.currentPhase, "inspector_pr_switch_refused");
  const genericResubmit = await manager.resubmit("run", {
    requestId: "generic-escape",
    resubmitUnchanged: false,
  });
  assert.equal(genericResubmit.ok, false);
  if (!genericResubmit.ok) assert.equal(genericResubmit.reason, "run_not_waiting");

  const noConfirmation = await manager.restartFull("run", { requestId: "restart-1" }, 9);
  assert.equal(noConfirmation.ok, false);
  if (!noConfirmation.ok) assert.equal(noConfirmation.reason, "confirmation_required");

  db.prepare(`UPDATE workflow_runs SET max_repair_rounds = 3 WHERE id = 'run'`).run();
  const restarted = await manager.restartFull("run", {
    requestId: "restart-2",
    confirmation: "RESTART FULL WORKFLOW",
  }, 10);
  assert.equal(restarted.ok, true);
  assert.equal(store.latestSubmission("run")?.mode, "full_workflow");
  assert.equal(store.getRun("run")?.gateState, null);
  assert.equal(
    store.listEvents("run").some((event) => event.kind === "inspector_only_abandoned_for_full_restart"),
    true,
  );
  await manager.stop();
});

test("No-Mistakes Review v24 repairs ordinary Inspector findings Inspector-only without rerunning Personas", async () => {
  const builtin = store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID);
  assert.ok(builtin, "No-Mistakes Review built-in must resolve from WorkflowStore");
  assert.equal(builtin.currentVersionId, "builtin-workflow:no-mistakes-review@24");
  const version = store.getWorkflowVersionById(builtin.currentVersionId!);
  assert.ok(version);
  assert.equal(version.version, 24);
  assert.deepEqual(version.completionPolicy, {
    kind: "inspector",
    onFindings: "inspector_only",
    missingPrAction: "wait",
  });

  const failedHead = "a".repeat(40);
  const cleanHead = "b".repeat(40);
  const prKey = "owner/repo#240";
  const prUrl = "https://github.com/owner/repo/pull/240";
  adoptInspectorPr({
    key: prKey,
    url: prUrl,
    owner: "owner",
    repo: "repo",
    number: 240,
    repoRoot: "/repo",
    cwd: "/repo",
    sessionId: "session-nmr",
    source: "hook",
    state: "open",
    headSha: failedHead,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: 100,
    lastError: null,
    failCount: 0,
    lastFailKind: null,
    nextAttemptAt: null,
    lastAttemptSha: failedHead,
    mergedAt: null,
    mergeBlock: null,
    observedHeadSha: failedHead,
    observedState: "OPEN",
    observedAt: 100,
    headRefName: "feature/nmr-v24",
    title: "Built-in v24 Inspector-only test",
    adoptedAt: 90,
    updatedAt: 100,
  });
  upsertInspectorComment({
    id: "nmr-v24-finding-1",
    prKey,
    fingerprint: "nmr-v24-fp-1",
    path: "src/example.ts",
    line: 12,
    title: "Handle empty input",
    body: "Guard against empty input before indexing.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: 100,
    updatedAt: 100,
    githubUrl: `${prUrl}#discussion_r240`,
    postedAt: 100,
  });

  const nmrBinding = store.insertBinding({
    id: "binding-nmr-v24",
    workflowVersionId: version.id,
    noteKey: "agent-nmr-v24",
    sessionId: "session-nmr",
    sessionAgent: "claude",
    sessionName: "nmr-v24-work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "foreman_complete",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 95,
  });
  const nmrContext = {
    ...goldenWorkflowContext,
    evidence: {
      ...goldenWorkflowContext.evidence,
      headSha: failedHead,
      workingTreeDirty: false,
    },
  };
  store.createInitialSubmission(
    {
      id: "run-nmr-v24",
      binding: nmrBinding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "foreman",
      triggerKey: "foreman:nmr-v24:1",
      now: 96,
    },
    {
      id: "sub-nmr-v24-full",
      triggerSource: "foreman",
      triggerKey: "foreman:nmr-v24:1",
      context: workflowJson(nmrContext),
      evidence: workflowJson(nmrContext.evidence),
      now: 96,
    },
  );
  store.setSubmissionState("sub-nmr-v24-full", "completed", 97);
  db.prepare(`UPDATE workflow_submissions SET pr_head_sha = ? WHERE id = 'sub-nmr-v24-full'`).run(failedHead);
  const enteredGate: WorkflowInspectorGateState = {
    prKey,
    prUrl,
    targetHeadSha: null,
    failedHeadSha: null,
    enteredAt: 98,
    lastObservedAt: 100,
    observedHeadSha: failedHead,
    reviewPosture: "live",
    waitReason: "review_pending",
    findingFingerprints: [],
  };
  store.setRunState("run-nmr-v24", "waiting_for_inspector", "inspector_review", enteredGate as never, 98);

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "session-nmr",
    agent: "claude",
    name: "nmr-v24-work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature/nmr-v24",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 240,
    tty: "ttys240",
    terminals: [mkMuxHandle({ paneId: "%240" })],
    startedAt: 90,
  } as DiscoveredSession]);
  const manager = new WorkflowManager(registry, store, {
    resolveCommit: async (_root, sha) => {
      if (sha === failedHead || sha === cleanHead) return sha;
      throw new Error(`unexpected commit ${sha}`);
    },
    resolveCommitTree: async (_root, sha) => (sha === failedHead ? "c".repeat(40) : "d".repeat(40)),
  });
  const evaluate = (observation: {
    prKey: string;
    observedHeadSha: string | null;
    observedAt: number | null;
    observedState: string | null;
    ledger: NonNullable<ReturnType<typeof getInspectorPr>>;
  }) => (manager as unknown as {
    evaluateInspectorGate(id: string, obs: typeof observation): Promise<void>;
  }).evaluateInspectorGate("run-nmr-v24", observation);

  try {
    // 1. Ordinary findings on the pinned head park in waiting_for_new_head under inspector_only.
    await evaluate({
      prKey,
      observedHeadSha: failedHead,
      observedAt: 100,
      observedState: "OPEN",
      ledger: getInspectorPr(prKey)!,
    });
    assert.equal(store.getRun("run-nmr-v24")?.status, "waiting_for_new_head");
    assert.equal(store.getRun("run-nmr-v24")?.currentPhase, "inspector_findings");
    const feedback = store.listDeliveries("run-nmr-v24").find((d) => d.kind === "inspector_feedback");
    assert.ok(feedback);
    assert.match(feedback.payload, /permits bypassing Personas only for this GitHub Inspector repair/);
    assert.equal(store.listSubmissions("run-nmr-v24").length, 1);

    // 2. Re-observing the failed head does not advance or rerun Personas.
    updateInspectorPr(prKey, { observedAt: 101 }, 101);
    await evaluate({
      prKey,
      observedHeadSha: failedHead,
      observedAt: 101,
      observedState: "OPEN",
      ledger: getInspectorPr(prKey)!,
    });
    assert.equal(store.getRun("run-nmr-v24")?.status, "waiting_for_new_head");
    assert.equal(store.listSubmissions("run-nmr-v24").length, 1);

    // 3. Pushing a different head creates an attempt-free inspector_only submission and waits for Inspector.
    updateInspectorPr(prKey, { observedHeadSha: cleanHead, observedState: "OPEN", observedAt: 102 }, 102);
    await evaluate({
      prKey,
      observedHeadSha: cleanHead,
      observedAt: 102,
      observedState: "OPEN",
      ledger: getInspectorPr(prKey)!,
    });
    const submissions = store.listSubmissions("run-nmr-v24");
    assert.deepEqual(submissions.map((s) => s.mode), ["full_workflow", "inspector_only"]);
    assert.equal(submissions[1]!.prHeadSha, cleanHead);
    assert.equal(store.listAttempts(submissions[1]!.id).length, 0);
    assert.equal(store.getRun("run-nmr-v24")?.status, "waiting_for_inspector");
    assert.equal(store.getRun("run-nmr-v24")?.currentPhase, "inspector_review");

    // 4. Only after Inspector resolves findings and posts a live clean review on cleanHead does the run complete.
    upsertInspectorComment({
      id: "nmr-v24-finding-1",
      prKey,
      fingerprint: "nmr-v24-fp-1",
      path: "src/example.ts",
      line: 12,
      title: "Handle empty input",
      body: "Guard against empty input before indexing.",
      severity: "major",
      round: 1,
      status: "resolved",
      replies: 0,
      answeredCommentId: null,
      createdAt: 100,
      updatedAt: 103,
      githubUrl: `${prUrl}#discussion_r240`,
      postedAt: 100,
    });
    updateInspectorPr(
      prKey,
      {
        headSha: cleanHead,
        cleanReviewHeadSha: cleanHead,
        observedHeadSha: cleanHead,
        observedState: "OPEN",
        observedAt: 103,
        reviewPosture: "live",
        round: 2,
      },
      103,
    );
    await evaluate({
      prKey,
      observedHeadSha: cleanHead,
      observedAt: 103,
      observedState: "OPEN",
      ledger: getInspectorPr(prKey)!,
    });
    const completed = store.getRun("run-nmr-v24");
    assert.equal(completed?.status, "completed");
    assert.equal(completed?.currentPhase, "complete");
    assert.equal(completed?.inspectorHeadSha, cleanHead);
    assert.equal(store.listAttemptsForRun("run-nmr-v24").length, 0);
  } finally {
    await manager.stop();
  }
});
