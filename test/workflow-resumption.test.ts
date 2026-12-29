/**
 * What is at stake: a repair round that nobody picks up is a workflow that silently stops.
 *
 * The daemon parks a run in `waiting_for_session` in three places - a Persona failed
 * (`workflows/engine.ts`), a PR handoff was delivered (`preparePr`), or Inspector found
 * something under `restart_workflow` (`handleInspectorFindings`) - and in all three it TYPES a
 * repair packet into the agent's pane. Before this feature the packet ended by asking the model
 * to "signal completion normally", and `claimCompletion` threw that signal away for every
 * binding whose trigger mode is not `foreman_complete`. The agent repaired, reported, and the
 * run waited forever for a human to click Resubmit.
 *
 * Foreman could never be the general answer, which is why the observer exists at all: a
 * `foreman_complete` binding needs Foreman enabled, measured `hooks` + `workQueue` capability,
 * and a `foreman_queues` row with items to retire. A session bound by hand, with no work queue,
 * has none of that - and it is covered below.
 *
 * Every assertion here is the INVERSE of the stall this replaced: where a `manual` version
 * still waits (and must), that is asserted too.
 */
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { InspectorComment, InspectorPr, Session } from "../src/shared/types.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { InjectDeps, PromptWriteGuard } from "../src/server/actions.ts";
import type {
  WorkflowBindingDefaults,
  WorkflowCompletionPolicy,
  WorkflowContextSnapshot,
  WorkflowRunDetail,
  WorkflowResumptionPolicy,
  WorkflowUploadEvidenceLocator,
} from "../src/shared/workflow.ts";
import { runNextMove } from "../src/shared/workflow-recovery-moves.ts";
import { decodeWorkflowRunLifecycle, withInspectorGate } from "../src/shared/workflow-lifecycle.ts";
import type { ResubmitWorkflow } from "../src/shared/protocol.ts";
import {
  manualWorkflowTriggerKey,
  workflowRunResumesItself,
  workflowRunWaitsOnOperator,
} from "../src/shared/workflow.ts";
import { builtinWorkflowVersionId, NO_MISTAKES_REVIEW_WORKFLOW_SLUG } from "../src/shared/builtin-workflow.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { PNG_IMAGE } from "./helpers/llm-image-fixtures.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// MISSION_HOME *is* the state dir. Set before anything that resolves it is imported, which is
// why every server import below is dynamic - a static import would be hoisted above this line.
const home = tempDir("workflow-resumption-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const {
  closeDb,
  adoptInspectorPr,
  openDb,
  upgradeDatabaseToCurrentSchema,
  updateInspectorPr,
  upsertInspectorComment,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { stageAgentWorkflowEvidence, stageUploadedWorkflowEvidenceSync } = await import("../src/server/workflows/images.ts");
const { saveImageUpload } = await import("../src/server/uploads.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
// Browser-safe and imported here on purpose: the notice is only correct if the field the
// DAEMON puts on the detail is the field the browser reads, and asserting the two halves in
// different files is how they drift.
const { runGrantNotice, runRefusedCompletionSentence } =
  await import("../src/web/workflows/run-model.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { PULL_REQUEST_WRITING_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

// Workflow resumption specs cover non-draft workflow progression unless a test enables pull-request-writing.
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });

const db = openDb();

/** Far enough past every `lastActivity` this file writes that `settledIdle` is satisfied. */
const SETTLED = () => Date.now() + 600_000;

const PERSONA_GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    {
      id: "persona",
      kind: "persona",
      position: { x: 100, y: 0 },
      persona: {
        sourcePersonaId: "resume-persona",
        sourceRevision: 1,
        name: "Resume reviewer",
        description: "",
        guidanceMarkdown: "Review.",
        runner: "claude" as const,
        model: "fake",
      },
    },
  ],
  edges: [
    { id: "activate", source: "session", sourcePort: "submitted", target: "persona", targetPort: "activate" },
    { id: "repair", source: "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

const PASS_THROUGH_GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 160, y: 0 } },
  ],
  edges: [
    { id: "done", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" },
  ],
};

/** A persona that always fails, so round 1 really parks in `waiting_for_session`. */
/** Every prompt a judge received, in order, so a test can say what a round was judged against. */
const judgePrompts: string[] = [];

const failingRunner: LlmRunner = {
  id: "claude",
  label: "fake",
  runInThread: null,
  structuredOutput: null,
  sandbox: null,
  price: () => null,
  litter: null,
  killLiveRuns() {},
  async run(prompt: string) {
    judgePrompts.push(prompt);
    return JSON.stringify({
      verdict: "fail",
      summary: "One issue",
      requestedChanges: [{
        basis: "substantive",
        title: "Fix it",
        rationale: "The evidence requires it.",
        evidence: [{ kind: "diff", quote: "bad line" }],
      }],
      confidence: 1,
    });
  },
};

function discovered(over: Partial<DiscoveredSession> & { syntheticId: string }): DiscoveredSession {
  return {
    agent: "claude",
    name: over.syntheticId,
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 4000 + over.syntheticId.length,
    tty: `tty-${over.syntheticId}`,
    terminals: [],
    startedAt: 1,
    ...over,
  } as DiscoveredSession;
}

function seedVersion(
  id: string,
  graph: unknown,
  policy: WorkflowCompletionPolicy,
  defaults: WorkflowBindingDefaults,
  resumptionPolicy: WorkflowResumptionPolicy | null,
): void {
  const graphJson = JSON.stringify(graph);
  const policyJson = JSON.stringify(policy);
  const defaultsJson = JSON.stringify(defaults);
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       resumption_policy, binding_defaults_json, draft_revision, current_version_id,
       archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', ?, ?, ?, 1, ?, NULL, 1, 1)`,
  ).run(`wf-${id}`, `Resume ${id}`, `resume ${id}`, policyJson, resumptionPolicy, defaultsJson, id);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, resumption_policy, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, ?, ?, ?, 1)`,
  ).run(id, `wf-${id}`, graphJson, policyJson, resumptionPolicy, defaultsJson);
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 5_000) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Probe {
  headSha: string | null;
  workingTreeStatus: string[];
  diffFingerprint: string;
  retainedArtifacts?: Array<{ path: string; sha256: string; bytes: number }>;
}

interface Harness {
  registry: InstanceType<typeof Registry>;
  store: InstanceType<typeof WorkflowStore>;
  manager: InstanceType<typeof WorkflowManager>;
  app: ReturnType<typeof buildApp>;
  injected: string[];
  head: { sha: string };
  probe: Probe;
  probedArtifacts: Array<readonly { path: string }[] | undefined>;
  duringProbe: { fn: (() => void | Promise<void>) | null };
  /**
   * The transcript anchor a CAPTURE would read. Deliberately not on `Probe`: the observer's
   * pre-filter is repository-only, and this exists so a test can move the transcript without
   * moving the work and prove the observer stays put.
   */
  transcript: { anchor: number };
  /** The check lease the daemon's runtime would report for a blocked run's check node. */
  checkLease: { live: boolean; attention: string | null };
}

/**
 * One daemon-shaped stack: real Registry, real store, real manager, real HTTP app.
 *
 * The two injected seams are the two that leave the process. `readContextRaw` stands in for
 * the git + transcript read a capture does, and `readEvidenceProbe` for the cheap `git
 * rev-parse` / `git status` / `stat` the observer does. They are kept CONSISTENT on purpose:
 * `probe` is what the observer will read next, and moving `head.sha` moves both, exactly as a
 * real commit would.
 */
function harness(
  sessionId: string,
  resumptionIntervalMs?: number,
  cwd = "/repo",
  parkedReminderMs?: number,
  sourceBase?: string,
  readBase?: () => Promise<void>,
): Harness {
  const registry = new Registry();
  registry.applyDiscovery([discovered({
    syntheticId: sessionId,
    cwd,
    gitRoot: cwd,
    repoRoot: cwd,
    terminals: [mkMuxHandle({ paneId: `%${sessionId.length}` })],
  })]);
  const queues = new QueueManager(registry);
  const personas = new PersonaManager(registry);
  const store = new WorkflowStore();
  const injected: string[] = [];
  const head = { sha: "head-1" };
  const probe: Probe = { headSha: "head-1", workingTreeStatus: [], diffFingerprint: "content-1" };
  const probedArtifacts: Harness["probedArtifacts"] = [];
  /** Run once inside the next repository read. See `readEvidenceProbe` below. */
  const duringProbe: Harness["duringProbe"] = { fn: null };
  const transcript = { anchor: 0 };
  const checkLease: Harness["checkLease"] = { live: false, attention: null };
  const manager = new WorkflowManager(registry, store, {
    queueManager: queues,
    unresolvedCheckLease: () => checkLease.live,
    checkCleanupAttention: () => checkLease.attention,
    requireSkill: () => ({ ok: true, command: "/mission-pull-request" }),
    ...(resumptionIntervalMs === undefined ? {} : { resumptionIntervalMs }),
    ...(parkedReminderMs === undefined ? {} : { parkedReminderMs }),
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: (() => {}) as never,
    readEvidenceProbe: async (_registry, _binding, retainedArtifacts) => {
      probedArtifacts.push(retainedArtifacts);
      // Fired INSIDE the read, which is the only place a test can stand in the window the
      // reminder's rechecks exist to cover: two git commands take long enough for a session
      // to pick up its turn, and every gate after this await is asked because of it.
      const pending = duringProbe.fn?.();
      if (pending) await pending;
      return {
        ...probe,
        headSha: head.sha,
        diffFingerprint: `${head.sha}:${probe.diffFingerprint}`,
        localArtifactHashes: probe.retainedArtifacts,
      };
    },
    readContextRaw: async (_registry, binding, _feedback, _anchors, frozenIntent) => {
      await readBase?.();
      const raw = {
        // The run's frozen intent when it has one, as the real read does, so a round is judged
        // against the intent its run holds (an applied one included).
        primaryGoal: { rawPrompt: frozenIntent?.rawGoal ?? "Ship the feature", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: sessionId, cwd, branch: "feature" },
        evidence: {
          headSha: head.sha,
          diffFingerprint: `${head.sha}:${probe.diffFingerprint}`,
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: probe.workingTreeStatus.length > 0,
          workingTreeStatus: [...probe.workingTreeStatus],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: transcript.anchor,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
          ...(probe.retainedArtifacts ? {
            publication: {
              version: 1 as const,
              treeOid: "1".repeat(40),
              unpublishedPaths: [],
              pathsTruncated: false,
              localArtifacts: probe.retainedArtifacts.map((artifact) => ({ ...artifact })),
            },
          } : {}),
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        ...(sourceBase && { repositoryCapture: { checkout: cwd, sourceBase } }),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: head.sha,
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: `repo-${head.sha}`,
        },
      };
    },
    boundaryChanged: async () => false,
    // This harness supplies synthetic commit IDs instead of a real repository.
    resolveCommit: async (_root, capturedHead) => capturedHead,
    resolveCommitTree: async () => "a".repeat(40),
    readPublishedCheckout: async () => ({
      treeOid: "a".repeat(40), headOid: head.sha, publicationTreeOid: "a".repeat(40), unpublishedPaths: [],
    }),
    compactContext: async (raw) => fallbackWorkflowContext(raw, null),
    engine: {
      runnerFor: () => failingRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });
  const app = buildApp({
    authorizeWorkflowDecision: async input => "reviewId" in input
      && input.requestId === "a2345678-1234-4234-8234-123456789abc",
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues,
    personas,
    workflows: manager,
  });
  return {
    registry, store, manager, app, injected, head, probe, probedArtifacts, transcript, duringProbe, checkLease,
  };
}

/**
 * Report the session idle, exactly as the harness's Stop hook would.
 *
 * `agentSessionId` is passed so the note key never MOVES: a hook that rebinds the card would
 * pause the binding under the run (`conversation_changed`), which is a different behaviour
 * from the one under test.
 */
function reportIdle(
  h: Harness,
  sessionId: string,
  agentSessionId: string,
  paneId: string,
): void {
  h.registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: agentSessionId,
    cwd: h.registry.getSession(sessionId)?.cwd ?? "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prCreated: false,
  });
  assert.equal(h.registry.getSession(sessionId)?.state, "idle", "the Stop hook did not land");
}

// Live delivery consent, so the repair packet is really typed into the pane. Foreman is
// enabled only so the control arms below can create a `foreman_complete` binding at all; every
// AUTO assertion in this file is reached with no Foreman queue and no drain guard whatsoever.
setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
setForemanConfig({ enabled: true });

// ---------------------------------------------------------------------------
// Phase 1: `persona_feedback`.
// ---------------------------------------------------------------------------

async function personaFeedbackRun(
  sessionId: string,
  versionId: string,
  resumptionPolicy: WorkflowResumptionPolicy | null,
  resumptionIntervalMs?: number,
  initialProbe?: Partial<Probe>,
  cwd = "/repo",
  over?: { maxRepairRounds?: number; parkedReminderMs?: number; readBase?: () => Promise<void> },
): Promise<Harness & { runId: string; bindingId: string; agentSessionId: string; paneId: string }> {
  seedVersion(versionId, PERSONA_GRAPH, { kind: "none" }, {
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: over?.maxRepairRounds ?? 5,
  }, resumptionPolicy);
  const h = harness(sessionId, resumptionIntervalMs, cwd, over?.parkedReminderMs, undefined, over?.readBase);
  Object.assign(h.probe, initialProbe);
  const paneId = `%${sessionId.length}`;
  const agentSessionId = `agent-${sessionId}`;
  // Bind the conversation BEFORE the binding exists, so the note key is stable for the rest
  // of the run and a later idle report cannot look like a new conversation.
  h.registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: agentSessionId,
    cwd,
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prCreated: false,
  });
  h.manager.start();
  const bound = h.manager.createBinding({ workflowVersionId: versionId, sessionId });
  assert.equal(bound.ok, true, "binding was refused");
  const bindingId = bound.ok ? bound.value.id : "";
  assert.equal(h.store.getBinding(bindingId)?.triggerMode, "manual");

  const submitted = await h.manager.submit(bindingId, { requestId: "round-1" });
  assert.equal(submitted.ok, true, "round 1 submission failed");
  const runId = submitted.ok ? submitted.value.run.id : "";
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session"
      && h.store.getRun(runId)?.currentPhase === "persona_feedback",
    "round 1 never parked in waiting_for_session/persona_feedback",
  );
  await waitFor(
    () => h.store.listDeliveries(runId)[0]?.state === "delivered",
    "the repair packet was never delivered to the pane",
  );
  return { ...h, runId, bindingId, agentSessionId, paneId };
}

test("Local Inspector capture preserves absent recovery policy on recapture and pins fresh opt-ins", async t => {
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { getInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { graph, repository } = await import("./helpers/local-inspector-accounting-fixture.ts");
  const source = repository();
  const checkout = realpathSync(source.repo);
  const { getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const policy = getWorkflowPolicy();
  // The first capture pins consent without a repository claim while Commands is unavailable.
  setWorkflowPolicy({ ...policy, checksEnabled: false, repoAllowlist: [checkout] });
  t.after(() => { setWorkflowPolicy(policy); });
  const local = "local-inspector-opt-in", recovery = "local-inspector-recovery";
  const previousLocal = featureEnabled(local), previousRecovery = featureEnabled(recovery);
  applyFeatureFlagIntent({ kind: "flag", id: local, enabled: true });
  const previous = getInspectorConfig();
  t.after(() => {
    setInspectorConfig({ enabled: previous.enabled, localReview: previous.localReview });
    applyFeatureFlagIntent({ kind: "flag", id: local, enabled: previousLocal });
    applyFeatureFlagIntent({ kind: "flag", id: recovery, enabled: previousRecovery });
  });
  setInspectorConfig({ enabled: true, localReview: true });
  applyFeatureFlagIntent({ kind: "flag", id: recovery, enabled: false });
  // Keep the engine stopped so no provider can run between the two captures.
  async function submit(sessionId: string) {
    const workflowVersionId = "v-" + sessionId;
    seedVersion(workflowVersionId, graph, { kind: "none" }, {
      triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5,
    }, "manual");
    const h = harness(sessionId, undefined, checkout, undefined, source.base);
    h.head.sha = source.head;
    t.after(() => h.manager.stop());
    const binding = h.manager.createBinding({ workflowVersionId, sessionId });
    assert.ok(binding.ok);
    const result = await h.manager.submit(binding.value.id, { requestId: "first" });
    assert.ok(result.ok, JSON.stringify(result));
    const { run, submission } = result.value;
    const evidence = () => WorkflowContextSnapshotSchema.parse(h.store.getSubmission(submission.id)!.context).evidence;
    assert.equal(evidence().localInspectorEnabled, true);
    return { ...h, run, submission, evidence };
  }
  const baseline = await submit("baseline-local-review");
  assert.equal(baseline.evidence().localInspectorPolicy, undefined);
  // Reproduce a retryable capture failure after saving the initial context.
  baseline.store.setSubmissionState(baseline.submission.id, "failed");
  baseline.store.setRunState(baseline.run.id, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" });
  applyFeatureFlagIntent({ kind: "flag", id: recovery, enabled: true });
  setWorkflowPolicy({ ...policy, checksEnabled: true, repoAllowlist: [checkout] });
  const retry = await baseline.manager.resubmit(baseline.run.id, {
    requestId: "capture-retry", captureSubmissionId: baseline.submission.id,
  });
  assert.ok(retry.ok, JSON.stringify(retry));
  assert.equal(retry.value.submission.id, baseline.submission.id);
  assert.ok(baseline.store.listEvents(baseline.run.id).some(event => event.kind === "capture_resumed"));
  assert.equal(baseline.evidence().localInspectorPolicy, undefined);
  const fresh = await submit("fresh-local-review");
  assert.equal(fresh.evidence().localInspectorPolicy, "reviewer-v1");
  const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
  await WorkflowRepositoryArtifactService.forRoot(fresh.store).settled();
});

test("replaying a superseded failed capture leaves the latest low-space submission blocked and preserves staged and reserved evidence", async t => {
  const checkout = realpathSync(tempDir("superseded-capture-"));
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo", checkout] });
  t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] }));
  const h = await personaFeedbackRun("superseded-capture", "v-superseded-capture", "manual", undefined, undefined, checkout);
  t.after(() => h.manager.stop());
  const upload = (clientItemId: string): WorkflowUploadEvidenceLocator => ({
    kind: "upload", uploadId: saveImageUpload(PNG_IMAGE, `${clientItemId}.png`).uploadId,
    clientItemId, caption: clientItemId, repositoryScope: "repo-01",
  });
  const stageImage = (clientItemId: string) => stageUploadedWorkflowEvidenceSync({
    store: h.store, noteKey: h.agentSessionId,
    task: { repoRoot: checkout, worktreePath: checkout, baseSha: null, extraRepos: [] },
    fallbackRoot: checkout, images: [upload(clientItemId)],
  });
  const gate = { code: "ENOSPC", error: "Free space on the Mission Control data volume, then retry capture." };
  for (const round of [2, 3]) {
    stageImage(`round-${round}-proof`);
    const now = Date.now();
    const { submission } = h.store.createRepairSubmission({
      id: `superseded-capture-${round}`, runId: h.runId, round, triggerSource: "manual",
      triggerKey: manualWorkflowTriggerKey(h.bindingId, `capture-${round}`),
      context: {}, evidence: {}, now,
    });
    h.store.setSubmissionState(submission.id, "failed", now);
    h.store.setRunState(h.runId, "blocked", "capture_error", gate, now);
  }
  const before = h.store.listSubmissions(h.runId);
  const current = h.store.latestSubmission(h.runId)!;
  assert.equal(current.round, 3);
  assert.equal(current.status, "failed");
  const replay = await h.manager.resubmit(h.runId, { requestId: "capture-2" });
  assert.ok(replay.ok && replay.idempotent);
  assert.equal(replay.value.submission.round, 2);
  const tray = stageImage("next-round-draft");
  assert.deepEqual(tray.images.map(image => image.clientItemId), ["next-round-draft"]);
  const reservations = () => before.map(submission => h.store.listReservedWorkflowEvidence(submission.id));
  const reserved = reservations();
  assert.deepEqual(reserved.map(items => items.map(item => item.clientItemId)), [[], ["round-2-proof"], ["round-3-proof"]]);

  const stale = await h.manager.resubmit(h.runId, {
    requestId: "retry-stale", captureSubmissionId: replay.value.submission.id, evidence: [upload("stale-retry-upload")],
  });
  assert.ok(!stale.ok && stale.reason === "conflict");
  assert.deepEqual(h.manager.stagedEvidence(h.bindingId), tray);
  assert.deepEqual(reservations(), reserved);
  assert.deepEqual(h.store.latestSubmission(h.runId), current);
  assert.deepEqual(h.store.listSubmissions(h.runId), before);
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "capture_error");
  assert.deepEqual(run.gateState, gate);
  assert.deepEqual(h.store.listEvents(h.runId).filter(e => e.kind === "capture_resumed"), []);
});

function postResubmit(h: Harness, runId: string, input: ResubmitWorkflow): Promise<Response> {
  return Promise.resolve(h.app.request(`/api/workflow-runs/${runId}/resubmit`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(input),
  }));
}

test("explicit capture retry rejects a fresh review's expected submission ID", async t => {
  const name = "capture-retry-fresh-intent";
  const h = await personaFeedbackRun(name, `v-${name}`, "manual");
  t.after(() => h.manager.stop());
  const { submission } = h.store.createRepairSubmission({
    id: `${name}-2`, runId: h.runId, round: 2, triggerSource: "manual",
    triggerKey: manualWorkflowTriggerKey(h.bindingId, "capture-2"),
    context: {}, evidence: {}, allowUnchanged: true, now: Date.now(),
  });
  h.store.setSubmissionState(submission.id, "failed");
  const blocked = h.store.setRunState(h.runId, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" });
  const submissions = h.store.listSubmissions(h.runId);
  assert.equal(submissions.length, 2);
  assert.equal(h.store.runSummary(h.runId)?.recovery?.resubmit?.captureSubmissionId, submission.id);

  const retry = { requestId: "retry-capture-2", captureSubmissionId: submission.id };
  const conflicting = await postResubmit(h, h.runId, { ...retry, expectedSubmissionId: submission.id });
  assert.equal(conflicting.status, 409);
  assert.equal((await conflicting.json()).code, "workflow_conflict");
  assert.deepEqual(h.store.getRun(h.runId), blocked);
  assert.deepEqual(h.store.listSubmissions(h.runId), submissions);
  assert.ok(!h.store.listEvents(h.runId).some(event => event.kind === "capture_resumed"));

  const valid = await postResubmit(h, h.runId, retry);
  assert.equal(valid.status, 200, await valid.clone().text());
  assert.equal((await valid.json()).submission.id, submission.id);
  assert.equal(h.store.listSubmissions(h.runId).length, 2);
});

test("explicit capture retry rejects the latest cancelled submission on an active binding", async t => {
  const h = await personaFeedbackRun("cancelled-capture", "v-cancelled-capture", "manual");
  t.after(() => h.manager.stop());
  const cancelled = h.manager.cancel(h.runId, "operator");
  assert.ok(cancelled.ok);
  assert.equal(cancelled.value.status, "cancelled");
  assert.equal(h.store.getBinding(h.bindingId)?.state, "active");
  const submissions = h.store.listSubmissions(h.runId);
  const latest = submissions.at(-1)!;
  assert.partialDeepStrictEqual(latest, {
    status: "cancelled", mode: "full_workflow", triggerSource: "manual",
    triggerKey: manualWorkflowTriggerKey(h.bindingId, "round-1"),
  });

  const retry = await h.app.request(`/api/workflow-runs/${h.runId}/resubmit`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "retry-cancelled", captureSubmissionId: latest.id }),
  });
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "workflow_conflict");
  assert.deepEqual(h.store.getRun(h.runId), cancelled.value);
  assert.deepEqual(h.store.listSubmissions(h.runId), submissions);
  assert.deepEqual(h.store.listEvents(h.runId).filter(event => event.kind === "capture_resumed"), []);
});

test("explicit capture retry rejects the latest ENOSPC failure on a paused binding", async t => {
  const h = await personaFeedbackRun("paused-capture", "v-paused-capture", "manual");
  t.after(() => h.manager.stop());
  const { submission } = h.store.createRepairSubmission({
    id: "paused-capture-2", runId: h.runId, round: 2, triggerSource: "manual",
    triggerKey: manualWorkflowTriggerKey(h.bindingId, "capture-2"), context: {}, evidence: {}, now: Date.now(),
  });
  h.store.setSubmissionState(submission.id, "failed");
  const blocked = h.store.setRunState(h.runId, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" });
  assert.equal(h.store.runSummary(h.runId)?.recovery?.resubmit?.captureSubmissionId, submission.id);

  // Change only the binding so the same submission still meets the low-space retry conditions.
  const paused = h.store.updateBinding(h.bindingId, { state: "paused" });
  assert.equal(paused?.state, "paused");
  const submissions = h.store.listSubmissions(h.runId);
  assert.partialDeepStrictEqual(submissions.at(-1), { id: submission.id, mode: "full_workflow", status: "failed" });

  const retry = await h.app.request(`/api/workflow-runs/${h.runId}/resubmit`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "retry-paused", captureSubmissionId: submission.id }),
  });
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "workflow_conflict");
  assert.deepEqual(h.store.getRun(h.runId), blocked);
  assert.deepEqual(h.store.listSubmissions(h.runId), submissions);
  assert.deepEqual(h.store.listEvents(h.runId).filter(event => event.kind === "capture_resumed"), []);
});

test("explicit capture retry rejects the latest inspector_only ENOSPC failure on an active binding", async t => {
  const h = await personaFeedbackRun("inspector-only-capture", "v-inspector-only-capture", "manual");
  t.after(() => h.manager.stop());
  const triggerKey = manualWorkflowTriggerKey(h.bindingId, "capture-2");
  const { submission } = h.store.createRepairSubmission({
    id: "inspector-only-capture-2", runId: h.runId, round: 2, mode: "inspector_only",
    triggerSource: "manual", triggerKey, context: {}, evidence: {}, now: Date.now(),
  });
  h.store.setSubmissionState(submission.id, "failed");
  // Keep only the disk error in the gate state so the separate Inspector gate cannot reject this request.
  const blocked = h.store.setRunState(h.runId, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" });
  assert.equal(blocked.triggerSource, "manual");
  assert.equal(h.store.getBinding(h.bindingId)?.state, "active");
  const submissions = h.store.listSubmissions(h.runId);
  assert.partialDeepStrictEqual(submissions.at(-1), {
    id: submission.id, status: "failed", mode: "inspector_only", triggerSource: "manual", triggerKey,
  });

  const retry = await h.app.request(`/api/workflow-runs/${h.runId}/resubmit`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "retry-inspector-only", captureSubmissionId: submission.id }),
  });
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "workflow_conflict");
  assert.deepEqual(h.store.getRun(h.runId), blocked);
  assert.deepEqual(h.store.listSubmissions(h.runId), submissions);
  assert.deepEqual(h.store.listEvents(h.runId).filter(event => event.kind === "capture_resumed"), []);
});

test("a retained request ID replayed on another run conflicts and preserves both submissions", async t => {
  const checkout = realpathSync(tempDir("cross-run-replay-"));
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo", checkout] });
  t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] }));
  const h = await personaFeedbackRun("cross-run-replay", "v-cross-run-replay", "manual", undefined, undefined, checkout);
  t.after(() => h.manager.stop());
  assert.ok(h.manager.cancel(h.runId, "operator").ok);
  const next = await h.manager.submit(h.bindingId, { requestId: "later-review" });
  assert.ok(next.ok);
  const nextRun = next.value.run.id;
  assert.notEqual(nextRun, h.runId);
  await waitFor(() => h.store.getRun(nextRun)?.currentPhase === "persona_feedback", "later run did not reach repair");
  const submissions = () => [h.runId, nextRun].map(id => h.store.listSubmissions(id).map(row => row.id));
  const before = submissions();
  assert.deepEqual(before.map(ids => ids.length), [1, 1]);
  const tray = h.manager.stagedEvidence(h.bindingId);
  const { uploadId } = saveImageUpload(PNG_IMAGE, "foreign-request.png");
  const replay = await h.manager.resubmit(nextRun, {
    requestId: "round-1",
    evidence: [{ kind: "upload", uploadId, clientItemId: "foreign", caption: "Rejected upload", repositoryScope: "repo-01" }],
  });
  assert.ok(!replay.ok);
  assert.equal(replay.reason, "conflict");
  assert.equal(replay.message, "This request belongs to another workflow run");
  assert.deepEqual(h.manager.stagedEvidence(h.bindingId), tray);
  const foreign = await h.manager.resubmit(nextRun, { requestId: "retry-foreign", captureSubmissionId: h.store.latestSubmission(h.runId)!.id });
  assert.ok(!foreign.ok && foreign.reason === "conflict");
  assert.deepEqual(submissions(), before);
});

test("an expired manual request ID cannot stage evidence or open a round on a later run", async t => {
  const checkout = realpathSync(tempDir("manual-round-replay-"));
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo", checkout] });
  t.after(() => setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] }));
  const h = await personaFeedbackRun("expired-round", "v-expired-round", "manual", undefined, undefined, checkout);
  t.after(() => h.manager.stop());

  const now = Date.now();
  assert.ok(h.manager.cancel(h.runId, "operator", now).ok);
  const retention = h.store.runRetention({
    mode: "age-only", completedRunsBefore: now, rawEvidenceBefore: 0, maxCompletedRuns: 1000, now,
  });
  // Retention sweeps every eligible run in this worker's database.
  assert.ok(retention.deletedRunIds.includes(h.runId));
  const next = await h.manager.submit(h.bindingId, { requestId: "later-review" });
  assert.ok(next.ok);
  const runId = next.value.run.id;
  await waitFor(() => h.store.getRun(runId)?.currentPhase === "persona_feedback", "later run did not reach repair");
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
  const rounds = h.store.listSubmissions(runId).map(submission => submission.id);
  assert.deepEqual(rounds, [next.value.submission.id]);
  const tray = h.manager.stagedEvidence(h.bindingId);
  const { uploadId } = saveImageUpload(PNG_IMAGE, "manual-round.png");
  const replay = await h.manager.resubmit(runId, {
    requestId: "round-1", resubmitUnchanged: true,
    evidence: [{ kind: "upload", uploadId, clientItemId: "round-proof", caption: "Manual round", repositoryScope: "repo-01" }],
  });
  assert.ok(!replay.ok);
  assert.equal(replay.reason, "conflict");
  assert.match(replay.message, /history has expired/);
  assert.deepEqual(h.manager.stagedEvidence(h.bindingId), tray);
  assert.deepEqual(h.store.listSubmissions(runId).map(submission => submission.id), rounds);
});

test("auto: a parked persona_feedback round resumes itself once the agent settles", async () => {
  const h = await personaFeedbackRun("auto-persona", "v-auto-persona", "auto");
  assert.equal(h.injected.length, 1);
  // The packet no longer asks the model to signal anything, because nothing listens.
  assert.ok(h.injected[0]!.endsWith("then verify the work."), h.injected[0]);
  assert.doesNotMatch(h.injected[0]!, /signal completion/);
  assert.equal(h.store.listSubmissions(h.runId).length, 1);

  // No Foreman queue, no drain guard, no `foreman_complete` binding: this is exactly the case
  // the Foreman path could never serve, because `retireDrainGuard` needs a `foreman_queues`
  // row with items and this session has never had one.
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM foreman_queues WHERE note_key = ?`)
      .get(h.agentSessionId) as { n: number }).n,
    0,
    "the fixture must not have armed a Foreman queue",
  );

  // The agent did the repair and stopped.
  h.head.sha = "head-2";
  reportIdle(h, "auto-persona", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());

  const submissions = h.store.listSubmissions(h.runId);
  assert.equal(submissions.length, 2, "the observer did not open round 2");
  assert.equal(submissions[1]!.round, 2);
  assert.equal(submissions[1]!.triggerSource, "session");
  assert.equal(h.store.reviewStartRound(h.runId), 2, "a changed head opens a fresh review");
  assert.equal(h.store.evidenceInheritanceSource(submissions[1]!), null);
  assert.equal(submissions[1]!.triggerKey, `resume:${h.runId}:${submissions[0]!.evidenceFingerprint}`);
  assert.equal(
    h.store.listEvents(h.runId).some((event) => event.kind === "resumption_started"),
    true,
  );
  await h.manager.stop();
});

test("automatic capture releases the resumption sweep during a GitHub quota wait", async t => {
  const { StackDiffBaseError } = await import("../src/server/stacking/diff-base.ts");
  let reads = 0;
  const id = "auto-quota";
  const h = await personaFeedbackRun(id, "v-auto-quota", "auto", undefined, undefined, "/repo", {
    readBase: async () => {
      if (++reads === 2) throw new StackDiffBaseError("rate limit", {
        kind: "primary", retryAt: Date.now() + 1_000, skipped: false,
      });
    },
  });
  t.after(() => h.manager.stop());
  h.head.sha = "head-2";
  reportIdle(h, id, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  const child = h.store.latestSubmission(h.runId)!;
  assert.equal(child.round, 2);
  assert.equal(child.status, "capturing", "the sweep must finish before the retry");
  const pages = t.mock.method(h.store, "resumptionCandidatePages");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(pages.mock.callCount(), 1, "another sweep can process candidates during the wait");
  assert.equal(reads, 2);
  await h.manager.settleBackgroundWork();
  assert.equal(reads, 3);
  assert.notEqual(h.store.getSubmission(child.id)?.status, "capturing");
  assert.equal(h.store.listEvents(h.runId).some(event => event.kind === "capture_error"), false);
});

test("auto: a changed tree after reattachment waits for explicit fresh review", async t => {
  const id = "reattach-idle";
  const h = await personaFeedbackRun(id, "v-reattach-idle", "auto");
  t.after(() => h.manager.stop());
  assert.ok(h.manager.reattach(h.bindingId, id).ok);
  h.head.sha = "head-2";
  reportIdle(h, id, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "reattached_resubmit_required");
  const result = await h.manager.resubmit(h.runId, { requestId: "explicit-fresh" });
  assert.ok(result.ok);
  assert.equal(h.store.getRun(h.runId)?.checkBudgetEpochRound, 2);
  assert.equal(h.store.evidenceInheritanceSource(result.value.submission), null);
});

test("auto: an answer after delivered Persona feedback resumes the unchanged checkout", async t => {
  const sessionId = "auto-after-operator-answer";
  const h = await personaFeedbackRun(sessionId, "v-auto-after-operator-answer", "auto");
  t.after(() => h.manager.stop());
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
  const [initial] = h.store.listSubmissions(h.runId);
  assert.ok(initial);
  assert.equal(h.store.listSubmissions(h.runId).length, 1, "the unchanged checkout alone cannot resume");

  const question = "Does hand-back allow a pre-upgrade exception?";
  const response = "Accept manual recovery for pre-upgrade non-empty remnants. Keep automatic recovery for new leases.";
  const review = new ReviewManager(h.registry).create(sessionId, "input", question, "", null,
    { workflowDecisionEligible: true });
  const resolved = await h.app.request(`/api/reviews/${review.id}/resolve`, {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ action: "answer", by: "human", response,
      workflowDecisionRequestId: "a2345678-1234-4234-8234-123456789abc" }),
  });
  assert.equal(resolved.status, 200);
  const { resolvedAt } = await resolved.json() as { resolvedAt: number };
  assert.ok(resolvedAt > h.store.getRun(h.runId)!.intent!.frozenAt);
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  const [, resumed] = h.store.listSubmissions(h.runId);
  assert.ok(resumed, "the answer should open the next round without a repository change");
  assert.equal(resumed.triggerSource, "session");
  assert.equal(resumed.round, initial.round + 1);
  const before = WorkflowContextSnapshotSchema.parse(initial.context);
  const after = WorkflowContextSnapshotSchema.parse(resumed.context);
  assert.deepEqual(after.operatorAnswers, [{ reviewId: review.id, answeredAt: resolvedAt, answer: response, question }]);
  assert.equal(after.evidence.headSha, before.evidence.headSha);
  assert.equal(after.evidence.diffFingerprint, before.evidence.diffFingerprint);
  assert.equal(after.evidence.transcriptAnchor, before.evidence.transcriptAnchor);

  await waitFor(() => h.store.listDeliveries(h.runId).some(delivery =>
    delivery.submissionId === resumed.id && delivery.state === "delivered"), "second round feedback was not delivered");
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2, "the same decision history cannot open another round");
});

test("a parked run pinned to a shipped auto version resumes after its session settles", async t => {
  const h = await personaFeedbackRun("shipped-auto", "park-for-shipped-version", "manual");
  t.after(() => h.manager.stop());
  const shipped = builtinWorkflowVersionId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG, 7);
  db.prepare("UPDATE workflow_runs SET workflow_version_id=? WHERE id=?").run(shipped, h.runId);
  db.prepare("UPDATE workflow_bindings SET workflow_version_id=? WHERE id=?").run(shipped, h.bindingId);
  assert.equal(db.prepare("SELECT 1 FROM workflow_versions WHERE id=?").get(shipped), undefined);

  h.head.sha = "head-2";
  reportIdle(h, "shipped-auto", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  const latest = h.store.listSubmissions(h.runId).at(-1)!;
  assert.equal(latest.round, 2);
  assert.equal(latest.triggerSource, "session");
});

test("manual: the identical run still waits for a human", async () => {
  // The whole point of the version-immutable policy. A published version that never opted in
  // behaves exactly as it did, which is what makes upgrading safe.
  const h = await personaFeedbackRun("manual-persona", "v-manual-persona", "manual");
  h.head.sha = "head-2";
  reportIdle(h, "manual-persona", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());

  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  await h.manager.stop();
});

test("legacy: a version row written before the column existed reads as manual", async () => {
  // NULL is not "unset, so pick the new default". It is a version published by a build with
  // no such concept, and reading it as `auto` would start resubmitting runs on machines that
  // merely upgraded.
  const h = await personaFeedbackRun("legacy-persona", "v-legacy-persona", null);
  assert.equal(
    h.store.getWorkflowVersionById("v-legacy-persona")?.resumptionPolicy,
    "manual",
  );
  h.head.sha = "head-2";
  reportIdle(h, "legacy-persona", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());

  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  await h.manager.stop();
});

test("the run summary carries the two facts that decide whether anyone is owed a turn", async () => {
  // A parked run is invisible unless a surface can tell "the daemon will reopen this in
  // fifteen seconds" from "only a human ever will". Neither fact was on the summary, so no
  // surface could, and every parked run was silently read as the first kind.
  //
  // Read off the pinned VERSION and the BINDING - the same pair `resumableRun` consults - so
  // the summary cannot promise a resumption the observer will not perform.
  const auto = await personaFeedbackRun("summary-auto", "v-summary-auto", "auto");
  const autoSummary = auto.store.runSummary(auto.runId);
  assert.equal(autoSummary?.status, "waiting_for_session");
  assert.equal(autoSummary?.resumptionPolicy, "auto");
  assert.equal(autoSummary?.deliveryMode, "live");
  assert.equal(workflowRunResumesItself(autoSummary!), true);
  assert.equal(
    workflowRunWaitsOnOperator(autoSummary!),
    false,
    "an auto+live run is the daemon's to reopen, not a person's",
  );
  await auto.manager.stop();

  const manual = await personaFeedbackRun("summary-manual", "v-summary-manual", "manual");
  const manualSummary = manual.store.runSummary(manual.runId);
  assert.equal(manualSummary?.resumptionPolicy, "manual");
  assert.equal(workflowRunResumesItself(manualSummary!), false);
  assert.equal(
    workflowRunWaitsOnOperator(manualSummary!),
    true,
    "nothing but a human Resubmit moves a manual run, so it is owed to a person",
  );
  await manual.manager.stop();

  // NULL reads as `manual` here too, and for the same reason the version row does: a version
  // published before the column existed is standing still, and a summary that reported it as
  // self-resuming would leave it out of the very counts that exist to find it.
  const legacy = await personaFeedbackRun("summary-legacy", "v-summary-legacy", null);
  const legacySummary = legacy.store.runSummary(legacy.runId);
  assert.equal(legacySummary?.resumptionPolicy, "manual");
  assert.equal(workflowRunWaitsOnOperator(legacySummary!), true);
  await legacy.manager.stop();
});

test("an unchanged parked run probes its repository without opening the multi-MB submission", async t => {
  const h = await personaFeedbackRun("idle-persona", "v-idle-persona", "auto");
  const parent = h.store.latestSubmission(h.runId)!;
  const context = parent.context as unknown as WorkflowContextSnapshot;
  context.evidence.diff = "x".repeat(1_150_000);
  h.store.updateSubmissionCapture(parent.id, { context: workflowJson(context), evidence: workflowJson(context.evidence) });
  reportIdle(h, "idle-persona", h.agentSessionId, h.paneId);
  const reads = t.mock.method(openDb(), "prepare");
  for (let tick = 0; tick < 5; tick++) await h.manager.sweepResumptions(SETTLED());
  const queries = reads.mock.calls.map(call => call.arguments[0])
    .filter(sql => /^\s*SELECT/i.test(sql) && /FROM workflow_submissions\b/i.test(sql));
  reads.mock.restore();
  assert.ok(queries.some(sql => sql.includes("repository_probe_json")));
  assert.doesNotMatch(queries.join("\n"), /SELECT\s+(?:\w+\.)?\*|context_json|evidence_json/i);
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "waiting_for_session", "a quiet tick converted waiting into blocked");
  assert.notEqual(run.currentPhase, "unchanged_evidence");
  assert.equal(
    h.store.listEvents(h.runId).some((event) => event.kind === "resubmit_refused_unchanged"),
    false,
    "the observer must not consume a round to discover nothing changed",
  );

  // And a probe that DOES move is what wakes it - here through the working tree alone, with
  // HEAD unchanged, which is the ordinary "repaired but not yet committed" shape.
  h.probe.workingTreeStatus = [" M src/file.ts"];
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2);
  await h.manager.stop();
});

test("upgrading retained submissions restores the same compact repository probe", async t => {
  const h = await personaFeedbackRun("legacy-probe", "v-legacy-probe", "auto");
  t.after(() => h.manager.stop());
  const latest = h.store.latestSubmission(h.runId)!;
  const expected = h.store.submissionForRepositoryProbe(latest.id);
  assert.ok(expected?.probeEvidence);
  const legacy = new DatabaseSync(":memory:");
  t.after(() => legacy.close());
  upgradeDatabaseToCurrentSchema(legacy);
  legacy.exec("DROP INDEX idx_workflow_submission_probe; ALTER TABLE workflow_submissions DROP COLUMN repository_probe_json");
  const insert = legacy.prepare(`INSERT INTO workflow_submissions(id,run_id,round,mode,trigger_source,trigger_key,
    evidence_fingerprint,context_json,evidence_json,status,created_at,updated_at)
    VALUES (?,'r',?,'full_workflow','manual',?,?,?,'{}','failed',1,1)`);
  insert.run(latest.id, latest.round, "original", latest.evidenceFingerprint, JSON.stringify(latest.context));
  insert.run("invalid", latest.round + 1, "invalid", "other", "{");
  upgradeDatabaseToCurrentSchema(legacy);
  const store = new WorkflowStore(legacy);
  assert.deepEqual(store.submissionForRepositoryProbe(latest.id), expected);
  assert.equal(store.submissionForRepositoryProbe("invalid")?.probeEvidence, null);
  for (const invalid of ["{", JSON.stringify({ ...expected.probeEvidence, publication: { version: 1, localArtifacts: [null] } })]) {
    legacy.prepare("UPDATE workflow_submissions SET repository_probe_json=? WHERE id=?").run(invalid, latest.id);
    assert.equal(store.submissionForRepositoryProbe(latest.id)?.probeEvidence, null);
  }
});

test("retained raw report changes resume a repair even when Git identity is unchanged", async () => {
  const retained = { path: "docs/reports/probe/report.html", sha256: "1".repeat(64), bytes: 80 };
  const h = await personaFeedbackRun("raw-report", "v-raw-report", "auto", undefined, {
    workingTreeStatus: ["?? docs/"],
    retainedArtifacts: [retained],
  });
  try {
    reportIdle(h, "raw-report", h.agentSessionId, h.paneId);
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(h.store.listSubmissions(h.runId).length, 1);
    assert.deepEqual(h.probedArtifacts.at(-1), [retained], "probe must receive the judged snapshot's receipts");
    h.probe.retainedArtifacts = [{ ...retained, sha256: "2".repeat(64) }];
    await h.manager.sweepResumptions(SETTLED());
    assert.deepEqual(h.probedArtifacts.at(-1), [retained], "comparison must use the prior receipts");
    const submissions = h.store.listSubmissions(h.runId);
    assert.equal(submissions.length, 2);
    assert.equal(submissions[1]!.round, 2);
    assert.notEqual(submissions[1]!.evidenceFingerprint, submissions[0]!.evidenceFingerprint);
  } finally {
    await h.manager.stop();
  }
});

test("content changes inside the same dirty paths resume the next repair round", async () => {
  const h = await personaFeedbackRun(
    "content-persona",
    "v-content-persona",
    "auto",
    undefined,
    {
      workingTreeStatus: [" M src/already-dirty.ts"],
      diffFingerprint: "failed-round-bytes",
    },
  );

  // The repair edits bytes in that same file, so HEAD and `git status --porcelain` remain
  // byte-for-byte identical. Only the captured diff fingerprint moves.
  h.probe.diffFingerprint = "repaired-bytes";
  reportIdle(h, "content-persona", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());

  const submissions = h.store.listSubmissions(h.runId);
  assert.equal(submissions.length, 2, "the content-only repair did not open a new submission");
  const repair = submissions[1]!;
  assert.equal(repair.round, 2);
  assert.equal(repair.triggerSource, "session");
  assert.equal(repair.triggerKey, `resume:${h.runId}:${submissions[0]!.evidenceFingerprint}`);
  assert.notEqual(repair.evidenceFingerprint, submissions[0]!.evidenceFingerprint);

  // Demonstrate the complete handoff, not only insertion of a submission row: round 2 is
  // captured, reviewed, and its next repair packet reaches the bound live session.
  await waitFor(
    () => h.store.listDeliveries(h.runId).some((delivery) =>
      delivery.submissionId === repair.id && delivery.state === "delivered"),
    "round 2 was not reviewed and delivered back to the bound session",
  );
  assert.equal(h.injected.length, 2);
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
  assert.equal(
    h.store.listEvents(h.runId).some((event) => event.kind === "resumption_started"),
    true,
  );
  await h.manager.stop();
});

test("a paused or orphaned binding is not resumed", async () => {
  const h = await personaFeedbackRun("paused-persona", "v-paused-persona", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "paused-persona", h.agentSessionId, h.paneId);
  const paused = h.store.pauseBinding(h.bindingId, "conversation_changed");
  assert.ok(paused, "the fixture could not pause the binding");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  await h.manager.stop();
});

test("a session that is still working, or needs you, is left alone", async () => {
  const h = await personaFeedbackRun("busy-persona", "v-busy-persona", "auto");
  h.head.sha = "head-2";
  // Never reported idle: the last hook this session sent was a tool call, so it is still
  // acting on the packet that was just typed into it.
  assert.equal(h.registry.getSession("busy-persona")?.state, "working");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1);

  // Idle but parked on a menu. `settledIdle` says "stopped"; `reportBucket` says "stopped
  // ON YOU", and those are different questions - handing this session another round of work
  // would type into a pane that is waiting for someone to answer a prompt.
  reportIdle(h, "busy-persona", h.agentSessionId, h.paneId);
  h.registry.applyDiscovery([discovered({
    syntheticId: "busy-persona",
    terminals: [mkMuxHandle({ paneId: h.paneId })],
    agentSessionId: h.agentSessionId,
    paneDialog: {
      source: "pane",
      prompt: "Do you want to proceed?",
      highlighted: 1,
      options: [
        { number: 1, label: "Yes" },
        { number: 2, label: "No" },
      ],
    },
  })]);
  assert.ok(h.registry.getSession("busy-persona")?.paneDialog, "the dialog did not land");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  await h.manager.stop();
});

test("busy and unavailable parked sessions are checked without hydrating frozen intents", async t => {
  const h = await personaFeedbackRun("large-parked", "v-large-parked", "auto");
  t.after(() => h.manager.stop());
  const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
  const intent = JSON.stringify(freezeWorkflowRunIntent({
    ...FIXTURE_RUN_INTENT,
    decisions: Array.from({ length: 108 }, (_, i) => ({
      decision: i + "d".repeat(9000), rationale: "r".repeat(9000), source: { kind: "review", id: String(i) },
    })),
  }));
  assert.ok(Buffer.byteLength(intent) > 1_900_000);
  db.prepare("UPDATE workflow_runs SET intent_json=? WHERE id=?").run(intent, h.runId);
  const fullReads = t.mock.method(h.store, "getRun");
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(withheldReasons(h, h.runId), ["session_busy"]);
  const sessionLookup = t.mock.method(h.registry, "getSession", () => undefined);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_unavailable");
  sessionLookup.mock.restore();

  assert.equal(fullReads.mock.calls.filter(call => call.arguments[0] === h.runId).length, 0);
});

test("Inspector observations and Away polls leave blocked runs' frozen intents unopened", async t => {
  const h = await personaFeedbackRun("observed-block", "v-observed-block", "auto");
  t.after(() => h.manager.stop());
  const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
  const intent = JSON.stringify(freezeWorkflowRunIntent({ ...FIXTURE_RUN_INTENT,
    decisions: Array.from({ length: 108 }, (_, i) => ({
      decision: i + "d".repeat(9000), rationale: "r".repeat(9000), source: { kind: "review", id: String(i) },
    })),
  }));
  assert.ok(Buffer.byteLength(intent) > 1_900_000);
  db.prepare("UPDATE workflow_runs SET status='blocked', current_phase='infrastructure_error', intent_json=? WHERE id=?")
    .run(intent, h.runId);
  db.exec(`INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
    VALUES ('obs/test#2','https://github.com/obs/test/pull/2','obs','test',2,'hook','open',1,1)`);
  const reads = t.mock.method(db, "prepare");
  const metadata = t.mock.method(h.store, "inspectorGateCandidates");
  h.registry.inspectionUpdated("obs/test#2", null, "OPEN");
  assert.equal(metadata.mock.callCount(), 1);
  const first = h.manager.repeatOffenderSignals();
  const since = reads.mock.callCount();
  assert.deepEqual(h.manager.repeatOffenderSignals(), first);
  const queries = reads.mock.calls.map(call => call.arguments[0]);
  const runQueries = queries.filter(sql => /FROM workflow_runs\b/i.test(sql));
  assert.ok(runQueries.length);
  assert.doesNotMatch(runQueries.join("\n"), /SELECT\s+(?:r\.)?\*|intent_json|run_criteria_json/i);
  assert.doesNotMatch(queries.slice(since).join("\n"), /gate_state_json|workflow_submissions|workflow_node_attempts/i);
});

test("a blocked session is not handed the next round until its blocker clears", async () => {
  const h = await personaFeedbackRun("blocked-persona", "v-blocked-persona", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "blocked-persona", h.agentSessionId, h.paneId);
  const reported = h.registry.reportBlocker("blocked-persona", {
    kind: "dependency", reason: "Needs #1402 merged", waitingOn: "Platform team",
    resumeWhen: "#1402 merges", referenceUrl: null, details: null,
  });
  assert.equal(reported.ok, true);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1, "a blocked session was resubmitted");
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_blocked");

  h.registry.clearBlocker("blocked-persona", "operator");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2, "clearing the blocker did not release the round");
  await h.manager.stop();
});

test("a session awaiting its own background process is not handed the next round until its deadline passes", async () => {
  const h = await personaFeedbackRun("awaiting-persona", "v-awaiting-persona", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "awaiting-persona", h.agentSessionId, h.paneId);
  // Further out than the sweep's settled clock, so the first sweep falls inside the deadline.
  const expectedBy = Date.now() + 20 * 60_000;
  const declared = h.registry.reportAwaiting("awaiting-persona", {
    what: "CI checks on PR #7", wakeSource: "command", expectedBy, referenceUrl: null, details: null,
  });
  assert.equal(declared.ok, true);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1, "a session awaiting its CI was resubmitted");
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_awaiting");

  // No wake came and the deadline passed: the hold lifts and the round is handed over.
  await h.manager.sweepResumptions(expectedBy + 1);
  assert.equal(h.store.listSubmissions(h.runId).length, 2, "the deadline passing did not release the round");
  await h.manager.stop();
});

test("a wait declared while the repository is read holds the run, on the unchanged branch too", async () => {
  const h = await personaFeedbackRun("probe-awaiting", "v-probe-awaiting", "auto");
  reportIdle(h, "probe-awaiting", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => {
    h.registry.reportAwaiting("probe-awaiting", {
      what: "CI checks on PR #7", wakeSource: "command", expectedBy: Date.now() + 20 * 60_000,
      referenceUrl: null, details: null,
    });
  };
  await h.manager.sweepResumptions(SETTLED());
  h.duringProbe.fn = null;
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_awaiting");
  assert.ok(!withheldReasons(h, h.runId).includes("repository_unchanged"), "the unchanged branch ran for an awaiting session");
  await h.manager.stop();
});

test("an outstanding request_input question holds the next round, snoozed or not, until it is answered (async-input)", async () => {
  const h = await personaFeedbackRun("asked-persona", "v-asked-persona", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "asked-persona", h.agentSessionId, h.paneId);
  try {
    const reviews = new ReviewManager(h.registry);
    // A call-mode question the operator snoozed: it turns nothing amber, so only the completion
    // hold can stop the run being resumed around it.
    const question = reviews.create("asked-persona", "input", "Which linter?", "Which linter?", [
      { id: "q", question: "Which linter?", options: [{ id: "o0", label: "biome" }, { id: "o1", label: "eslint" }] },
    ], { snoozable: true });
    reviews.snooze(question.id, 60 * 60_000);
    assert.notEqual(h.registry.getSession("asked-persona")?.pendingReviews, 1, "a snoozed question is not pending");
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(h.store.listSubmissions(h.runId).length, 1, "the run resumed around an outstanding question");
    assert.equal(withheldReasons(h, h.runId).at(-1), "session_needs_you");

    reviews.resolve(question.id, "answer", "eslint", "human");
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(h.store.listSubmissions(h.runId).length, 2, "answering the question did not release the round");
  } finally {
    await h.manager.stop();
  }
});

test("by default an open intent proposal holds a parked workflow until the operator keeps the intent", async t => {
  const { seedGoal } = await import("./helpers/goal-seed.ts");
  const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
  const sessionId = "intent-hold";
  const h = await personaFeedbackRun(sessionId, "v-intent-hold", "auto");
  t.after(() => h.manager.stop());
  h.head.sha = "head-2";
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  seedGoal(h.registry, sessionId, {
    objective: "Repair the parser", text: "Repair the parser", source: "model", relationship: "initial",
    objectiveVersion: 1, promptRevision: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  });
  const proposal = fileIntentProposal(h.registry, new ReviewManager(h.registry), {
    sessionId, source: "session", proposed: "Repair the formatter too", instruction: "Shared grammar", objectiveVersion: 1,
  });
  assert.equal(proposal.kind, "filed");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_needs_you");

  const kept = await h.app.request(`/api/reviews/${proposal.reviewId}/resolve`, {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ action: "dismiss", by: "human" }),
  });
  assert.equal(kept.status, 200);
  assert.equal(h.registry.getGoal(sessionId)?.objective, "Repair the parser");
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2);
});

test("a filed plan form the operator snoozed holds the next round until it is answered", async () => {
  const h = await personaFeedbackRun("snoozed-plan-persona", "v-snoozed-plan-persona", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "snoozed-plan-persona", h.agentSessionId, h.paneId);
  try {
    const reviews = new ReviewManager(h.registry);
    const plan = reviews.create("snoozed-plan-persona", "plan-decisions", "Repair plan", "# Repair plan", [
      { id: "q", question: "Which fix?", options: [{ id: "o0", label: "Retry" }, { id: "o1", label: "Rewrite" }] },
    ], { waitMode: "message" });
    reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
    assert.equal(h.registry.getSession("snoozed-plan-persona")?.pendingReviews, 0, "a snoozed plan is not amber");
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(h.store.listSubmissions(h.runId).length, 1, "the run resumed around an unapproved snoozed plan");
    assert.equal(withheldReasons(h, h.runId).at(-1), "session_needs_you");

    reviews.resolve(plan.id, "answer", "→ Retry", "human", [{ decisionId: "q", selected: ["o0"], other: null }]);
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(h.store.listSubmissions(h.runId).length, 2, "answering the plan did not release the round");
  } finally {
    await h.manager.stop();
  }
});

test("a blocker reported while the repository is read holds the run, on the unchanged branch too", async () => {
  const h = await personaFeedbackRun("probe-blocked", "v-probe-blocked", "auto");
  reportIdle(h, "probe-blocked", h.agentSessionId, h.paneId);
  // The head does not move, so without the recheck this round would be recorded as
  // `repository_unchanged` - the branch that can also hand a PR to the Inspector.
  h.duringProbe.fn = () => {
    h.registry.reportBlocker("probe-blocked", {
      kind: "question", reason: "Asked platform", waitingOn: "Dana", resumeWhen: "Dana answers",
      referenceUrl: null, details: null,
    });
  };
  await h.manager.sweepResumptions(SETTLED());
  h.duringProbe.fn = null;
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  assert.equal(withheldReasons(h, h.runId).at(-1), "session_blocked");
  assert.ok(!withheldReasons(h, h.runId).includes("repository_unchanged"), "the unchanged branch ran for a blocked session");
  await h.manager.stop();
});

test("a plan form snoozed while the repository is read holds the run, on the unchanged branch too", async () => {
  const h = await personaFeedbackRun("probe-snoozed-plan", "v-probe-snoozed-plan", "auto");
  reportIdle(h, "probe-snoozed-plan", h.agentSessionId, h.paneId);
  const reviews = new ReviewManager(h.registry);
  let planId: string | null = null;
  // Unheld when the sweep checks eligibility; the plan is filed and snoozed while git runs. A
  // snoozed plan is not amber, so only the hold asked again after the probe can catch it.
  h.duringProbe.fn = () => {
    const plan = reviews.create("probe-snoozed-plan", "plan-decisions", "Repair plan", "# Repair plan", [
      { id: "q", question: "Which fix?", options: [{ id: "a", label: "Retry" }, { id: "b", label: "Rewrite" }] },
    ], { waitMode: "message" });
    reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
    planId = plan.id;
  };
  try {
    await h.manager.sweepResumptions(SETTLED());
    h.duringProbe.fn = null;
    assert.ok(planId, "the plan was snoozed during the probe");
    assert.equal(h.registry.getSession("probe-snoozed-plan")?.pendingReviews, 0, "a snoozed plan is not amber");
    assert.equal(h.store.listSubmissions(h.runId).length, 1, "the run resumed around a plan snoozed mid-probe");
    assert.equal(withheldReasons(h, h.runId).at(-1), "session_needs_you");
    assert.ok(!withheldReasons(h, h.runId).includes("repository_unchanged"), "the unchanged branch ran around an unapproved plan");
  } finally {
    await h.manager.stop();
  }
});

test("an undelivered packet is not resumed past", async () => {
  // Preview delivery never types, so the packet sits `prepared` forever. Resuming there would
  // spend the whole repair budget submitting evidence the agent was never asked to change.
  seedVersion("v-preview-persona", PERSONA_GRAPH, { kind: "none" }, {
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
  }, "auto");
  const h = harness("preview-persona");
  const paneId = "%16";
  h.registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: "agent-preview-persona",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prCreated: false,
  });
  h.manager.start();
  const bound = h.manager.createBinding({
    workflowVersionId: "v-preview-persona",
    sessionId: "preview-persona",
  });
  assert.equal(bound.ok, true);
  const submitted = await h.manager.submit(bound.ok ? bound.value.id : "", { requestId: "pv-1" });
  assert.equal(submitted.ok, true);
  const runId = submitted.ok ? submitted.value.run.id : "";
  await waitFor(
    () => h.store.listDeliveries(runId)[0]?.state === "prepared",
    "the preview packet was never prepared",
  );
  assert.equal(h.injected.length, 0, "preview delivery must not type");

  h.head.sha = "head-2";
  reportIdle(h, "preview-persona", "agent-preview-persona", paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 1);
  await h.manager.stop();
});

test("the repair budget still ends the run through the existing round_limit path", async () => {
  seedVersion("v-limit-persona", PERSONA_GRAPH, { kind: "none" }, {
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 1,
  }, "auto");
  const h = harness("limit-persona");
  const paneId = "%14";
  h.registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: "agent-limit-persona",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prCreated: false,
  });
  h.manager.start();
  const bound = h.manager.createBinding({
    workflowVersionId: "v-limit-persona",
    sessionId: "limit-persona",
  });
  assert.equal(bound.ok, true);
  const submitted = await h.manager.submit(bound.ok ? bound.value.id : "", { requestId: "lim-1" });
  assert.equal(submitted.ok, true);
  const runId = submitted.ok ? submitted.value.run.id : "";
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session",
    "round 1 never parked",
  );
  await waitFor(
    () => h.store.listDeliveries(runId)[0]?.state === "delivered",
    "the packet never reached the pane",
  );

  // Round 1 of 1: resuming would open round 2, which is over budget.
  h.head.sha = "head-2";
  reportIdle(h, "limit-persona", "agent-limit-persona", paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 2, "round 2 is the last permitted one");

  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session"
      && h.store.latestSubmission(runId)?.round === 2,
    "round 2 never parked",
  );
  h.head.sha = "head-3";
  reportIdle(h, "limit-persona", "agent-limit-persona", paneId);
  await h.manager.sweepResumptions(SETTLED());
  const run = h.store.getRun(runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "round_limit", "the observer invented a new refusal");
  assert.equal(h.store.listSubmissions(runId).length, 2);
  await h.manager.stop();
});

test("auto-resumed rounds surface the member that keeps rejecting the same work", async () => {
  // The alert half of this feature. Burning the budget unattended is the risk auto-resumption
  // introduces, and `repeatOffenders` already knew how to spot it - it was just invisible to
  // anyone who had not opened run detail.
  const h = await personaFeedbackRun("repeat-persona", "v-repeat-persona", "auto");
  // One store, many runs in this file, so read only this one's signals.
  const mine = () => h.manager.repeatOffenderSignals().filter((o) => o.runId === h.runId);
  assert.deepEqual(mine(), [], "one failing round is not a loop");

  h.head.sha = "head-2";
  reportIdle(h, "repeat-persona", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(h.runId)?.status === "waiting_for_session"
      && h.store.latestSubmission(h.runId)?.round === 2,
    "round 2 never parked",
  );

  const signals = mine();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.runId, h.runId);
  assert.equal(signals[0]!.personaName, "Resume reviewer");
  assert.equal(signals[0]!.rounds, 2);
  assert.equal(signals[0]!.round, 2);
  assert.equal(signals[0]!.maxRepairRounds, 5);
  assert.equal(signals[0]!.sessionId, "repeat-persona");
  // Memoized on the run row, so the away watcher asking every few seconds does not re-walk
  // every submission and attempt.
  assert.deepEqual(mine(), signals);
  await h.manager.stop();
});

// ---------------------------------------------------------------------------
// Phase 2: `pr_handoff`.
// ---------------------------------------------------------------------------

async function parkedPrHandoff(t: TestContext, sessionId: string) {
  const versionId = `v-${sessionId}`;
  const agentSessionId = `agent-${sessionId}`;
  seedVersion(
    versionId,
    PASS_THROUGH_GRAPH,
    { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "offer_prepare_pr" },
    { triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 5 },
    "auto",
  );
  const h = harness(sessionId);
  t.after(() => h.manager.stop());
  const paneId = `%${sessionId.length}`;
  h.registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: agentSessionId,
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prCreated: false,
  });
  h.manager.start();
  const bound = h.manager.createBinding({ workflowVersionId: versionId, sessionId });
  assert.ok(bound.ok);
  const submitted = await h.manager.submit(bound.value.id, { requestId: "pr-1" });
  assert.ok(submitted.ok);
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_pr",
    "the passed submission never reached waiting_for_pr",
  );
  const prepared = await h.manager.preparePr(runId, "handoff-1");
  assert.equal(prepared.ok, true, "preparePr was refused");
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session"
      && h.store.getRun(runId)?.currentPhase === "pr_handoff",
    "preparePr never parked the run",
  );
  await waitFor(
    () => h.store.listDeliveries(runId).some((item) =>
      item.kind === "pr_handoff" && item.state === "delivered"),
    "the PR handoff packet was never delivered",
  );
  assert.match(h.injected[0]!, /^\/mission-pull-request/);
  assert.doesNotMatch(h.injected[0]!, /signal completion/);
  return { ...h, runId, paneId, agentSessionId };
}

test("auto: a parked pr_handoff round resumes itself", async t => {
  const sessionId = "auto-prhandoff";
  const h = await parkedPrHandoff(t, sessionId);
  h.head.sha = "head-2";
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  const submissions = h.store.listSubmissions(h.runId);
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1]!.round, 2);
  assert.equal(submissions[1]!.triggerSource, "session");
});

test("an unchanged PR handoff probe leaves the competing explicit review in control", async t => {
  const sessionId = "unchanged-handoff-race";
  const h = await parkedPrHandoff(t, sessionId);
  const parent = h.store.latestSubmission(h.runId)!;
  assert.ok(parent.repositoryFingerprint);
  const parked = h.store.getRun(h.runId)!;
  const { gate } = decodeWorkflowRunLifecycle({ status: parked.status, phase: parked.currentPhase, gateState: parked.gateState });
  assert.ok(gate);
  // Pin a PR on the parked gate to make the unchanged branch eligible to hand it to Inspector.
  h.store.setRunState(h.runId, "waiting_for_session", "pr_handoff", withInspectorGate({}, {
    ...gate, prKey: "owner/repo#973", prUrl: "https://github.com/owner/repo/pull/973",
  }));
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  const gateUpdates = t.mock.method(h.store, "updateInspectorGate");
  const requests: Array<ReturnType<typeof h.manager.resubmit>> = [];
  let reservedDuringProbe = false;
  h.duringProbe.fn = () => {
    h.duringProbe.fn = null;
    requests.push(h.manager.resubmit(h.runId, {
      requestId: "operator-round-2", resubmitUnchanged: true, expectedSubmissionId: parent.id,
    }));
    reservedDuringProbe = h.store.getRun(h.runId)?.status === "capturing";
  };

  await h.manager.sweepResumptions(SETTLED());
  assert.ok(reservedDuringProbe, "the explicit review must reserve capture before the observer's probe returns");
  assert.equal(requests.length, 1);
  const accepted = await requests[0]!;
  assert.ok(accepted.ok, JSON.stringify(accepted));
  await waitFor(() => h.store.getRun(h.runId)?.status === "waiting_for_pr", "the new review did not reach its own PR gate");
  const submissions = h.store.listSubmissions(h.runId);
  assert.deepEqual(submissions.map(s => [s.round, s.triggerSource]), [[1, "manual"], [2, "manual"]]);
  assert.equal(submissions[1]?.id, accepted.value.submission.id);
  assert.equal(submissions[1]?.repositoryFingerprint, parent.repositoryFingerprint);
  assert.ok(!gateUpdates.mock.calls.some(({ arguments: [input] }) => input.expectedState.prKey === "owner/repo#973"));
  assert.ok(!withheldReasons(h, h.runId).includes("repository_unchanged"));
});

// ---------------------------------------------------------------------------
// Phase 3: `inspector_findings`, and the counter-example beside it.
// ---------------------------------------------------------------------------

async function inspectorFindingsRun(
  sessionId: string,
  agentSessionId: string,
  versionId: string,
  prNumber: number,
  onFindings: "restart_workflow" | "inspector_only",
): Promise<Harness & { runId: string; paneId: string; agentSessionId: string }> {
  const key = `owner/repo#${prNumber}`;
  const url = `https://github.com/owner/repo/pull/${prNumber}`;
  const parkedStatus = onFindings === "inspector_only" ? "waiting_for_new_head" : "waiting_for_session";
  seedVersion(
    versionId,
    PASS_THROUGH_GRAPH,
    { kind: "inspector", onFindings, missingPrAction: "wait" },
    { triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 5 },
    "auto",
  );
  const pr: InspectorPr = {
    key,
    url,
    owner: "owner",
    repo: "repo",
    number: prNumber,
    repoRoot: "/repo",
    cwd: "/repo",
    sessionId,
    source: "hook",
    state: "open",
    headSha: null,
    reviewPosture: null,
    round: 0,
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
  };
  adoptInspectorPr(pr);
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });

  const h = harness(sessionId);
  const paneId = `%${sessionId.length}`;
  h.registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: agentSessionId,
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneId },
    prUrl: url,
    prCreated: true,
  });
  h.manager.start();
  const bound = h.manager.createBinding({ workflowVersionId: versionId, sessionId });
  assert.equal(bound.ok, true, "binding was refused");
  assert.equal(h.store.getBinding(bound.ok ? bound.value.id : "")?.noteKey, agentSessionId);

  const submitted = await h.manager.submit(bound.ok ? bound.value.id : "", { requestId: "insp-1" });
  assert.equal(submitted.ok, true);
  const runId = submitted.ok ? submitted.value.run.id : "";
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_inspector",
    "the passed submission never entered the Inspector gate",
  );

  updateInspectorPr(key, {
    headSha: h.head.sha,
    lastAttemptSha: h.head.sha,
    reviewPosture: "live",
    round: 1,
    lastReviewedAt: Date.now(),
  }, Date.now());
  const finding: InspectorComment = {
    id: `finding-${prNumber}`,
    prKey: key,
    fingerprint: `finding-${prNumber}`,
    path: "src/file.ts",
    line: 5,
    title: "Repair this",
    body: "The pinned head is not safe.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: 3,
    updatedAt: 3,
  };
  upsertInspectorComment(finding);
  h.registry.inspectionUpdated(key, h.head.sha, "OPEN", Date.now() + 1_000);
  await waitFor(
    () => h.store.getRun(runId)?.status === parkedStatus
      && h.store.getRun(runId)?.currentPhase === "inspector_findings",
    `Inspector findings never parked the run in ${parkedStatus}`,
  );
  await waitFor(
    () => h.store.listDeliveries(runId).some((item) =>
      item.kind === "inspector_feedback" && item.state === "delivered"),
    "the Inspector findings packet was never delivered",
  );
  return { ...h, runId, paneId, agentSessionId };
}

test("auto: parked inspector_findings under restart_workflow resumes itself", async () => {
  const h = await inspectorFindingsRun(
    "auto-inspector",
    "agent-auto-inspector",
    "v-auto-inspector",
    81,
    "restart_workflow",
  );
  assert.ok(h.injected[0]!.endsWith("Fix the findings, verify the work, then commit and push it."), h.injected[0]);
  assert.doesNotMatch(h.injected[0]!, /signal completion/);

  h.head.sha = "head-2";
  reportIdle(h, "auto-inspector", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  const submissions = h.store.listSubmissions(h.runId);
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1]!.triggerSource, "session");
  await h.manager.stop();
});

test("inspector_only findings park in waiting_for_new_head, which the observer NEVER touches", async () => {
  // The load-bearing counter-example. That policy is resolved by pushing a head the GitHub Inspector
  // poller observes; resubmitting there would rerun a review that already passed against a
  // pull request the Inspector has not looked at again. It also keeps its own instruction,
  // which is still literally true.
  const h = await inspectorFindingsRun(
    "only-inspector",
    "agent-only-inspector",
    "v-only-inspector",
    82,
    "inspector_only",
  );
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_new_head");
  assert.match(h.injected[0]!, /wait for GitHub Inspector to review that new head\.$/);

  h.head.sha = "head-2";
  reportIdle(h, "only-inspector", h.agentSessionId, h.paneId);
  for (let tick = 0; tick < 3; tick++) await h.manager.sweepResumptions(SETTLED());

  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_new_head");
  assert.equal(h.store.listSubmissions(h.runId).length, 1);
  await h.manager.stop();
});

test("a transcript that grew but no work that changed does not spend a round", async () => {
  // Delivering the repair packet IS a transcript write - the injected prompt lands as a
  // `UserPromptSubmit`. So the transcript anchor has already moved by the time the agent is
  // asked to do anything, and it is the one probe field that moves for free. If that alone
  // wakes the observer, a session whose hooks have lapsed (still reading `idle` because
  // nothing reported it working) resubmits the SAME code into the SAME personas, fails
  // identically, and does it again - burning the whole repair budget without a line changing.
  const h = await personaFeedbackRun("chatty-persona", "v-chatty-persona", "auto");
  reportIdle(h, "chatty-persona", h.agentSessionId, h.paneId);

  // The transcript grew. HEAD did not move and the working tree is byte-identical.
  h.transcript.anchor += 4096;
  await h.manager.sweepResumptions(SETTLED());

  assert.equal(
    h.store.listSubmissions(h.runId).length,
    1,
    "a transcript-only change opened a repair round with no repair in it",
  );
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  await h.manager.stop();
});

test("new staged text evidence re-arms an auto repair without a commit", async () => {
  const repo = realpathSync(tempDir("workflow-evidence-resumption-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    const focusedOutput = "TAP version 13\nok 13 - evidence-only repair\n";
    writeFileSync(join(repo, "evidence", "focused.tap"), focusedOutput);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo", repo] });
    const h = await personaFeedbackRun(
      "evidence-persona",
      "v-evidence-persona",
      "auto",
      undefined,
      undefined,
      repo,
    );
    const binding = h.store.getBinding(h.bindingId)!;
    const staged = await stageAgentWorkflowEvidence({
      store: h.store,
      noteKey: binding.noteKey,
      task: {
        repoRoot: repo,
        worktreePath: repo,
        baseSha: null,
        extraRepos: [],
      },
      fallbackRoot: repo,
      images: [],
      artifacts: [{
        kind: "text",
        clientItemId: "focused-log",
        path: "evidence/focused.tap",
        caption: "Focused regression output",
        repositoryScope: "repo-01",
      }],
    });
    assert.equal(staged.generation, 1);

    reportIdle(h, "evidence-persona", h.agentSessionId, h.paneId);
    await h.manager.sweepResumptions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(h.runId).length === 2,
      "text evidence did not open the next repair submission",
    );
    const submissions = h.store.listSubmissions(h.runId);
    const repair = submissions[1]!;
    await waitFor(
      () => {
        const context = h.store.getSubmission(repair.id)?.context as
          | { evidence?: { artifacts?: unknown[] } }
          | undefined;
        return context?.evidence?.artifacts?.length === 1;
      },
      "the text artifact was not frozen into the repair submission",
    );
    const captured = h.store.getSubmission(repair.id)?.context as unknown as WorkflowContextSnapshot;
    assert.equal(captured.evidence.artifacts?.[0]?.content, focusedOutput);
    assert.equal(captured.evidence.stagedImageGeneration, 1);
    assert.notEqual(repair.evidenceFingerprint, submissions[0]!.evidenceFingerprint);
    await h.manager.stop();
  } finally {
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Granting rounds to a run whose loop is supposed to close itself.
// ---------------------------------------------------------------------------

/**
 * Drive a persona run until its budget is gone and the observer has blocked it.
 *
 * The blocked state is produced BY the observer rather than written by hand, because the
 * thing under test is what a grant does to a run the observer stopped - and a hand-written
 * `round_limit` row would not carry the parked phase the real path records.
 */
async function spentPersonaRun(
  sessionId: string,
  versionId: string,
  resumptionPolicy: WorkflowResumptionPolicy | null,
): Promise<Harness & { runId: string; bindingId: string; agentSessionId: string; paneId: string }> {
  const h = await personaFeedbackRun(
    sessionId,
    versionId,
    resumptionPolicy,
    undefined,
    undefined,
    "/repo",
    { maxRepairRounds: 1 },
  );
  // Driven by hand rather than by the sweep, so the same helper reaches the spent state under
  // BOTH resumption policies - a `manual` version is never touched by the observer, and that
  // is the whole point of the counter-example this feeds.
  h.head.sha = "head-2";
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  const second = await h.manager.resubmit(h.runId, { requestId: "spend-1", evidence: [] });
  assert.equal(second.ok, true, "round 2 was refused");
  await waitFor(
    () => h.store.latestSubmission(h.runId)?.round === 2
      && h.store.getRun(h.runId)?.status === "waiting_for_session",
    "round 2 never parked",
  );
  // Round 2 of 1, so the next attempt is over budget. Under `auto` the observer is what
  // discovers that; under `manual` the observer never looks at the run at all, so the manual
  // round is. Both go through the one store helper, so both record the parked phase - which
  // is the fact the grant under test reads back.
  h.head.sha = "head-3";
  reportIdle(h, sessionId, h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  if (h.store.getRun(h.runId)?.currentPhase !== "round_limit") {
    const over = await h.manager.resubmit(h.runId, { requestId: "spend-2", evidence: [] });
    assert.equal(over.ok, false, "an over-budget manual round was accepted");
    assert.equal(over.ok === false ? over.reason : "", "round_limit");
  }
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "round_limit", "the run never went spent");
  return h;
}

/**
 * The half of the grant that was missing, and the reason it read as a button that did nothing.
 *
 * `grantRepairRounds` raised the budget and left the run `blocked`, on the documented grounds
 * that "the resumption observer is not involved". That was true of every version published
 * before built-in 7 and false of every one after it: `sweepResumptions` filters on
 * `waiting_for_session` and nothing else, so on precisely the workflows whose posture is
 * "the loop closes itself", the grant was the one place it could not. The operator saw a
 * primary swap label and a run that never moved again without a second click.
 */
test("a grant hands a self-resuming run back to its own observer", async () => {
  const h = await spentPersonaRun("grant-auto", "v-grant-auto", "auto");
  const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-1", rounds: 2 });
  assert.equal(granted.ok, true, "the grant was refused");

  const run = h.store.getRun(h.runId)!;
  assert.equal(run.maxRepairRounds, 3, "the budget did not move");
  assert.equal(run.status, "waiting_for_session", "the grant left the run where nothing polls it");
  assert.equal(
    run.currentPhase,
    "persona_feedback",
    "the grant restored a phase the run was never parked in",
  );

  // And the observer now does the rest, with no second click - but only because the session
  // actually did something. That is the safety property the restore inherits for free.
  h.head.sha = "head-4";
  reportIdle(h, "grant-auto", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.latestSubmission(h.runId)?.round === 3,
    "the granted round never opened by itself",
  );
  assert.equal(h.store.latestSubmission(h.runId)?.triggerSource, "session");
  await h.manager.stop();
});

/**
 * The grant has to still be readable on a run long enough to have needed one.
 *
 * The notice was first derived in the browser by scanning `detail.events`, and those are a
 * page - the OLDEST two hundred rows, plus a cursor an operator has to click for the rest. A
 * grant cannot happen until a run has exhausted its repair budget, so it is a late event by
 * construction, and a run that spent five rounds is exactly the run whose first two hundred
 * events are all older than it. The notice would have been missing on every run that had
 * actually been granted anything - the reported silence, restored by the fix for it.
 *
 * The filler is written BEFORE the grant, which is the mechanism rather than a detail of the
 * fixture: the page is `id > 0 ORDER BY id ASC LIMIT 200`, so what hides a grant is the two
 * hundred rounds' worth of history in front of it, not anything that happens afterwards.
 */
test("the grant survives being pushed off the event page", async () => {
  const h = await spentPersonaRun("grant-paged", "v-grant-paged", "auto");
  for (let index = 0; index < 201; index += 1) {
    h.store.appendEvent(h.runId, "resumption_withheld", {
      submissionId: null,
      round: null,
      reason: "session_busy",
    });
  }
  const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-paged-1", rounds: 2 });
  assert.equal(granted.ok, true, "the grant was refused");

  const detail = h.store.runDetail(h.runId)!;
  assert.equal(
    detail.events.some((event) => event.kind === "repair_rounds_granted"),
    false,
    "the fixture failed to push the grant off the page, so this proves nothing",
  );
  assert.deepEqual(detail.repairGrant, { round: 2, from: 1, to: 3 });
  assert.equal(
    runGrantNotice(detail),
    "Repair budget raised. Round 4 is now the last this run can reach.",
  );
  await h.manager.stop();
});

// Filler written BEFORE the claim: what hides it is the history in front of it.
test("a refused completion claim reaches run detail from the whole ledger, not the page", async () => {
  const h = await spentPersonaRun("claim-paged", "v-claim-paged", "manual");
  assert.equal(h.store.getRun(h.runId)?.status, "blocked", "the fixture never blocked the run");
  for (let index = 0; index < 201; index += 1) {
    h.store.appendEvent(h.runId, "resumption_withheld", {
      submissionId: null,
      round: null,
      reason: "session_busy",
    });
  }

  const binding = h.store.getBinding(h.bindingId)!;
  // After the blocked round's own submission: a refusal is dated by the run's history, so a
  // claim stamped before the round it bounced off would read as already answered.
  const claimAt = h.store.latestSubmission(h.runId)!.createdAt + 1;
  const claimed = h.store.claimForemanCompletion({
    binding,
    completionKind: "drain",
    marker: "claim-paged-marker",
    expectedWorkCycle: null,
    summary: "Re-registered the screenshot and finished again",
    evidenceFingerprint: "fingerprint-after-repair",
    expectedIntent: null,
    runId: "claim-paged-run",
    submissionId: "claim-paged-submission",
    // The boundary is not what is under test, and spending it would need the guard armed.
    retireGuard: false,
    intent: FIXTURE_RUN_INTENT,
    now: claimAt,
  });
  assert.equal(claimed.result.claimed, true);
  assert.equal(claimed.result.claimed && claimed.result.state, "blocked");
  assert.equal(claimed.result.claimed && claimed.result.submissionId, null);
  assert.equal(h.store.getRun(h.runId)?.status, "blocked");

  const detail = h.store.runDetail(h.runId)!;
  assert.equal(
    detail.events.some((event) => event.kind === "workflow_completion_claimed"),
    false,
    "the fixture failed to push the claim off the page, so this proves nothing",
  );
  assert.deepEqual(detail.refusedCompletion, {
    at: claimAt,
    completionKind: "drain",
    summary: "Re-registered the screenshot and finished again",
  });
  assert.match(
    runRefusedCompletionSentence(detail, claimAt + 3_600_000) ?? "",
    /This session finished again 1h ago/,
  );
  await h.manager.stop();
});

/*
 * A refused claim is dated by the run's own history, not by the run merely being blocked. It
 * records no submission of its own, so a round opened after it is what proves the run moved on.
 */
test("a round opened after a refused claim retires it, with no second claim involved", async () => {
  const h = await spentPersonaRun("claim-stale", "v-claim-stale", "auto");
  const binding = h.store.getBinding(h.bindingId)!;
  const claimAt = h.store.latestSubmission(h.runId)!.createdAt + 1;
  const refused = h.store.claimForemanCompletion({
    binding,
    completionKind: "drain",
    marker: "claim-stale-1",
    expectedWorkCycle: null,
    summary: "the turn the run would not take",
    evidenceFingerprint: "fingerprint-stale",
    expectedIntent: null,
    runId: "claim-stale-unused",
    submissionId: "claim-stale-submission",
    retireGuard: false,
    intent: FIXTURE_RUN_INTENT,
    now: claimAt,
  });
  assert.equal(refused.result.claimed && refused.result.state, "blocked");
  assert.equal(refused.result.claimed && refused.result.submissionId, null);
  assert.equal(h.store.runDetail(h.runId)!.refusedCompletion?.at, claimAt);

  // The operator grants and resubmits by hand. No completion claim is involved, so the only
  // thing that can retire the refusal is the round itself.
  assert.equal(
    h.manager.grantRepairRounds(h.runId, { requestId: "grant-stale", rounds: 2 }).ok,
    true,
    "the grant was refused",
  );
  h.head.sha = "head-stale";
  reportIdle(h, "claim-stale", h.agentSessionId, h.paneId);
  const resumed = await h.manager.resubmit(h.runId, { requestId: "stale-round", evidence: [] });
  assert.equal(resumed.ok, true, "the manual round was refused");
  assert.ok(h.store.latestSubmission(h.runId)!.createdAt >= claimAt);

  // Whatever the run does next, that claim is no longer the story. Blocking it again for an
  // unrelated reason must not caption the new block with the old turn.
  h.store.setRunState(h.runId, "blocked", "image_evidence_capture", {
    error: "Evidence image changed after it was staged; register it again",
    code: "image_changed",
  }, claimAt + 3_000);
  const detail = h.store.runDetail(h.runId)!;
  assert.equal(detail.run.status, "blocked");
  assert.equal(detail.refusedCompletion, null);
  assert.equal(runRefusedCompletionSentence(detail, claimAt + 3_000), null);
  // The claim is still in the ledger; what changed is that it no longer dates this block.
  assert.equal(
    h.store.listEvents(h.runId).filter((e) => e.kind === "workflow_completion_claimed").length,
    1,
  );
  await h.manager.stop();
});

test("a newer accepted claim retires the refused one instead of leaving it on the header", async () => {
  const h = await spentPersonaRun("claim-superseded", "v-claim-superseded", "auto");
  assert.equal(h.store.getRun(h.runId)?.status, "blocked", "the fixture never blocked the run");
  const binding = h.store.getBinding(h.bindingId)!;
  const claimAt = h.store.latestSubmission(h.runId)!.createdAt + 1;
  const claim = (marker: string, submissionId: string, now: number) =>
    h.store.claimForemanCompletion({
      binding,
      completionKind: "drain",
      marker,
      expectedWorkCycle: null,
      summary: `the session's account of ${marker}`,
      evidenceFingerprint: `fingerprint-${marker}`,
      expectedIntent: null,
      // Only consulted when a claim has to CREATE a run, which neither of these does.
      runId: `claim-superseded-unused-${marker}`,
      submissionId,
      retireGuard: false,
      intent: FIXTURE_RUN_INTENT,
      now,
    });

  const refused = claim("superseded-1", "claim-superseded-submission-1", claimAt);
  assert.equal(refused.result.claimed && refused.result.state, "blocked");
  assert.equal(refused.result.claimed && refused.result.submissionId, null);
  const blockedDetail = h.store.runDetail(h.runId)!;
  assert.equal(blockedDetail.refusedCompletion?.at, claimAt);
  assert.match(
    runRefusedCompletionSentence(blockedDetail, claimAt) ?? "",
    /This session finished again/,
    "the refusal must be on the header before the test can prove it leaves",
  );

  // Hands a self-resuming run back to its observer, so the next claim is not a second refusal.
  assert.equal(
    h.manager.grantRepairRounds(h.runId, { requestId: "grant-superseded", rounds: 2 }).ok,
    true,
    "the grant was refused",
  );
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");

  const accepted = claim("superseded-2", "claim-superseded-submission-2", claimAt + 1_000);
  assert.equal(
    accepted.result.claimed && accepted.result.state,
    "resubmitted",
    "the second claim must be ACCEPTED, or this proves nothing about the newest-claim rule",
  );

  const movedOn = h.store.runDetail(h.runId)!;
  assert.equal(movedOn.refusedCompletion, null);
  assert.equal(runRefusedCompletionSentence(movedOn, claimAt + 1_000), null);
  // Both claims are still on the run, so the null above is the ordering rule.
  assert.deepEqual(
    h.store.listEvents(h.runId)
      .filter((event) => event.kind === "workflow_completion_claimed")
      .map((event) => (event.payload as { state?: string }).state),
    ["blocked", "resubmitted"],
  );
  await h.manager.stop();
});

/**
 * A replayed grant is that grant, and the route says so.
 *
 * The action store deliberately RETAINS its request id across a failed response, so a network
 * error on a grant that actually committed comes back with the same id. The manager has always
 * answered that with `idempotent: true` off the event ledger; what was missing was the route
 * passing it on, and then anything pinning either half - which is why a reader could
 * reasonably conclude the flag was hard-coded false.
 *
 * Driven through the HTTP route rather than the manager, because the manager's half was never
 * the doubtful one: the question is what a browser is told.
 */
test("a replayed grant is reported as a replay, and grants nothing twice", async () => {
  const h = await spentPersonaRun("grant-replay", "v-grant-replay", "auto");
  const grant = async (): Promise<Response> =>
    await h.app.request(`/api/workflow-runs/${h.runId}/grant-rounds`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body: JSON.stringify({ requestId: "grant-replay-1", rounds: 2 }),
    });

  const first = await grant();
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { idempotent: boolean }).idempotent, false);
  assert.equal(h.store.getRun(h.runId)?.maxRepairRounds, 3);

  const replay = await grant();
  assert.equal(replay.status, 200, "a replay must not come back as the run_not_waiting refusal");
  assert.equal(
    (await replay.json() as { idempotent: boolean }).idempotent,
    true,
    "a replay reported as a fresh grant is the distinction this field exists to draw",
  );
  assert.equal(
    h.store.getRun(h.runId)?.maxRepairRounds,
    3,
    "the replay granted a second pair of rounds",
  );
  await h.manager.stop();
});

/**
 * The counter-example, and the reason the restore is conditional rather than unconditional.
 *
 * Nothing is coming for a `manual` run. Restoring its status would replace an honest "this
 * stopped" with a "still working" that no observer is working on - which is the exact trade
 * the Inspector arm of this method already exists to refuse.
 */
test("a grant on a run that does not resume itself leaves it blocked for a human", async () => {
  const h = await spentPersonaRun("grant-manual", "v-grant-manual", "manual");
  const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-2", rounds: 2 });
  assert.equal(granted.ok, true);
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.maxRepairRounds, 3, "the budget did not move");
  assert.equal(run.status, "blocked", "a manual run was told it was working again");
  assert.equal(run.currentPhase, "round_limit");

  // The manual round is still available and still opens the next one, exactly as before.
  const resumed = await h.manager.resubmit(h.runId, { requestId: "manual-1", evidence: [] });
  assert.equal(resumed.ok, true, "the granted budget did not reach the manual round");
  assert.equal(h.store.latestSubmission(h.runId)?.round, 3);
  await h.manager.stop();
});

test("a round grant after capture_error is refused with one repair round left", async t => {
  const h = await personaFeedbackRun("grant-capture-unspent", "v-grant-capture-unspent", "auto",
    undefined, undefined, "/repo", { maxRepairRounds: 2 });
  t.after(() => h.manager.stop());

  // Round 2 uses one of the two permitted repairs.
  const now = Date.now();
  const { submission } = h.store.createRepairSubmission({
    id: "unspent-capture-2", runId: h.runId, round: 2, triggerSource: "session",
    triggerKey: `resume:${h.runId}:${h.store.latestSubmission(h.runId)!.evidenceFingerprint}`,
    context: {}, evidence: {}, now,
  });
  h.store.setSubmissionState(submission.id, "failed", now);
  h.store.setRunState(h.runId, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" }, now);

  const summary = h.store.runSummary(h.runId)!;
  assert.equal(summary.round, 2);
  assert.equal(summary.maxRepairRounds, 2);
  assert.ok(summary.recovery);
  assert.equal(summary.recovery.operations.includes("grant-rounds"), false);
  assert.equal(summary.recovery.resubmit?.captureSubmissionId, submission.id);

  const grant = h.manager.grantRepairRounds(h.runId, { requestId: "grant-before-limit", rounds: 1 });
  assert.equal(grant.ok, false);
  assert.equal(grant.reason, "run_not_waiting");
  assert.equal(h.store.getRun(h.runId)!.maxRepairRounds, summary.maxRepairRounds);
});

for (const overLimit of [true, false]) {
  test(`a round grant after capture_error permits one explicit resubmission (${overLimit ? "round_limit" : "direct grant"})`, async () => {
    const name = overLimit ? "grant-capture-limit" : "grant-capture-direct";
    const h = await spentPersonaRun(name, `v-${name}`, "auto");
    h.store.setRunState(h.runId, "blocked", "capture_error", { code: "ENOSPC", error: "Disk full" });
    if (overLimit) h.store.blockForRoundLimit(h.store.getRun(h.runId)!);
    assert.equal(h.store.runSummary(h.runId)?.recovery?.primary, "grant-rounds");
    const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-capture", rounds: 1 });
    assert.ok(granted.ok);
    assert.equal(granted.value.status, "blocked");
    assert.equal(granted.value.maxRepairRounds, 2);
    const retry = { requestId: "after-freeing-space", evidence: [] };
    const captureEvents = () => h.store.listEvents(h.runId).filter(event => event.kind === "submission_captured");
    const before = captureEvents();
    const fresh = await h.manager.resubmit(h.runId, retry);
    assert.ok(fresh.ok);
    assert.equal(fresh.value.submission.round, 3);
    const captured = captureEvents();
    assert.equal(captured.length, before.length + 1);
    assert.partialDeepStrictEqual(captured.at(-1)?.payload, { submissionId: fresh.value.submission.id });
    const ids = h.store.listSubmissions(h.runId).map(submission => submission.id);
    assert.equal(ids.length, 3);
    const replay = await h.manager.resubmit(h.runId, retry);
    assert.ok(replay.ok && replay.idempotent);
    assert.equal(replay.value.submission.id, fresh.value.submission.id);
    assert.deepEqual(h.store.listSubmissions(h.runId).map(submission => submission.id), ids);
    assert.deepEqual(captureEvents(), captured);
    await h.manager.stop();
  });
}

/**
 * A run blocked by a build that never recorded its parked phase must not be guessed at.
 *
 * Restoring one of those into a phase whose branch never ran is worse than leaving it where
 * it is, so absence keeps the behaviour the run was blocked under.
 */
test("a grant leaves a run blocked when the parked phase was never recorded", async () => {
  const h = await spentPersonaRun("grant-legacy", "v-grant-legacy", "auto");
  // Exactly what a pre-feature daemon wrote: the budget, and nothing else.
  h.store.setRunState(h.runId, "blocked", "round_limit", {
    maxRepairRounds: h.store.getRun(h.runId)!.maxRepairRounds,
  });
  const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-3", rounds: 2 });
  assert.equal(granted.ok, true);
  assert.equal(h.store.getRun(h.runId)?.status, "blocked");
  assert.equal(h.store.getRun(h.runId)?.maxRepairRounds, 3, "the budget still moved");
  await h.manager.stop();
});

/**
 * A run parked after `unchanged_evidence_exhausted` records that phase as its parked phase.
 * The lifecycle table only persists it as `blocked`, so restoring it to `waiting_for_session`
 * threw inside the grant transaction and the route answered 500.
 */
test("a grant on a run parked after unchanged_evidence_exhausted succeeds and stays blocked", async () => {
  const h = await spentPersonaRun("grant-unchanged", "v-grant-unchanged", "auto");
  const spent = h.store.getRun(h.runId)!;
  h.store.setRunState(h.runId, "blocked", "unchanged_evidence_exhausted", {
    evidenceFingerprint: "fp", unchangedRefusals: 3,
  });
  h.store.blockForRoundLimit(h.store.getRun(h.runId)!);
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "round_limit");

  const granted = h.manager.grantRepairRounds(h.runId, { requestId: "grant-unchanged-1", rounds: 2 });
  assert.equal(granted.ok, true, "the grant was refused or threw");
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.maxRepairRounds, spent.maxRepairRounds + 2);
  assert.equal(run.status, "blocked", "an unrecoverable restore must leave the run blocked");
  await h.manager.stop();
});

/**
 * The original 500, reproduced through the real store.
 *
 * The defective restore is injected at the store's `grantRunRepairRounds` boundary exactly as
 * the old build issued it: `waiting_for_session` with the parked phase
 * `unchanged_evidence_exhausted`. The call delegates to the real method, so the real
 * `assertRunLifecycle` throws inside the real transaction. The manager must turn that typed
 * rejection into a conflict with a public message, with the whole transaction rolled back
 * (the budget raise included), instead of letting the route answer 500.
 */
async function parkedAfterUnchangedEvidence(sessionId: string, versionId: string) {
  const h = await spentPersonaRun(sessionId, versionId, "auto");
  h.store.setRunState(h.runId, "blocked", "unchanged_evidence_exhausted", {
    evidenceFingerprint: "fp", unchangedRefusals: 3,
  });
  h.store.blockForRoundLimit(h.store.getRun(h.runId)!);
  return h;
}

test("a grant whose restore the lifecycle table rejects is refused with a conflict and rolled back", async () => {
  const h = await parkedAfterUnchangedEvidence("grant-throws", "v-grant-throws");
  const before = h.store.getRun(h.runId)!;
  const eventsBefore = h.store.listEvents(h.runId).length;

  const real = h.store.grantRunRepairRounds.bind(h.store);
  h.store.grantRunRepairRounds = (id, max, _restore, epoch, event, now) => real(id, max, {
    status: "waiting_for_session", phase: "unchanged_evidence_exhausted", gateState: null,
  }, epoch, event, now);
  let refused;
  try {
    refused = h.manager.grantRepairRounds(h.runId, { requestId: "grant-throws-1", rounds: 2 });
  } finally {
    h.store.grantRunRepairRounds = real;
  }
  assert.equal(refused.ok, false, "the lifecycle rejection escaped as a success");
  assert.equal(refused.ok === false ? refused.reason : "", "conflict");
  const message = refused.ok === false ? refused.message : "";
  assert.doesNotMatch(message, /persisted as|waiting_for_session|Workflow run /, "internal text leaked");
  const after = h.store.getRun(h.runId)!;
  assert.equal(after.status, before.status);
  assert.equal(after.currentPhase, before.currentPhase);
  assert.equal(after.maxRepairRounds, before.maxRepairRounds, "the rolled-back budget raise leaked");
  assert.equal(h.store.listEvents(h.runId).length, eventsBefore, "a grant event leaked");
  await h.manager.stop();
});

test("a store failure during a grant is not reported as a lifecycle conflict", async () => {
  const h = await parkedAfterUnchangedEvidence("grant-store-fault", "v-grant-store-fault");
  const real = h.store.grantRunRepairRounds.bind(h.store);
  h.store.grantRunRepairRounds = () => { throw new Error("database or disk is full"); };
  try {
    assert.throws(
      () => h.manager.grantRepairRounds(h.runId, { requestId: "grant-fault-1", rounds: 2 }),
      /database or disk is full/,
    );
  } finally {
    h.store.grantRunRepairRounds = real;
  }
  await h.manager.stop();
});

// ---------------------------------------------------------------------------
// Saying why a parked round is standing still.
// ---------------------------------------------------------------------------

function withheldReasons(h: Harness, runId: string): string[] {
  return h.store.listEvents(runId)
    .filter((event) => event.kind === "resumption_withheld")
    .map((event) => {
      const payload = event.payload;
      return payload && typeof payload === "object" && !Array.isArray(payload)
        ? String(payload.reason)
        : "";
    });
}

/**
 * The quietest failure the repair loop had.
 *
 * Every gate in `resumableRun` used to be a bare `return null`. A session that was told what
 * to fix and simply never acted looked exactly like a session that was busy, for as long as
 * it took a human to give up and click - and clicking spent a round to discover the tree was
 * untouched. Runs sat like that for most of a working day.
 */
test("an intent applied after the parked round lifts the unchanged-checkout hold, and nothing else", async () => {
  // Editable intent, phase 3: a parked run whose checkout did not move still resumes once the
  // operator applied a newer intent to it, the way a newly recorded decision lets it.
  const h = await personaFeedbackRun("adopted-parked", "v-adopted-parked", "auto");
  reportIdle(h, "adopted-parked", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(withheldReasons(h, h.runId), ["repository_unchanged"]);
  assert.equal(h.store.listSubmissions(h.runId).length, 1);

  const run = h.store.getRun(h.runId)!;
  assert.equal(run.intentState, "frozen");
  const judgedBefore = judgePrompts.length;
  const adopted = h.store.adoptRunIntent(h.runId, {
    intent: { ...run.intent!, rawGoal: "The intent the operator applied", frozenAt: Date.now() },
    changeId: null, actor: "human", surface: "desktop",
  });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.ok && adopted.adoption.afterRound, 1);
  // The checkout stays where it was: only the adoption can let round 2 through.
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(() => h.store.listSubmissions(h.runId).length === 2, "the parked run never resumed after the adoption");
  await waitFor(() => judgePrompts.length > judgedBefore, "round 2 never reached a judge");
  const round2 = h.store.listSubmissions(h.runId).find((submission) => submission.round === 2)!;
  assert.notEqual(round2.status, "failed", "round 2 was refused instead of judged");
  assert.match(judgePrompts.at(-1)!, /The intent the operator applied/, "round 2's judge did not receive the adopted intent");
  assert.ok(judgePrompts.slice(0, judgedBefore).every((prompt) => !prompt.includes("The intent the operator applied")),
    "round 1 was judged against the adopted intent");
  await h.manager.stop();
});

test("the observer records why it withheld, as a transition rather than a tick", async () => {
  const h = await personaFeedbackRun("withheld", "v-withheld", "auto");
  reportIdle(h, "withheld", h.agentSessionId, h.paneId);

  // Nothing changed in the repository, which is the reason an operator will meet most often -
  // and it is not a fault. It is the observer correctly refusing to spend a round.
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(withheldReasons(h, h.runId), ["repository_unchanged"]);

  // Ticking again does not repeat it. The sweep runs every fifteen seconds and a run can sit
  // parked for hours; a reason that has not changed is not news, and a per-tick event would
  // bury the ledger a person reads to find out what happened.
  await h.manager.sweepResumptions(SETTLED());
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(withheldReasons(h, h.runId), ["repository_unchanged"]);

  // A DIFFERENT reason is news, and lands in order. Together they are the account of the run.
  h.registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: h.agentSessionId,
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: h.paneId },
    prCreated: false,
  });
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(withheldReasons(h, h.runId), ["repository_unchanged", "session_busy"]);

  /*
   * And a reason that COMES BACK is recorded again, which is the half that makes the last
   * entry readable as the current one.
   *
   * De-duplicating globally on (submission, reason) would skip this write, because
   * `repository_unchanged` is already in the ledger - and `session_busy` would then stand as
   * the newest entry for the rest of the round. The header reads the newest entry, so it
   * would go on saying "the session is still working" about a session that had been idle for
   * an hour. A chat turn, a hook, or a test run is enough to produce that, so it is the
   * ordinary case rather than a corner of one.
   *
   * What keeps the ledger small is that a new entry costs a real session state change, not a
   * tick: the three sweeps above wrote one entry between them.
   */
  reportIdle(h, "withheld", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  await h.manager.sweepResumptions(SETTLED());
  assert.deepEqual(
    withheldReasons(h, h.runId),
    ["repository_unchanged", "session_busy", "repository_unchanged"],
    "a reason that returns is the current one and has to be recorded as such",
  );
  assert.equal(
    h.store.runDetail(h.runId)?.resumption?.reason,
    "repository_unchanged",
    "the header must report what holds now, not the newest reason it had never seen before",
  );
  await h.manager.stop();
});

/**
 * Run detail carries the answer, as its own field.
 *
 * Deriving it from `events` would answer correctly on a short run and silently stop answering
 * on a long one, because `events` is a page - which is exactly backwards, since the runs that
 * accumulate hundreds of events are the ones whose history is hardest to read.
 */
test("run detail carries the withheld reason, and drops it once the run moves", async () => {
  const h = await personaFeedbackRun("withheld-detail", "v-withheld-detail", "auto");
  reportIdle(h, "withheld-detail", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());

  const parked = h.store.runDetail(h.runId)!;
  assert.equal(parked.resumption?.reason, "repository_unchanged");
  assert.equal(parked.resumption?.round, 1);
  assert.equal(parked.resumption?.resumesItself, true, "an auto/live run must read as self-resuming");

  // Once the run is no longer parked the reason is history, and the ledger already holds it.
  // Repeating it in the header would explain a state the run has left.
  h.head.sha = "head-2";
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.latestSubmission(h.runId)?.round === 2,
    "the moved head never opened a round",
  );
  assert.equal(h.store.runDetail(h.runId)?.resumption, null);
  await h.manager.stop();
});

/**
 * The reminder that ends a silent stall.
 *
 * Reached only when every other gate has passed: the version resumes itself, the binding is
 * live, the session is present, settled and not waiting on a human, and its packet was
 * confirmed delivered. What is left is a session that was told what to fix, is not busy, and
 * has not touched the tree. The unchanged-evidence nudge cannot help there - it fires on a
 * capture refusal, which the automatic path never reaches.
 */
test("a parked round with a delivered packet and no work gets exactly one reminder", async () => {
  const h = await personaFeedbackRun(
    "parked-nudge",
    "v-parked-nudge",
    "auto",
    undefined,
    undefined,
    "/repo",
    { parkedReminderMs: 0 },
  );
  assert.equal(h.injected.length, 1, "only the repair packet has been typed so far");
  reportIdle(h, "parked-nudge", h.agentSessionId, h.paneId);

  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.listDeliveries(h.runId).some((delivery) =>
      delivery.kind === "parked_repair_reminder" && delivery.state === "delivered"),
    "the parked round was never reminded",
  );
  const reminder = h.injected.at(-1)!;
  assert.match(reminder, /This repair round has been open for/);
  assert.match(reminder, /no change to the\nrepository/);
  // It repeats what was asked rather than merely complaining that nothing happened.
  assert.match(reminder, /The review packet you were handed asked for this:/);
  // And it does not accuse: the session never claimed to be finished, so the blunt
  // unchanged-evidence wording would be answering a claim nobody made.
  assert.doesNotMatch(reminder, /reported complete/);

  // Exactly one. A reminder that repeats is a session's context spent on the daemon asking
  // the same question, and the second one has never unstuck anything.
  await h.manager.sweepResumptions(SETTLED());
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(
    h.store.listDeliveries(h.runId).filter((d) => d.kind === "parked_repair_reminder").length,
    1,
  );
  assert.equal(h.injected.length, 2, "the session was reminded more than once");
  await h.manager.stop();
});

/**
 * The reminder is the one delivery nothing is waiting for, so it is the one that must be
 * droppable.
 *
 * Everything the sweep checked can stop being true while the reminder's own two git reads
 * are running - a session picks up its turn, hits a permission prompt, or lands the repair -
 * and the reminder is written to lose that race rather than win it: no row, no packet, and
 * the next sweep reconsiders from nothing. A repair packet cannot behave that way, because
 * the round does not proceed without it. A courtesy reminder typed into a session that has
 * just started working is pure interruption, and one typed after the repair landed is false.
 *
 * Both cases are driven from inside the reminder's OWN repository read - the second of the
 * two the sweep makes, the observer's being the first - because that read is the only window
 * there is. Firing during the observer's read instead would prove only that the reminder
 * rechecks something, and would pass just as happily with every gate asked before the await,
 * where nothing can have changed yet.
 */
/** Fire `fn` on the Nth repository read of this sweep, counting from one. */
function onProbeCall(h: Harness, call: number, fn: () => void): void {
  let seen = 0;
  h.duringProbe.fn = () => {
    seen += 1;
    if (seen === call) fn();
  };
}

test("a reminder loses every race it can be in, and leaves nothing behind", async () => {
  const busy = await personaFeedbackRun(
    "parked-busy", "v-parked-busy", "auto", undefined, undefined, "/repo",
    { parkedReminderMs: 0 },
  );
  reportIdle(busy, "parked-busy", busy.agentSessionId, busy.paneId);
  // The session picks up its turn while the daemon is reading the repository for the reminder.
  onProbeCall(busy, 2, () => {
    busy.registry.applyHook({
      agent: "claude",
      event: "PreToolUse",
      sessionId: busy.agentSessionId,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: busy.paneId },
      prCreated: false,
    });
  });
  await busy.manager.sweepResumptions(SETTLED());
  // `stop` awaits every tracked background task, which is what makes an assertion about a
  // delivery that must NOT exist a real one rather than a race the test happens to win.
  await busy.manager.stop();
  assert.deepEqual(
    busy.store.listDeliveries(busy.runId).filter((d) => d.kind === "parked_repair_reminder"),
    [],
    "a session that started working was reminded anyway",
  );
  // Skipped by a gate, not lost to a crash. A thrown reminder also produces no delivery, so
  // without this the assertion above would pass for entirely the wrong reason.
  assert.deepEqual(
    busy.store.listEvents(busy.runId).filter((e) => e.kind === "parked_reminder_failed"),
    [],
  );
  assert.equal(busy.injected.length, 1, "only the repair packet should have been typed");

  const repaired = await personaFeedbackRun(
    "parked-raced", "v-parked-raced", "auto", undefined, undefined, "/repo",
    { parkedReminderMs: 0 },
  );
  reportIdle(repaired, "parked-raced", repaired.agentSessionId, repaired.paneId);
  // And the repair itself lands in the same window. The reminder's whole sentence is "no
  // change to the repository", so sending it here would not be untimely, it would be untrue.
  onProbeCall(repaired, 2, () => { repaired.head.sha = "head-repaired"; });
  await repaired.manager.sweepResumptions(SETTLED());
  await repaired.manager.stop();
  assert.deepEqual(
    repaired.store.listDeliveries(repaired.runId).filter((d) => d.kind === "parked_repair_reminder"),
    [],
    "the reminder claimed nothing had changed about a repository that had",
  );
  assert.deepEqual(
    repaired.store.listEvents(repaired.runId).filter((e) => e.kind === "parked_reminder_failed"),
    [],
  );
});

// ---------------------------------------------------------------------------
// The manual round, and what it refuses to spend.
// ---------------------------------------------------------------------------

/**
 * The button used to spend a round proving what two git reads already knew.
 *
 * The observer has always declined to open a round whose repository is byte-identical to the
 * failed one. `manager.resubmit` never asked, and its capture-time guard could not catch it:
 * that guard compared the submission's identity, which includes the transcript anchor, and
 * typing the repair packet into the pane is itself a transcript write. In the ledger this was
 * measured against, twelve of twenty manually-opened rounds reviewed byte-identical trees.
 */
test("a manual round refuses work that has not moved, and spends nothing", async () => {
  const h = await personaFeedbackRun("manual-unchanged", "v-manual-unchanged", "auto");
  const refused = await h.manager.resubmit(h.runId, { requestId: "same-1", evidence: [] });
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false ? refused.reason : "", "unchanged_repository");
  assert.match(
    refused.ok === false ? refused.message : "",
    /repository has not changed since round 1/,
  );
  assert.equal(h.store.listSubmissions(h.runId).length, 1, "the refusal spent a round anyway");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "unchanged_repository");

  // It is a question, not the observer's refusal. A human sometimes holds evidence the
  // repository cannot - a manual verification recorded in the transcript is the documented
  // case - so confirming proceeds, and the round is spent knowingly.
  const confirmed = await h.manager.resubmit(h.runId, {
    requestId: "same-2",
    evidence: [],
    resubmitUnchanged: true,
  });
  assert.equal(confirmed.ok, true, "the confirmed round was refused");
  assert.equal(h.store.latestSubmission(h.runId)?.round, 2);
  await h.manager.stop();
});

for (const sameRequestId of [true, false]) {
  const outcome = sameRequestId ? "replays the winning request" : "rejects the stale request";
  test(`a freshness-dependent resubmission ${outcome} after its probe`, async t => {
    const name = sameRequestId ? "probe-replay" : "probe-conflict";
    const h = await personaFeedbackRun(name, `v-${name}`, "manual");
    t.after(() => h.manager.stop());
    const parent = h.store.latestSubmission(h.runId)!;
    const waitingRequestId = sameRequestId ? "operator-round-2" : "delayed-round-2";
    const requests: Array<Promise<Response>> = [];
    h.duringProbe.fn = async () => {
      h.duringProbe.fn = null;
      const winningRequest = postResubmit(h, h.runId, {
        requestId: "operator-round-2", resubmitUnchanged: true, expectedSubmissionId: parent.id,
      }).then(async response => {
        assert.equal(response.status, 200, await response.clone().text());
        // Let the winner reach the original parked phase. Only its submission identity has moved.
        await waitFor(() => h.store.getRun(h.runId)?.currentPhase === "persona_feedback", "round 2 did not park");
        return response;
      });
      requests.push(winningRequest);
      await winningRequest;
    };

    const delayed = await postResubmit(h, h.runId, { requestId: waitingRequestId });
    assert.equal(requests.length, 1);
    const winner = await (await requests[0]!).json() as { submission: { id: string; round: number }; idempotent: boolean };
    assert.equal(winner.idempotent, false);
    assert.equal(winner.submission.round, 2);
    if (sameRequestId) {
      assert.equal(delayed.status, 200, await delayed.clone().text());
      const replay = await delayed.json() as typeof winner;
      assert.equal(replay.idempotent, true);
      assert.equal(replay.submission.id, winner.submission.id);
    } else {
      assert.equal(delayed.status, 409, await delayed.clone().text());
      assert.equal((await delayed.json()).code, "workflow_conflict");
    }
    assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
    assert.deepEqual(h.store.listSubmissions(h.runId).map(s => s.id), [parent.id, winner.submission.id]);
    assert.equal(h.store.listAttempts(winner.submission.id).filter(a => a.nodeId === "persona").length, 1);
    assert.ok(!h.store.listEvents(h.runId).some(event => event.kind === "resubmit_refused_unchanged_repository"));
  });
}

for (const changedHead of [false, true]) {
  test(`an explicit review starts once with ${changedHead ? "a changed" : "the same"} head`, async (t) => {
    const name = changedHead ? "explicit-new-head" : "explicit-same-head";
    const h = await personaFeedbackRun(name, `v-${name}`, "auto");
    t.after(() => h.manager.stop());
    const path = `/api/workflow-runs/${h.runId}`;
    const response = await h.app.request(path, { headers: { host: "127.0.0.1:7317" } });
    assert.equal(response.status, 200, await response.clone().text());
    const detail = await response.json() as WorkflowRunDetail;
    const move = runNextMove(detail);
    assert.equal(move?.kind, "resubmit");
    const send = (requestId: string) => h.app.request(`${path}/resubmit`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ requestId, ...move.body }),
    });
    if (changedHead) h.head.sha = "head-2";
    const [first, replay] = await Promise.all([send("explicit-review"), send("explicit-review")]);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(replay.status, 200, await replay.clone().text());
    const accepted = await first.json() as { submission: { id: string; round: number }; idempotent: boolean };
    const repeated = await replay.json() as typeof accepted;
    assert.equal(accepted.submission.round, 2);
    assert.equal(repeated.submission.id, accepted.submission.id);
    assert.equal(Number(accepted.idempotent) + Number(repeated.idempotent), 1);
    const [original, next] = h.store.listSubmissions(h.runId);
    assert.ok(original?.repositoryFingerprint && next?.repositoryFingerprint);
    assert.equal(original.repositoryFingerprint === next.repositoryFingerprint, !changedHead);
    await waitFor(() => h.store.getRun(h.runId)?.status === "waiting_for_session", "round 2 did not park");

    const delayedReplay = await send("explicit-review");
    assert.equal(delayedReplay.status, 200);
    const delayed = await delayedReplay.json() as typeof accepted;
    assert.equal(delayed.idempotent, true);
    assert.equal(delayed.submission.id, accepted.submission.id);

    // Another window can deliver the same observed action with a different request ID.
    const stale = await send("another-window");
    assert.equal(stale.status, 409);
    assert.equal(h.store.listSubmissions(h.runId).length, 2);
    assert.equal(h.store.listAttempts(accepted.submission.id).filter(a => a.nodeId === "persona").length, 1);
  });
}

test("an observer and an explicit review racing for a changed head start only one round", async (t) => {
  const name = "explicit-review-race";
  const h = await personaFeedbackRun(name, `v-${name}`, "auto");
  t.after(() => h.manager.stop());
  const parent = h.store.latestSubmission(h.runId)!;
  h.head.sha = "head-2";
  reportIdle(h, name, h.agentSessionId, h.paneId);
  const requests: Array<ReturnType<typeof h.manager.resubmit>> = [];
  h.duringProbe.fn = () => {
    h.duringProbe.fn = null;
    requests.push(h.manager.resubmit(h.runId, {
      requestId: "operator-round-2", resubmitUnchanged: true, expectedSubmissionId: parent.id,
    }));
  };
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(requests.length, 1);
  assert.equal((await requests[0]!).ok, true);
  assert.deepEqual(h.store.listSubmissions(h.runId).map(s => [s.round, s.triggerSource]), [[1, "manual"], [2, "manual"]]);
});

/**
 * A run blocked because a check's worktree could not be handed back never asked for a repair:
 * the check passed and its result was withheld. Resubmitting the same repository is the whole
 * recovery, and refusing it as unchanged left the operator a manual trigger as the only route.
 */
test("a resubmission of a run blocked on check cleanup is accepted for an unchanged repository", async () => {
  const h = await personaFeedbackRun("cleanup-unchanged", "v-cleanup-unchanged", "auto");
  h.store.setRunState(h.runId, "blocked", "check_cleanup_unresolved", {
    nodeId: "persona",
    attempts: 1,
    error: "the worktree could not be handed back (timed out after 30 s), and the lease is kept",
  });

  const accepted = await h.manager.resubmit(h.runId, { requestId: "cleanup-1", evidence: [] });
  assert.equal(accepted.ok, true, accepted.ok === false ? accepted.message : "");
  assert.equal(h.store.latestSubmission(h.runId)?.round, 2);
  assert.equal(
    h.store.listEvents(h.runId).some((event) => event.kind === "resubmit_refused_unchanged_repository"),
    false,
    "the unchanged-repository refusal still fired for a withheld check",
  );
  assert.notEqual(h.store.getRun(h.runId)?.currentPhase, "unchanged_repository");
  // Capture finished on the byte-identical repository, and the round went on to review it
  // rather than stopping at the capture-time unchanged guard.
  const [first, second] = h.store.listSubmissions(h.runId);
  assert.equal(second?.round, 2);
  assert.ok(first?.repositoryFingerprint, "round 1 stored no repository fingerprint");
  assert.equal(second?.repositoryFingerprint, first?.repositoryFingerprint);
  assert.deepEqual(
    h.store.listAttempts(second!.id).filter((a) => a.nodeId === "persona").map((a) => a.state),
    ["completed"],
    "round 2 never reached its persona review",
  );
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
  await h.manager.stop();
});

/**
 * The resubmission above is the recovery only once the blocked check's tree is accounted for.
 * While its lease is still live, a fresh round would lease a second tree beside the first,
 * so the button refuses with what is still pending and opens no round.
 */
test("a resubmission waits while the blocked check's worktree lease is still live", async () => {
  const h = await personaFeedbackRun("cleanup-live", "v-cleanup-live", "auto");
  h.store.setRunState(h.runId, "blocked", "check_cleanup_unresolved", {
    nodeId: "persona",
    attempts: 1,
    error: "the worktree could not be handed back (timed out after 30 s), and the lease is kept",
  });
  h.checkLease.live = true;

  const pending = await h.manager.resubmit(h.runId, { requestId: "cleanup-live-1", evidence: [] });
  assert.equal(pending.ok, false);
  assert.equal(pending.ok === false && pending.reason, "conflict");
  assert.match(pending.ok === false ? pending.message : "", /still being cleaned up/);

  h.checkLease.attention = "operator action needed: move /tmp/check-1 out of the way.";
  const needsYou = await h.manager.resubmit(h.runId, { requestId: "cleanup-live-2", evidence: [] });
  assert.match(needsYou.ok === false ? needsYou.message : "", /needs you first\. operator action needed: move/);
  assert.equal(h.store.listSubmissions(h.runId).length, 1, "a round opened beside a live check lease");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "check_cleanup_unresolved");

  h.checkLease.live = false;
  const accepted = await h.manager.resubmit(h.runId, { requestId: "cleanup-live-3", evidence: [] });
  assert.equal(accepted.ok, true, accepted.ok === false ? accepted.message : "");
  assert.equal(h.store.latestSubmission(h.runId)?.round, 2);
  // The accepted resubmission starts a round in the background. Stop the manager so that work has
  // settled before the file closes the database, as every sibling test here does.
  await h.manager.stop();
});

test("an Inbox resubmit revalidates coverage after its repository probe", async (t) => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
  const h = await personaFeedbackRun("inbox-probe", "v-inbox-probe", "manual");
  t.after(() => h.manager.stop());
  reportIdle(h, "inbox-probe", h.agentSessionId, h.paneId);
  const expectations = () => {
    const run = h.manager.runs().find(({ id }) => id === h.runId);
    assert.ok(run?.attention);
    return { expectedInboxStopKey: run.attention.stopKey, expectedInboxRevision: run.updatedAt };
  };
  const before = expectations();
  h.head.sha = "head-with-repair";
  h.duringProbe.fn = () => {
    h.duringProbe.fn = null;
    assert.ok(h.manager.setNodesDisabled(h.runId, {
      requestId: "disable-during-probe", nodeIds: ["persona"], disabled: true,
    }, before.expectedInboxRevision + 1).ok);
  };
  const refusal = await h.manager.resubmit(h.runId, { requestId: "stale-inbox-resubmit", ...before });
  assert.equal(!refusal.ok && refusal.reason, "conflict");
  assert.equal(h.store.listSubmissions(h.runId).length, 1);

  const accepted = await h.manager.resubmit(h.runId, { requestId: "fresh-inbox-resubmit", ...expectations() });
  assert.ok(accepted.ok);
  assert.equal(h.store.listSubmissions(h.runId).length, 2);
});

/**
 * The guard that had fired twice in the system's entire history.
 *
 * `evidenceFingerprint` is the submission's IDENTITY and includes the transcript anchor, so
 * it had already moved by the time anyone could resubmit. Comparing the work instead is what
 * lets the refusal mean what it says - and it is the only thing that reaches a Foreman claim,
 * which never passes through the observer's repository probe at all.
 */
test("a transcript that grew is not a repair, even when the capture is reached", async () => {
  const h = await personaFeedbackRun("fingerprint", "v-fingerprint", "auto");
  const first = h.store.latestSubmission(h.runId)!;
  assert.ok(first.repositoryFingerprint, "the capture stored no work-only fingerprint");

  // The transcript moves; the tree does not. This is what delivering the packet alone does.
  h.transcript.anchor += 4096;
  const refused = await h.manager.resubmit(h.runId, {
    requestId: "grew-1",
    evidence: [],
    // Past the pre-capture probe deliberately, so the capture-time guard is the one on trial.
    resubmitUnchanged: false,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false ? refused.reason : "", "unchanged_repository");

  // Move the work, and the same capture runs: the guard is about the tree, not about caution.
  h.head.sha = "head-2";
  const accepted = await h.manager.resubmit(h.runId, { requestId: "grew-2", evidence: [] });
  assert.equal(accepted.ok, true);
  const second = h.store.latestSubmission(h.runId)!;
  assert.notEqual(
    second.repositoryFingerprint,
    first.repositoryFingerprint,
    "a moved head left the work-only fingerprint unchanged",
  );
  await h.manager.stop();
});

/**
 * A parked run whose resumption throws used to leave one trace: a daemon log line naming the
 * error's CLASS, which for a generic `Error` is the word `Error`. Nothing reached the run, and
 * the next tick wrote the same line again - hundreds of times for one run in the field.
 *
 * The reason now lands on the run as an event when it changes: freely for the first eight
 * failures in a row, then once a new reason repeats (through the 32nd failure in a row) and
 * otherwise only at a power of two. The log line carries the classified code and the bounded,
 * quoted message, and summarizes repeats at powers of two; and below the block threshold the
 * run is left where it was, because the next sweep must still be free to succeed.
 */
test("a resumption that throws records its reason once and summarizes repeats", async () => {
  const h = await personaFeedbackRun("resume-throws", "v-resume-throws", "auto");
  const parked = h.store.getRun(h.runId)!;
  const latest = h.store.latestSubmission(h.runId)!;
  h.head.sha = "head-2";
  reportIdle(h, "resume-throws", h.agentSessionId, h.paneId);

  let reason = "boom: the repository could not be read";
  h.duringProbe.fn = () => { throw new Error(reason); };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  const failures = () => h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  const failureLines = () => logged.filter((line) => line.includes("event=resumption_failed"));
  try {
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(failures().length, 1, "the failure left no run event");
    const { fingerprint, ...recorded } = failures()[0]!.payload as { fingerprint: string };
    assert.match(fingerprint, /^[0-9a-f]{32}$/);
    assert.deepEqual(recorded, {
      submissionId: latest.id,
      round: latest.round,
      code: "Error",
      error: "boom: the repository could not be read",
    });
    assert.equal(h.store.getRun(h.runId)?.status, parked.status, "a failed resumption moved the run");
    assert.equal(h.store.getRun(h.runId)?.currentPhase, parked.currentPhase);
    assert.equal(failureLines().length, 1);
    // The message, not just the class: `error=Error` alone is every failure at once.
    assert.match(
      failureLines()[0]!,
      new RegExp(`run=${h.runId} submission=${latest.id} error=Error `
        + `message="boom: the repository could not be read" attempt=1$`),
    );

    // Six more identical failures, one short of the block: no new events, and log lines
    // only at 2 and 4.
    for (let tick = 0; tick < 6; tick++) await h.manager.sweepResumptions(SETTLED());
    assert.equal(failures().length, 1, "an identical failure was recorded again");
    assert.deepEqual(
      failureLines().map((line) => /attempt=(\d+)/.exec(line)?.[1]),
      ["1", "2", "4"],
    );
    assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "seven failures blocked the run");

    // A different reason is a new fact: recorded on the Timeline, and it restarts the
    // identical count toward the block. The any-reason count and the log keep going.
    reason = "boom: a different reason";
    await h.manager.sweepResumptions(SETTLED());
    assert.equal(failures().length, 2);
    assert.equal((failures()[1]!.payload as { error: string }).error, "boom: a different reason");
    // The eighth failure in a row, logged at its power of two, carrying the new reason.
    assert.match(failureLines().at(-1)!, /message="boom: a different reason" attempt=8$/);
  } finally {
    console.error = original;
  }

  // The run was never blocked, so the sweep that no longer throws resumes it.
  h.duringProbe.fn = null;
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2, "the run did not resume once the failure cleared");
  await h.manager.stop();
});

test("a resumption failure with no message still names a reason on the run", async () => {
  const h = await personaFeedbackRun("resume-throws-blank", "v-resume-throws-blank", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "resume-throws-blank", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new TypeError("line one\nline two\u0000" + "x".repeat(2_000)); };
  const original = console.error;
  console.error = () => {};
  try {
    await h.manager.sweepResumptions(SETTLED());
    h.duringProbe.fn = () => { throw new RangeError(""); };
    await h.manager.sweepResumptions(SETTLED());
  } finally {
    console.error = original;
  }
  const failures = h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  assert.equal(failures.length, 2);
  const first = failures[0]!.payload as { code: string; error: string };
  assert.equal(first.code, "TypeError");
  assert.ok(first.error.startsWith("line one line two x"), first.error);
  assert.equal(first.error.length, 1_000, "the stored message was not bounded");
  const blank = failures[1]!.payload as { code: string; error: string };
  assert.deepEqual([blank.code, blank.error], ["RangeError", "RangeError"]);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("eight identical resumption failures block the run with the reason, and a resubmit recovers it", async () => {
  const h = await personaFeedbackRun("resume-blocks", "v-resume-blocks", "auto");
  const latest = h.store.latestSubmission(h.runId)!;
  h.head.sha = "head-2";
  reportIdle(h, "resume-blocks", h.agentSessionId, h.paneId);
  let probes = 0;
  h.duringProbe.fn = () => {
    probes += 1;
    throw new Error("boom: the repository could not be read");
  };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    for (let tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
    // Stopped: a ninth sweep does not try again.
    await h.manager.sweepResumptions(SETTLED());
  } finally {
    console.error = original;
  }
  assert.equal(probes, 8, "the sweep kept retrying a blocked run");

  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.deepEqual(run.gateState, {
    submissionId: latest.id,
    round: latest.round,
    attempts: 8,
    code: "Error",
    error: "boom: the repository could not be read",
  });
  const blocked = h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_blocked");
  assert.equal(blocked.length, 1);
  assert.deepEqual(blocked[0]!.payload, {
    submissionId: latest.id,
    round: latest.round,
    attempts: 8,
    code: "Error",
    error: "boom: the repository could not be read",
    rule: "identical",
    parkedPhase: "persona_feedback",
  });
  assert.equal(
    h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed").length,
    1,
    "the block re-recorded the failure",
  );
  assert.ok(
    logged.some((line) => line.includes(`event=resumption_blocked run=${h.runId}`) && line.endsWith("attempt=8 state=identical")),
    logged.join("\n"),
  );
  const { blockedPhaseClause } = await import("../src/shared/workflow-lifecycle.ts");
  assert.equal(blockedPhaseClause("resumption_failed"), "automatic resumption failed");

  // The operator's move: resubmitting opens the next round from the blocked state.
  h.duringProbe.fn = null;
  const resubmitted = await h.manager.resubmit(h.runId, { requestId: "after-block", evidence: [] });
  assert.equal(resubmitted.ok, true, JSON.stringify(resubmitted));
  assert.equal(h.store.latestSubmission(h.runId)?.round, 2);
  await h.manager.stop();
});

async function capturingErrors(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

/** Make `store.appendEvent` throw for one event kind until the returned restore is called. */
function failAppendFor(h: Harness, kind: string): () => void {
  const original = h.store.appendEvent.bind(h.store);
  h.store.appendEvent = ((runId, eventKind, payload, now, eventId) => {
    if (eventKind === kind) throw new Error(`disk full while writing ${kind}`);
    return original(runId, eventKind, payload, now, eventId);
  }) as typeof h.store.appendEvent;
  return () => { delete (h.store as { appendEvent?: unknown }).appendEvent; };
}

test("an evidence-readiness resumption that throws records its reason once and keeps retrying", async () => {
  const h = await personaFeedbackRun("readiness-throws", "v-readiness-throws", "auto");
  // A state the readiness branch owns: a capture the daemon restart interrupted.
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  const manager = h.manager as unknown as { resumeEvidenceReadiness: (runId: string, now: number) => Promise<void> };
  let calls = 0;
  manager.resumeEvidenceReadiness = async (runId) => {
    if (runId === h.runId) calls += 1;
    throw new Error("readiness boom: reservation row is locked");
  };
  const lines = await capturingErrors(async () => {
    for (let tick = 0; tick < 10; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  delete (h.manager as unknown as { resumeEvidenceReadiness?: unknown }).resumeEvidenceReadiness;

  const failures = h.store.listEvents(h.runId)
    .filter((event) => event.kind === "evidence_readiness_resumption_failed");
  assert.equal(failures.length, 1, "an identical readiness failure was recorded again");
  const { fingerprint, ...recorded } = failures[0]!.payload as { fingerprint: string };
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  assert.deepEqual(recorded, {
    submissionId: h.store.latestSubmission(h.runId)!.id,
    round: 1,
    code: "Error",
    error: "readiness boom: reservation row is locked",
  });
  // Retried every sweep, and never blocked by this path: it already sits in a state the
  // readiness branch owns, and the block is only for a parked `waiting_for_session` round.
  assert.equal(calls, 10);
  assert.equal(h.store.getRun(h.runId)?.status, "blocked");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "capture_interrupted");
  const mine = lines.filter((line) =>
    line.includes("event=evidence_readiness_resumption_failed") && line.includes(`run=${h.runId}`));
  assert.deepEqual(mine.map((line) => /attempt=(\d+)/.exec(line)?.[1]), ["1", "2", "4", "8"]);
  assert.match(mine[0]!, /message="readiness boom: reservation row is locked"/);
  await h.manager.stop();
});

test("blocking a parked round keeps its Inspector gate, and the next round still carries it", async () => {
  const { workflowInspectorGate } = await import("../src/shared/workflow-lifecycle.ts");
  const h = await inspectorFindingsRun(
    "block-gate",
    "agent-block-gate",
    "v-block-gate",
    91,
    "restart_workflow",
  );
  const gateOf = () => {
    const run = h.store.getRun(h.runId)!;
    return workflowInspectorGate({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
  };
  const before = gateOf();
  assert.equal(before?.prKey, "owner/repo#91", "the fixture did not park with a gate");

  h.head.sha = "head-2";
  reportIdle(h, "block-gate", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: probe failed"); };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  h.duringProbe.fn = null;

  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.deepEqual(gateOf(), before, "blocking dropped or altered the Inspector gate");
  const blocked = h.store.listEvents(h.runId).find((event) => event.kind === "resumption_blocked");
  assert.ok(blocked, "the block left no resumption_blocked entry");
  assert.equal((blocked.payload as { parkedPhase?: string }).parkedPhase, "inspector_findings");

  // The operator's next round starts from the block and keeps the pull request it was pinned to.
  const resubmitted = await h.manager.resubmit(h.runId, { requestId: "gate-after-block", evidence: [] });
  assert.equal(resubmitted.ok, true, JSON.stringify(resubmitted));
  assert.equal(h.store.latestSubmission(h.runId)?.round, 2);
  await waitFor(() => gateOf()?.prKey === "owner/repo#91", "the next round lost the Inspector gate");
  await h.manager.stop();
});

test("a failure that cannot be recorded is logged, leaves the run parked, and is recorded on the next sweep", async () => {
  const h = await personaFeedbackRun("record-fails", "v-record-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "record-fails", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: probe failed"); };
  const restore = failAppendFor(h, "resumption_failed");
  const failures = () => h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  const first = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  restore();

  // The sweep finished; the write failure has its own line, naming its own cause; the
  // resumption failure itself is still logged with its message.
  assert.ok(first.some((line) => line.includes(`event=resumption_failure_unrecorded run=${h.runId}`)
    && line.includes('message="disk full while writing resumption_failed"')), first.join("\n"));
  assert.ok(first.some((line) => line.includes(`event=resumption_failed run=${h.runId}`)
    && line.includes('message="boom: probe failed"')), first.join("\n"));
  assert.equal(failures().length, 0);
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");

  // Nothing is lost: the next identical failure finds no event and writes it.
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(failures().length, 1);
  assert.equal((failures()[0]!.payload as { error: string }).error, "boom: probe failed");
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a block that cannot be written rolls back whole, is logged, and is tried again on the next failure", async () => {
  const h = await personaFeedbackRun("block-fails", "v-block-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "block-fails", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: probe failed"); };
  const restore = failAppendFor(h, "resumption_blocked");
  const lines = await capturingErrors(async () => {
    for (let tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  restore();

  // The state write and the event share one transaction, so the failed event took the
  // block down with it: no run is left blocked without the entry that explains it.
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "resumption_blocked"), false);
  assert.ok(lines.some((line) => line.includes(`event=resumption_block_failed run=${h.runId}`)
    && line.includes('message="disk full while writing resumption_blocked"')), lines.join("\n"));
  assert.equal(lines.some((line) => line.includes("event=resumption_blocked ")), false);

  // The count stood, so the very next identical failure blocks.
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.equal((run.gateState as { attempts?: number }).attempts, 9);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a run that left waiting_for_session before the block is written is not blocked", async () => {
  const h = await personaFeedbackRun("block-stale", "v-block-stale", "auto");
  const latest = h.store.latestSubmission(h.runId)!;
  const reason = {
    submissionId: latest.id,
    round: latest.round,
    attempts: 8,
    code: "Error",
    error: "boom: the repository could not be read",
  };
  // A newer state lands first - a restart interrupted a capture the operator had started.
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  const moved = h.store.getRun(h.runId)!;

  assert.equal(h.store.blockForResumptionFailure(h.runId, reason, "identical", null), null);
  const after = h.store.getRun(h.runId)!;
  assert.equal(after.status, "blocked");
  assert.equal(after.currentPhase, "capture_interrupted", "the stale block overwrote the newer state");
  assert.deepEqual(after.gateState, moved.gateState);
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "resumption_blocked"), false);

  // A run that no longer exists at all is refused the same way, writing nothing.
  assert.equal(h.store.blockForResumptionFailure("no-such-run", reason, "identical", null), null);
  assert.equal(h.store.listEvents("no-such-run").length, 0);
  await h.manager.stop();
});

test("long failures that differ only past the stored bound are distinct, and do not add up to a block", async () => {
  const h = await personaFeedbackRun("long-distinct", "v-long-distinct", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "long-distinct", h.agentSessionId, h.paneId);
  const prefix = `boom: ${"x".repeat(2_000)}`;
  let tick = 0;
  // Eight failures whose first 2,000 characters agree - twice the stored bound - and whose
  // tails differ. Stored, every one reads identically; they are still eight reasons.
  h.duringProbe.fn = () => { throw new Error(`${prefix} attempt-${tick}`); };
  const failures = () => h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  await capturingErrors(async () => {
    for (tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "distinct failures were counted as one");
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "persona_feedback");
  assert.equal(failures().length, 8, "a distinct reason was deduplicated by its truncated text");
  const stored = failures().map((event) => event.payload as { error: string; fingerprint: string });
  assert.equal(new Set(stored.map((item) => item.error)).size, 1, "the fixture did not collide on stored text");
  assert.equal(new Set(stored.map((item) => item.fingerprint)).size, 8);
  assert.ok(stored.every((item) => item.error.length === 1_000));

  // The same long failure, repeated, is still one reason: eight of them block.
  h.duringProbe.fn = () => { throw new Error(`${prefix} the same tail`); };
  await capturingErrors(async () => {
    for (let again = 0; again < 8; again++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.equal(failures().length, 9);
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.equal((run.gateState as { attempts?: number }).attempts, 8);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

/** Forget the manager's in-memory failure counts, exactly as a daemon restart would. */
function forgetInMemoryStreaks(h: Harness): void {
  (h.manager as unknown as { resumptionFailures: Map<string, unknown> }).resumptionFailures.clear();
}

test("the eighth consecutive identical failure blocks the run even across a daemon restart", async () => {
  const h = await personaFeedbackRun("restart-streak", "v-restart-streak", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "restart-streak", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: the repository could not be read"); };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  const streak = h.store.resumptionFailureStreak(h.runId);
  assert.equal(streak?.count, 7, "the streak was not stored on the run");
  assert.equal(streak?.kind, "resumption_failed");
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");

  // The restart: memory is gone, the run row is not.
  forgetInMemoryStreaks(h);
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked", "a restart reset the count, so eight failures did not block");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.equal((run.gateState as { attempts?: number }).attempts, 8);
  // The block ends the streak in its own transaction.
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a resumption that stops failing clears the stored streak, so a later failure starts over", async () => {
  const h = await personaFeedbackRun("streak-clears", "v-streak-clears", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "streak-clears", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: transient"); };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 5; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 5);
  // A sweep that does not throw (the work has not moved, so the run is withheld and stays
  // parked) ends the streak durably, not just in memory.
  h.duringProbe.fn = null;
  h.head.sha = "head-1";
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  forgetInMemoryStreaks(h);
  h.head.sha = "head-2";
  h.duringProbe.fn = () => { throw new Error("boom: transient"); };
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 1);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("failures that differ only where display folds them, a line break against a space, are distinct", async () => {
  const h = await personaFeedbackRun("newline-distinct", "v-newline-distinct", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "newline-distinct", h.agentSessionId, h.paneId);
  let tick = 0;
  h.duringProbe.fn = () => { throw new Error(tick % 2 === 0 ? "a\nb" : "a b"); };
  await capturingErrors(async () => {
    for (tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "alternating reasons added up to a block");
  const failures = h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  // Every alternation is a change of reason, so each is recorded - and both read alike.
  assert.equal(failures.length, 8);
  assert.deepEqual(new Set(failures.map((event) => (event.payload as { error: string }).error)), new Set(["a b"]));
  assert.equal(new Set(failures.map((event) => (event.payload as { fingerprint: string }).fingerprint)).size, 2);
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 1);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

/** Make `store.setResumptionFailureStreak` throw for the writes `fails` selects, until restored. */
function failStreakWrites(
  h: Harness,
  fails: (streak: { pending: boolean } | null) => boolean,
): () => void {
  const original = h.store.setResumptionFailureStreak.bind(h.store);
  h.store.setResumptionFailureStreak = ((runId, streak) => {
    if (fails(streak)) throw new Error("disk full while writing the streak");
    return original(runId, streak);
  }) as typeof h.store.setResumptionFailureStreak;
  return () => { delete (h.store as { setResumptionFailureStreak?: unknown }).setResumptionFailureStreak; };
}

for (const restart of [false, true]) {
  test(`a success whose streak clear fails cannot count toward a later block${restart ? ", across a restart" : ""}`, async () => {
    const id = restart ? "clear-fails-restart" : "clear-fails";
    const h = await personaFeedbackRun(id, `v-${id}`, "auto");
    h.head.sha = "head-2";
    reportIdle(h, id, h.agentSessionId, h.paneId);
    const fail = () => { throw new Error("boom: the repository could not be read"); };
    h.duringProbe.fn = fail;
    await capturingErrors(async () => {
      for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
    });
    assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 7);

    // A sweep that does NOT throw ends the sequence - and the clear that says so fails.
    h.duringProbe.fn = null;
    h.head.sha = "head-1";
    const restore = failStreakWrites(h, (streak) => streak === null);
    const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
    restore();
    assert.ok(lines.some((line) => line.includes(`event=resumption_streak_clear_failed run=${h.runId}`)), lines.join("\n"));
    // The old count is still on disk, but marked as an attempt with no known outcome.
    assert.deepEqual(
      { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
      { count: 7, pending: true },
    );
    if (restart) forgetInMemoryStreaks(h);

    // The next identical failure is the FIRST of a new sequence, not the eighth of the old.
    h.head.sha = "head-2";
    h.duringProbe.fn = fail;
    await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
    assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "a stale count blocked the run early");
    assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 1);
    // And it takes the full eight of the new sequence to block.
    await capturingErrors(async () => {
      for (let tick = 0; tick < 6; tick++) await h.manager.sweepResumptions(SETTLED());
    });
    assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
    await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
    assert.equal(h.store.getRun(h.runId)?.status, "blocked");
    assert.equal((h.store.getRun(h.runId)!.gateState as { attempts?: number }).attempts, 8);
    h.duringProbe.fn = null;
    await h.manager.stop();
  });
}

test("an attempt whose pending mark cannot be written is skipped, not run unmarked", async () => {
  const h = await personaFeedbackRun("arm-fails", "v-arm-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "arm-fails", h.agentSessionId, h.paneId);
  let probes = 0;
  h.duringProbe.fn = () => {
    probes += 1;
    throw new Error("boom: the repository could not be read");
  };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 3; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.equal(probes, 3);

  const restore = failStreakWrites(h, (streak) => streak?.pending === true);
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  restore();
  assert.equal(probes, 3, "the attempt ran without its pending mark");
  assert.ok(lines.some((line) => line.includes(`event=resumption_attempt_unarmed run=${h.runId}`)), lines.join("\n"));
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 3, pending: false },
  );

  // Writable again: the skipped tick neither counted nor broke the sequence.
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(probes, 4);
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 4);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("an evidence-readiness streak is kept apart from the parked-run count and cleared when readiness stops failing", async () => {
  const h = await personaFeedbackRun("readiness-streak", "v-readiness-streak", "auto");
  const parkedPhase = h.store.getRun(h.runId)!.currentPhase;
  const parkedDetail = h.store.getRun(h.runId)!.gateState;
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  const manager = h.manager as unknown as { resumeEvidenceReadiness: (runId: string, now: number) => Promise<void> };
  let failing = true;
  manager.resumeEvidenceReadiness = async (runId) => {
    if (runId === h.runId && failing) throw new Error("readiness boom");
  };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 9; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  // Stored for the readiness branch, past the parked-run threshold, and never blocked on.
  const streak = h.store.resumptionFailureStreak(h.runId);
  assert.equal(streak?.kind, "evidence_readiness_resumption_failed");
  assert.equal(streak?.count, 9);
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "capture_interrupted");

  // Readiness stops failing: the branch clears its own streak.
  failing = false;
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  delete (h.manager as unknown as { resumeEvidenceReadiness?: unknown }).resumeEvidenceReadiness;

  // A readiness streak never continues the parked-run count: back in waiting_for_session, the
  // first parked failure is attempt 1 even when a readiness streak is standing.
  failing = true;
  (h.manager as unknown as { resumeEvidenceReadiness: (runId: string, now: number) => Promise<void> })
    .resumeEvidenceReadiness = async (runId) => { if (runId === h.runId) throw new Error("readiness boom"); };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  delete (h.manager as unknown as { resumeEvidenceReadiness?: unknown }).resumeEvidenceReadiness;
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 7);
  assert.equal(parkedPhase, "persona_feedback");
  h.store.setRunState(h.runId, "waiting_for_session", "persona_feedback", parkedDetail);
  h.head.sha = "head-2";
  reportIdle(h, "readiness-streak", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: the repository could not be read"); };
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "a readiness count reached the parked-run block");
  const parked = h.store.resumptionFailureStreak(h.runId);
  assert.equal(parked?.kind, "resumption_failed");
  assert.equal(parked?.count, 1);
  // Both counts restart with the branch: the any-reason count is not carried over either.
  assert.equal(parked?.consecutive, 1);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a failure whose message changes on every attempt stays bounded and is blocked after 32 in a row", async () => {
  const h = await personaFeedbackRun("varying-message", "v-varying-message", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "varying-message", h.agentSessionId, h.paneId);
  let tick = 0;
  // The same underlying failure, stamped differently every time: every attempt is a new
  // reason, so the identical rule never fires and, before the cap, each sweep added an entry.
  h.duringProbe.fn = () => { throw new Error(`lock held by pid ${4000 + tick} at t=${tick}`); };
  const failures = () => h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  const lines = await capturingErrors(async () => {
    for (tick = 0; tick < 31; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  // 31 failures, none identical: still parked, the identical count never left 1...
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "fewer than 32 varying failures blocked the run");
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, consecutive: h.store.resumptionFailureStreak(h.runId)?.consecutive },
    { count: 1, consecutive: 31 },
  );
  // ...and the Timeline holds the first eight reasons and the sample at 16, not 31 entries.
  assert.equal(failures().length, 9);
  const mine = lines.filter((line) => line.includes(`event=resumption_failed run=${h.runId}`));
  assert.deepEqual(mine.map((line) => /attempt=(\d+)/.exec(line)?.[1]), ["1", "2", "4", "8", "16"]);

  // The 32nd failure in a row blocks, whatever its message, and says which rule fired.
  const blockLines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "resumption_failed");
  assert.equal((run.gateState as { attempts?: number }).attempts, 32);
  assert.equal((run.gateState as { error?: string }).error, "lock held by pid 4031 at t=31");
  const blocked = h.store.listEvents(h.runId).find((event) => event.kind === "resumption_blocked");
  assert.equal((blocked?.payload as { rule?: string } | undefined)?.rule, "consecutive");
  assert.ok(blockLines.some((line) => line.includes(`event=resumption_blocked run=${h.runId}`)
    && line.endsWith("attempt=32 state=consecutive")), blockLines.join("\n"));
  // Sampled at 32 as well: ten entries for thirty-two failures.
  assert.equal(failures().length, 10);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("31 varying failures and then one success leave the any-reason count at zero", async () => {
  const h = await personaFeedbackRun("varying-resets", "v-varying-resets", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "varying-resets", h.agentSessionId, h.paneId);
  let tick = 0;
  h.duringProbe.fn = () => { throw new Error(`lock held at t=${tick}`); };
  await capturingErrors(async () => {
    for (tick = 0; tick < 31; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  // One attempt that does not throw (the work is unchanged, so it is withheld and parked).
  h.duringProbe.fn = null;
  h.head.sha = "head-1";
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  // The next varying failure is the first of a new run of failures, not the 32nd.
  h.head.sha = "head-2";
  h.duringProbe.fn = () => { throw new Error(`lock held at t=${tick}`); };
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "a success did not reset the any-reason count");
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.consecutive, 1);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a varying evidence-readiness failure never blocks and its Timeline stays bounded", async () => {
  const h = await personaFeedbackRun("varying-readiness", "v-varying-readiness", "auto");
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  let tick = 0;
  (h.manager as unknown as { resumeEvidenceReadiness: (runId: string, now: number) => Promise<void> })
    .resumeEvidenceReadiness = async (runId) => {
      if (runId === h.runId) throw new Error(`reservation ${tick} is locked`);
    };
  await capturingErrors(async () => {
    for (tick = 0; tick < 40; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  delete (h.manager as unknown as { resumeEvidenceReadiness?: unknown }).resumeEvidenceReadiness;
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "capture_interrupted");
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.consecutive, 40);
  // First eight, then 16 and 32: ten entries for forty failures.
  assert.equal(
    h.store.listEvents(h.runId).filter((event) => event.kind === "evidence_readiness_resumption_failed").length,
    10,
  );
  await h.manager.stop();
});

test("a reason that settles after a run of varying failures is recorded as soon as it repeats", async () => {
  const h = await personaFeedbackRun("settles", "v-settles", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "settles", h.agentSessionId, h.paneId);
  let tick = 0;
  h.duringProbe.fn = () => { throw new Error(tick < 10 ? `flap ${tick}` : "boom: settled"); };
  await capturingErrors(async () => {
    for (tick = 0; tick < 12; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  const errors = h.store.listEvents(h.runId)
    .filter((event) => event.kind === "resumption_failed")
    .map((event) => (event.payload as { error: string }).error);
  // Flaps 0-7 freely, flap 8 and 9 skipped (past the cap, not a power of two), then the settled
  // reason skipped on its first sight (11th) and recorded on its second (12th).
  assert.deepEqual(errors, [...Array.from({ length: 8 }, (_, i) => `flap ${i}`), "boom: settled"]);
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("a failure whose new count cannot be stored is logged, keeps counting here, and leaves nothing a restart would continue", async () => {
  const h = await personaFeedbackRun("streak-write-fails", "v-streak-write-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "streak-write-fails", h.agentSessionId, h.paneId);
  let probes = 0;
  h.duringProbe.fn = () => {
    probes += 1;
    throw new Error("boom: the repository could not be read");
  };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 3; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 3, pending: false },
  );

  // Only the write of the NEW count fails: the attempt's pending mark and clears still land.
  const restore = failStreakWrites(h, (streak) => streak !== null && streak.pending === false);
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  restore();
  assert.equal(probes, 4, "the attempt was not made");
  assert.ok(lines.some((line) => line.includes(`event=resumption_streak_unrecorded run=${h.runId}`)
    && line.includes('message="disk full while writing the streak"')), lines.join("\n"));
  // The failure itself is still reported, and the run is still parked.
  assert.ok(lines.some((line) => line.includes(`event=resumption_failed run=${h.runId}`)
    && line.includes('message="boom: the repository could not be read"') && line.endsWith("attempt=4")), lines.join("\n"));
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  // On disk the attempt's mark stands: an outcome a restart cannot know, so it would not
  // continue the count from it.
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 3, pending: true },
  );

  // Writable again: this process counted the unrecorded failure, so the retry is the fifth.
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(probes, 5);
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 5, pending: false },
  );
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  h.duringProbe.fn = null;
  await h.manager.stop();
});

test("readiness reasons that change in pairs cannot grow the Timeline past the repeat window", async () => {
  const h = await personaFeedbackRun("pairwise-readiness", "v-pairwise-readiness", "auto");
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  let tick = 0;
  // Reason A twice, B twice, C twice, ...: every reason repeats exactly once, so each would
  // qualify as "the reason now" the moment it repeats.
  (h.manager as unknown as { resumeEvidenceReadiness: (runId: string, now: number) => Promise<void> })
    .resumeEvidenceReadiness = async (runId) => {
      if (runId === h.runId) throw new Error(`reservation ${Math.floor(tick / 2)} is locked`);
    };
  const events = () => h.store.listEvents(h.runId)
    .filter((event) => event.kind === "evidence_readiness_resumption_failed").length;
  const atFailure = new Map<number, number>();
  await capturingErrors(async () => {
    for (tick = 0; tick < 300; tick++) {
      await h.manager.sweepResumptions(SETTLED());
      atFailure.set(tick + 1, events());
    }
  });
  delete (h.manager as unknown as { resumeEvidenceReadiness?: unknown }).resumeEvidenceReadiness;
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "capture_interrupted", "the readiness branch blocked");
  // Within the window every pair is recorded once: four reasons in the first eight failures,
  // then one per pair (at its repeat) through the 32nd - sixteen in all.
  assert.equal(atFailure.get(32), 16);
  // Past it, only powers of two add an entry: 64, 128 and 256.
  assert.equal(atFailure.get(63), 16);
  assert.equal(atFailure.get(64), 17);
  assert.equal(atFailure.get(300), 19);
  await h.manager.stop();
});

test("a failure from an attempt whose round was superseded mid-attempt is not charged to the new round", async () => {
  const h = await personaFeedbackRun("stale-attempt", "v-stale-attempt", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "stale-attempt", h.agentSessionId, h.paneId);
  const attempted = h.store.latestSubmission(h.runId)!;
  let opened: string | null = null;
  // While the attempt is reading the repository, a resubmission opens the next round; then
  // the attempt's read fails.
  h.duringProbe.fn = () => {
    const created = h.store.createRepairSubmission({
      id: `stale-round-${Date.now()}`,
      runId: h.runId,
      round: attempted.round + 1,
      triggerSource: "manual",
      triggerKey: `stale-attempt-${Date.now()}`,
      context: {},
      evidence: {},
      now: Date.now(),
    });
    opened = created.submission.id;
    throw new Error("boom: the repository could not be read");
  };
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  h.duringProbe.fn = null;
  assert.ok(opened, "the fixture did not open a newer round");
  assert.notEqual(h.store.latestSubmission(h.runId)?.id, attempted.id);
  // Not counted, not recorded: the new round starts with no failures against it.
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "resumption_failed"), false);
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  // Still said, against the round it belonged to.
  assert.equal(lines.some((line) => line.includes("event=resumption_failed ")), false);
  await h.manager.stop();
});

/** Make the evidence-readiness attempt for `h.runId` throw, or stop throwing with `null`. */
function failReadiness(h: Harness & { runId: string }, message: string | null): void {
  const manager = h.manager as unknown as { resumeEvidenceReadiness?: (runId: string, now: number) => Promise<void> };
  if (message === null) {
    delete manager.resumeEvidenceReadiness;
    return;
  }
  manager.resumeEvidenceReadiness = async (runId) => {
    if (runId === h.runId) throw new Error(message);
  };
}

test("a streak cleared outside both tracked states is marked pending first, so a failed clear cannot be continued after a restart", async () => {
  // A readiness streak: the parked-state trigger does not reach it, so the out-of-branch clear
  // is what ends it when the run leaves the readiness states.
  const h = await personaFeedbackRun("offbranch-clear", "v-offbranch-clear", "auto");
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  failReadiness(h, "readiness boom");
  await capturingErrors(async () => {
    for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  failReadiness(h, null);
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 7, pending: false },
  );
  // The run leaves both tracked states, and the clear write fails (the pending mark lands).
  h.store.setRunState(h.runId, "blocked", "session_disappeared", { reason: "session_lost" });
  const restore = failStreakWrites(h, (streak) => streak === null);
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  restore();
  assert.ok(lines.some((line) => line.includes(`event=resumption_streak_clear_failed run=${h.runId}`)), lines.join("\n"));
  assert.deepEqual(
    { count: h.store.resumptionFailureStreak(h.runId)?.count, pending: h.store.resumptionFailureStreak(h.runId)?.pending },
    { count: 7, pending: true },
  );
  // A restart, and the run is back in a readiness state: the next identical failure is the first.
  forgetInMemoryStreaks(h);
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  failReadiness(h, "readiness boom");
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  failReadiness(h, null);
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 1);
  await h.manager.stop();
});

test("when even the out-of-branch pending mark fails, the next sweep re-reads the streak and clears it", async () => {
  const h = await personaFeedbackRun("offbranch-mark-fails", "v-offbranch-mark-fails", "auto");
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted by restart" });
  failReadiness(h, "readiness boom");
  await capturingErrors(async () => {
    for (let tick = 0; tick < 3; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  failReadiness(h, null);
  h.store.setRunState(h.runId, "blocked", "session_disappeared", { reason: "session_lost" });
  const restore = failStreakWrites(h, () => true);
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  restore();
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 3, "the fixture's writes did not fail");
  // Writable again: the forgotten cache sends the next sweep back to the row, which it clears.
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  await h.manager.stop();
});

test("a thrown value that cannot be turned into text is recorded as unknown instead of aborting the sweep", async () => {
  const h = await personaFeedbackRun("untextable-throw", "v-untextable-throw", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "untextable-throw", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw Object.create(null); };
  await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  h.duringProbe.fn = null;
  const failures = h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_failed");
  assert.equal(failures.length, 1);
  const payload = failures[0]!.payload as { code: string; error: string };
  assert.deepEqual([payload.code, payload.error], ["unknown", "unknown"]);
  await h.manager.stop();
});

test("a failed metadata read while recording a failure is logged and does not abort the sweep", async () => {
  const h = await personaFeedbackRun("meta-read-fails", "v-meta-read-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "meta-read-fails", h.agentSessionId, h.paneId);
  const original = h.store.latestSubmissionIdentity.bind(h.store);
  let failReads = false;
  h.store.latestSubmissionIdentity = ((runId: string) => {
    if (failReads && runId === h.runId) throw new Error("database is locked");
    return original(runId);
  }) as typeof h.store.latestSubmissionIdentity;
  // The attempt has already read its submission; reads fail from inside the attempt onward.
  h.duringProbe.fn = () => {
    failReads = true;
    throw new Error("boom: the repository could not be read");
  };
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  failReads = false;
  delete (h.store as { latestSubmissionIdentity?: unknown }).latestSubmissionIdentity;
  h.duringProbe.fn = null;
  assert.ok(lines.some((line) => line.includes(`event=resumption_failure_unattributed run=${h.runId}`)
    && line.includes('message="database is locked"')), lines.join("\n"));
  // The original failure is still said, with its own message.
  assert.ok(lines.some((line) => line.includes(`event=resumption_failed run=${h.runId}`)
    && line.includes('message="boom: the repository could not be read"')), lines.join("\n"));
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session");
  await h.manager.stop();
});

test("a withheld entry that cannot be written does not count as a failed resumption", async () => {
  const h = await personaFeedbackRun("withheld-audit-fails", "v-withheld-audit-fails", "auto");
  // The session is still working (no Stop yet), so every sweep withholds with session_busy.
  const restore = failAppendFor(h, "resumption_withheld");
  const lines = await capturingErrors(async () => {
    for (let tick = 0; tick < 10; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  restore();
  assert.ok(lines.some((line) => line.includes(`event=resumption_withheld_unrecorded run=${h.runId}`)), lines.join("\n"));
  assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "audit failures blocked a busy session's run");
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "resumption_failed"), false);
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  // The session settles with new work: the run resumes as it always would.
  h.head.sha = "head-2";
  reportIdle(h, "withheld-audit-fails", h.agentSessionId, h.paneId);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(h.runId).length, 2, "the run did not resume once the session was idle");
  await h.manager.stop();
});

test("a reattachment that lands during the eighth failing attempt survives the block", async () => {
  const h = await personaFeedbackRun("reattach-race", "v-reattach-race", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "reattach-race", h.agentSessionId, h.paneId);
  let probes = 0;
  h.duringProbe.fn = () => {
    probes += 1;
    // The eighth attempt is in flight when the run is reattached: still waiting_for_session,
    // but in a phase the attempt never saw.
    if (probes === 8) {
      h.store.setRunState(h.runId, "waiting_for_session", "reattached_resubmit_required", {
        priorNoteKey: h.agentSessionId,
        noteKey: `${h.agentSessionId}-new`,
      });
    }
    throw new Error("boom: the repository could not be read");
  };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 8; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  h.duringProbe.fn = null;
  assert.equal(probes, 8);
  const run = h.store.getRun(h.runId)!;
  assert.equal(run.status, "waiting_for_session");
  assert.equal(run.currentPhase, "reattached_resubmit_required", "the block overwrote the reattachment");
  assert.equal(h.store.listEvents(h.runId).some((event) => event.kind === "resumption_blocked"), false);
  await h.manager.stop();
});

test("a publication that fails after the block commits is retried without blocking again", async () => {
  const h = await personaFeedbackRun("publish-fails", "v-publish-fails", "auto");
  h.head.sha = "head-2";
  reportIdle(h, "publish-fails", h.agentSessionId, h.paneId);
  h.duringProbe.fn = () => { throw new Error("boom: the repository could not be read"); };
  await capturingErrors(async () => {
    for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
  });
  h.duringProbe.fn = null;
  const manager = h.manager as unknown as { publishRun: (runId: string) => void };
  const realPublish = manager.publishRun.bind(h.manager);
  const published: string[] = [];
  let failing = true;
  manager.publishRun = (runId: string) => {
    if (failing && runId === h.runId) throw new Error("summary read failed");
    published.push(runId);
    realPublish(runId);
  };
  h.duringProbe.fn = () => { throw new Error("boom: the repository could not be read"); };
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  h.duringProbe.fn = null;
  assert.equal(h.store.getRun(h.runId)?.status, "blocked");
  assert.ok(lines.some((line) => line.includes(`event=resumption_blocked run=${h.runId}`)), "the block was not logged");
  assert.ok(lines.some((line) => line.includes(`event=resumption_publish_failed run=${h.runId}`)
    && line.includes('message="summary read failed"')), lines.join("\n"));
  // The queued publication is now the only reason to revisit this run.
  assert.ok(![...h.store.resumptionCandidatePages()].flatMap(page => page.candidates).some(run => run.id === h.runId));
  const updates: string[] = [];
  const unsubscribe = h.registry.subscribe(event => {
    if (event.type === "workflow_run_upsert" && event.run.id === h.runId) updates.push(event.run.status);
  });
  failing = false;
  try {
    await h.manager.sweepResumptions(SETTLED());
    assert.deepEqual(updates, ["blocked"]);
  } finally {
    unsubscribe();
  }
  assert.ok(published.includes(h.runId), "the failed publication was not retried");
  assert.equal(h.store.listEvents(h.runId).filter((event) => event.kind === "resumption_blocked").length, 1);
  delete (h.manager as unknown as { publishRun?: unknown }).publishRun;
  await h.manager.stop();
});

test("an evidence-preparation failure whose publication throws does not end the sweep", async () => {
  const h = await personaFeedbackRun("prep-publish-fails", "v-prep-publish-fails", "auto");
  const latest = h.store.latestSubmission(h.runId)!;
  // A run the evidence-preparation recovery owns: blocked on a refused capture, with a pending
  // automatic repair.
  h.store.setRunState(h.runId, "blocked", "image_evidence_capture", {
    error: "Evidence image changed after it was staged; register it again",
    preparationRecovery: {
      kind: "capture", submissionId: latest.id, attempts: 0, limit: 3,
      state: "pending", retryAt: null, idleSince: null,
    },
  });
  const manager = h.manager as unknown as {
    resumeEvidencePreparation: (runId: string, now: number) => Promise<void>;
    publishRun: (runId: string) => void;
  };
  const realPublish = manager.publishRun.bind(h.manager);
  const published: string[] = [];
  let failing = true;
  manager.resumeEvidencePreparation = async (runId) => {
    if (runId === h.runId) throw new Error("reservation row is locked");
  };
  manager.publishRun = (runId: string) => {
    if (failing && runId === h.runId) throw new Error("summary read failed");
    published.push(runId);
    realPublish(runId);
  };
  // Resolves rather than rejecting: the throw no longer escapes the loop, so later runs are
  // still visited on this tick.
  const lines = await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
  assert.equal(h.store.getRun(h.runId)?.currentPhase, "capture_error");
  assert.ok(lines.some((line) => line.includes(`event=evidence_preparation_resumption_failed run=${h.runId}`)
    && line.includes('message="reservation row is locked"')), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes(`event=resumption_publish_failed run=${h.runId}`)), lines.join("\n"));
  assert.equal(
    h.store.listEvents(h.runId).filter((event) => event.kind === "evidence_preparation_resumption_failed").length,
    1,
  );
  // The next sweep retries the publication without recording the failure again.
  failing = false;
  await h.manager.sweepResumptions(SETTLED());
  assert.ok(published.includes(h.runId), "the failed publication was not retried");
  assert.equal(
    h.store.listEvents(h.runId).filter((event) => event.kind === "evidence_preparation_resumption_failed").length,
    1,
  );
  delete (h.manager as unknown as { resumeEvidencePreparation?: unknown }).resumeEvidencePreparation;
  delete (h.manager as unknown as { publishRun?: unknown }).publishRun;
  await h.manager.stop();
});

for (const restart of [false, true]) {
  test(`a run that leaves waiting_for_session and returns before the next sweep starts a new count${restart ? ", across a restart" : ""}`, async () => {
    const id = restart ? "leave-return-restart" : "leave-return";
    const h = await personaFeedbackRun(id, `v-${id}`, "auto");
    const parkedDetail = h.store.getRun(h.runId)!.gateState;
    h.head.sha = "head-2";
    reportIdle(h, id, h.agentSessionId, h.paneId);
    h.duringProbe.fn = () => { throw new Error("boom: the repository could not be read"); };
    await capturingErrors(async () => {
      for (let tick = 0; tick < 7; tick++) await h.manager.sweepResumptions(SETTLED());
    });
    assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 7);

    // Every streak write fails from here: no pending mark and no clear can land. The run
    // leaves the parked state and comes back before any sweep sees it gone.
    const restore = failStreakWrites(h, () => true);
    h.store.setRunState(h.runId, "blocked", "session_disappeared", { reason: "session_lost" });
    // The transition itself ended the stored streak, whoever wrote it.
    assert.equal(h.store.resumptionFailureStreak(h.runId), null);
    h.store.setRunState(h.runId, "waiting_for_session", "persona_feedback", parkedDetail);
    restore();
    if (restart) forgetInMemoryStreaks(h);

    // The next identical failure is the first of the new parked state, not the eighth.
    await capturingErrors(() => h.manager.sweepResumptions(SETTLED()));
    assert.equal(h.store.getRun(h.runId)?.status, "waiting_for_session", "the old count blocked the run early");
    assert.equal(h.store.resumptionFailureStreak(h.runId)?.count, 1);
    h.duringProbe.fn = null;
    await h.manager.stop();
  });
}

test("the streak survives writes that keep the run parked, and ends with any write that leaves it", async () => {
  const h = await personaFeedbackRun("trigger-scope", "v-trigger-scope", "auto");
  const run = h.store.getRun(h.runId)!;
  const streak = {
    kind: "resumption_failed" as const,
    submissionId: h.store.latestSubmission(h.runId)!.id,
    fingerprint: "f".repeat(32),
    count: 3,
    consecutive: 3,
    pending: false,
  };
  h.store.setResumptionFailureStreak(h.runId, streak);
  // Still parked: a state write that keeps waiting_for_session leaves the count alone.
  h.store.setRunState(h.runId, "waiting_for_session", run.currentPhase as "persona_feedback", run.gateState);
  assert.deepEqual(h.store.resumptionFailureStreak(h.runId), streak);
  // Leaving the parked state ends it in the same write.
  h.store.setRunState(h.runId, "blocked", "session_disappeared", { reason: "session_lost" });
  assert.equal(h.store.resumptionFailureStreak(h.runId), null);
  // A readiness streak, outside the parked state, is not touched by status changes there.
  h.store.setResumptionFailureStreak(h.runId, { ...streak, kind: "evidence_readiness_resumption_failed" });
  h.store.setRunState(h.runId, "blocked", "capture_interrupted", { error: "interrupted" });
  assert.equal(h.store.resumptionFailureStreak(h.runId)?.kind, "evidence_readiness_resumption_failed");
  await h.manager.stop();
});

for (const scenario of ["reset", "network", "branch transport", "persistent"] as const) test(
  `GitHub quota during stacked capture: ${scenario === "persistent" ? "a known pause costs no attempt, then three refusals block" : scenario + " waits and recovers in the same submission"}`,
  async t => {
  const persist = scenario === "persistent";
  const { resolveStackDiffBase } = await import("../src/server/stacking/diff-base.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const { readFileSync } = await import("node:fs");
  const cwd = realpathSync(tempDir("stack-capture-"));
  // The real branch probe fetches and checks the tip against a local origin.
  const sha = seedGitRepo(cwd, { branch: "parent", config: {
    "remote.origin.url": ".", "remote.origin.uploadpack": "./serve-parent",
  } });
  writeFileSync(join(cwd, "serve-parent"), `#!/bin/sh
if [ ${scenario === "branch transport" ? 1 : 0} = 1 ] && [ ! -f interrupted ]; then
  touch interrupted
  echo 'fatal: Connection reset by peer' >&2
  exit 128
fi
exec git upload-pack "$@"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GH_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previous;
  });
  process.env.MISSION_GH_BIN = join(cwd, "fake-gh");
  writeFileSync(process.env.MISSION_GH_BIN, `#!/bin/sh
echo called >> calls
if [ ${persist ? 1 : 0} = 1 ] || [ "$(wc -l < calls)" -lt ${scenario === "branch transport" ? 1 : 2} ]; then
  if [ ${scenario === "network" ? 1 : 0} = 1 ]; then
    echo 'gh: TLS handshake timeout' >&2
    exit 1
  fi
  printf 'HTTP/2.0 429 Too Many Requests\\nRetry-After: 1\\n\\n'
  echo 'gh: API rate limit already exceeded (HTTP 429)' >&2
  exit 1
fi
echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","headRefOid":"abc","isDraft":false,"headRefName":"parent"}}}}'
`, { mode: 0o755 });
  const sessionId = "stack-quota-" + scenario;
  const workflowVersionId = "v-" + sessionId;
  seedVersion(workflowVersionId, PERSONA_GRAPH, { kind: "none" }, {
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5,
  }, "manual");
  const task = mkTask({ repoRoot: cwd, stackParentTaskId: "parent", stackBaseBranch: "parent",
    stackPrUrl: "https://github.com/acme/repo/pull/77" });
  const h = harness(sessionId, undefined, cwd, undefined, undefined, async () => {
    const base = await resolveStackDiffBase({ taskForSession: () => task, workEpisodeForSession: () => null },
      { id: sessionId, cwd }, cwd);
    assert.equal(base?.branch, "parent");
    assert.equal(base.sha, sha);
  });
  t.after(() => h.manager.stop());
  const binding = h.manager.createBinding({ workflowVersionId, sessionId });
  assert.ok(binding.ok);
  if (persist) {
    const { gitHubQuota } = await import("../src/server/github/quota.ts");
    const rateLimit = { code: 1, stderr: "HTTP 429", stdout: "HTTP/2.0 429 Too Many Requests\nRetry-After: 1\n\n" };
    await gitHubQuota.execute("cost", ["api", "graphql"], process.env, async () => rateLimit, () => assert.fail("unexpected pause"));
  }
  const start = Date.now();
  const result = await h.manager.submit(binding.value.id, { requestId: "first" });
  const run = h.store.latestRunForBinding(binding.value.id)!;
  assert.equal(readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").length, persist ? 3 : 2);
  assert.ok(Date.now() - start >= (scenario === "network" || scenario === "branch transport" ? 5000 : 1000));
  assert.equal(result.ok, !persist, JSON.stringify(result));
  assert.equal(h.store.listEvents(run.id).filter(e => e.kind === "capture_error").length, persist ? 1 : 0);
  if (persist) {
    assert.equal(run.currentPhase, "capture_error");
    const { runRefusedSentence } = await import("../src/web/workflows/run-model.ts");
    assert.match(runRefusedSentence(h.store.runDetail(run.id)!) ?? "", /3 attempts.*rate limit/i);
  } else {
    assert.notEqual(run.status, "blocked");
    assert.equal(h.store.latestSubmission(run.id)?.round, 1);
  }
});
