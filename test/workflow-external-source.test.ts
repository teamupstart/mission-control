import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowBinding, WorkflowCaptureExpectation, WorkflowJson } from "../src/shared/workflow.ts";
import { WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE } from "../src/shared/workflow-lifecycle.ts";
import { WorkflowContextSnapshotSchema } from "../src/shared/protocol.ts";
import type { WorkflowRawCaptureRead } from "../src/server/workflows/context.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: this is the ONLY way work that Mission Control itself selected can enter
// the workflow engine, and it has no route in front of it to reject a bad request.
//
// Three things have to hold or a server-owned handoff is worse than no handoff at all. The
// claim has to be idempotent, because a lost response or a restart must not start a second
// review of the same artifact - that is N more Persona calls and a second binding fighting
// for one conversation. The capture has to be EXACT: the run may only see the commit that
// was selected, with nothing uncommitted beside it, or the review is of work nobody chose.
// And a refusal has to be resumable on the same submission, because the caller's remedy is
// to restore its artifact and ask again, not to start over.

const home = tempDir("mission-workflow-external-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ENSEMBLE_LIVE_REVIEW_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { Registry } = await import("../src/server/registry.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { fallbackWorkflowContext, readWorkflowContextRaw } = await import("../src/server/workflows/context.ts");
const { externalSourceKey } = await import("../src/server/workflows/external-binding.ts");
const { resetSession } = await import("../src/server/reset.ts");

function setLiveReview(enabled: boolean) {
  applyFeatureFlagIntent({ kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled });
}

const EXPECTED_HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const expectation: WorkflowCaptureExpectation = {
  expectedHeadSha: EXPECTED_HEAD,
  requireCleanWorktree: true,
};

function discovered(id: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: id,
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 1,
    tty: `ttys-${id}`,
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession;
}

function seedVersion(id: string, liveTrigger?: "manual" | "foreman_complete"): void {
  const db = openDb();
  const graph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  };
  const defaults = JSON.stringify(liveTrigger
    ? { triggerMode: liveTrigger, deliveryMode: "live", maxRepairRounds: 5 }
    : { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', ?, '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`w-${id}`, `W ${id}`, `w-${id}`, JSON.stringify(graph), defaults, `v-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`v-${id}`, `w-${id}`, JSON.stringify(graph), defaults);
}

/** A capture read whose HEAD and cleanliness the test controls between attempts. */
function capture(state: { headSha: string; dirty: boolean; reads: number }) {
  return async (
    _registry: unknown,
    binding: WorkflowBinding,
  ): Promise<WorkflowRawCaptureRead> => {
    state.reads++;
    const raw = {
      primaryGoal: { rawPrompt: "Review this", refined: null, sourceNoteKey: binding.noteKey },
      humanDecisions: [],
      priorPersonaFeedback: [],
      session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
      evidence: {
        headSha: state.headSha.slice(0, 7),
        headOid: state.headSha,
        diffFingerprint: `diff-${state.headSha}-${state.dirty}`,
        diff: "patch",
        diffTruncated: false,
        workingTreeDirty: state.dirty,
        workingTreeStatus: state.dirty ? [" M file.ts"] : [],
        workingTreeStatusTruncated: false,
        transcript: [],
        transcriptAnchor: 1,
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
        headSha: state.headSha,
        transcriptPath: null,
        transcriptSize: 1,
        repositoryFingerprint: `repo-${state.headSha}-${state.dirty}`,
      },
    };
  };
}

function counts(bindingId: string): { runs: number; submissions: number; claims: number } {
  const db = openDb();
  const runs = db.prepare(
    `SELECT COUNT(*) AS n FROM workflow_runs WHERE binding_id = ?`,
  ).get(bindingId) as { n: number };
  const submissions = db.prepare(
    `SELECT COUNT(*) AS n FROM workflow_submissions
      WHERE run_id IN (SELECT id FROM workflow_runs WHERE binding_id = ?)`,
  ).get(bindingId) as { n: number };
  const claims = db.prepare(
    `SELECT COUNT(*) AS n FROM workflow_binding_claims WHERE binding_id = ?`,
  ).get(bindingId) as { n: number };
  return { runs: runs.n, submissions: submissions.n, claims: claims.n };
}

test("the source key is opaque, derived from bounded parts, and refuses ambiguous ids", () => {
  const source = { kind: "ensemble" as const, sourceId: "ens-1", resultId: "member-2" };
  assert.equal(externalSourceKey(source, "version-3"), "ensemble:ens-1:result:member-2:workflow:version-3");
  assert.equal(externalSourceKey(source, "builtin-workflow:general-review@4"),
    "ensemble:ens-1:result:member-2:workflow:builtin-workflow:general-review@4");
  assert.throws(() => externalSourceKey(source, "builtin-workflow:general:review@4"));
  assert.throws(() => externalSourceKey(source, "builtin-workflow:general-review@04"));
  // Two different references must never spell one key.
  assert.throws(() => externalSourceKey({ ...source, sourceId: "ens:1" }, "version-3"));
  assert.throws(() => externalSourceKey({ ...source, resultId: "member:2" }, "version-3"));
  assert.throws(() => externalSourceKey(source, "version:3"));
  assert.throws(() => externalSourceKey({ ...source, resultId: "" }, "version-3"));
  assert.throws(() => externalSourceKey({ ...source, sourceId: "x".repeat(201) }, "version-3"));
});

test("repeated and concurrent claims resolve to one binding, one run, and one first submission", async () => {
  seedVersion("claim");
  const registry = new Registry();
  registry.applyDiscovery([discovered("claim-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  let compactions = 0;
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => {
      compactions++;
      return fallbackWorkflowContext(raw, "test fallback");
    },
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-claim", resultId: "member-1" };
  const request = {
    source,
    workflowVersionId: "v-claim",
    sessionId: "claim-session",
  };

  // Concurrent callers: the store transaction takes the write lock before its conflict
  // check, so exactly one of these creates the claim and its binding.
  const [first, second] = await Promise.all([
    Promise.resolve(workflows.ensureExternalBinding(request)),
    Promise.resolve(workflows.ensureExternalBinding(request)),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(first.value.binding.id, second.value.binding.id);
  assert.equal([first.value.created, second.value.created].filter(Boolean).length, 1);
  assert.equal(first.value.claim.sourceKey, externalSourceKey(source, "v-claim"));
  assert.equal(first.value.claim.sourceId, "ens-claim");
  const bindingId = first.value.binding.id;

  const submitted = await workflows.submitExternal(bindingId, { source, expectation });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;
  const repeated = await workflows.submitExternal(bindingId, { source, expectation });
  assert.equal(repeated.ok, true);
  if (!repeated.ok) return;
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.value.run.id, submitted.value.run.id);
  assert.equal(repeated.value.submission.id, submitted.value.submission.id);
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });
  assert.equal(compactions, 1);

  // The durable rows say who started this, and the trigger key is the claim's own key.
  const db = openDb();
  const row = db.prepare(
    `SELECT r.trigger_source AS run_source, r.trigger_key AS run_key,
            s.trigger_source AS submission_source, s.trigger_key AS submission_key
       FROM workflow_runs r JOIN workflow_submissions s ON s.run_id = r.id
      WHERE r.binding_id = ?`,
  ).get(bindingId) as Record<string, string>;
  assert.equal(row.run_source, "ensemble");
  assert.equal(row.submission_source, "ensemble");
  assert.equal(row.run_key, first.value.claim.sourceKey);
  assert.equal(row.submission_key, first.value.claim.sourceKey);
  assert.equal(workflows.store.getRun(submitted.value.run.id)?.status, "completed");
  await workflows.stop();
});

for (const [phase, entry] of [
  [WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE, "source"],
  ["persona_feedback", "source"],
  ["persona_feedback", "manual"],
] as const) {
  test(`refreshing an external result in ${phase} via ${entry} reviews its original clean commit`, async () => {
    const fixture = `decision-pin-${phase}-${entry}`;
    seedVersion(fixture);
    const registry = new Registry();
    registry.applyDiscovery([discovered(fixture)]);
    const state = { headSha: OTHER_HEAD, dirty: false, reads: 0 };
    const manager = new WorkflowManager(registry, new PersonaManager(registry).store, {
      readContextRaw: capture(state), boundaryChanged: async () => false,
      compactContext: async raw => fallbackWorkflowContext(raw, null),
    });
    try {
      const source = { kind: "ensemble" as const, sourceId: fixture, resultId: "member-1" };
      const bound = manager.ensureExternalBinding({ source, workflowVersionId: `v-${fixture}`, sessionId: fixture });
      assert.ok(bound.ok);
      const { binding, claim } = bound.value;
      const now = Date.now() - 1;
      const original = await capture({ ...state, headSha: EXPECTED_HEAD })(registry, binding);
      const { run, submission } = manager.store.createInitialSubmission(
        { id: `${fixture}-run`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: source.kind,
          triggerKey: claim.sourceKey, now, externalExpectation: expectation },
        { id: `${fixture}-submission`, triggerSource: source.kind, triggerKey: claim.sourceKey,
          context: original.context as unknown as WorkflowJson, evidence: {}, now },
      );
      manager.store.setSubmissionState(submission.id, "waiting_for_session");
      manager.store.setRunState(run.id, "waiting_for_session", phase, phase === "persona_feedback" ? null
        : { submissionId: submission.id, error: "Decision changed" });
      const recorded = manager.recordOperatorDecision(run.id, {
        requestId: "f2345678-1234-4234-8234-123456789abc", decision: "Keep verification on the original commit.",
      });
      assert.ok(recorded.ok);
      const view = manager.run(run.id);
      assert.equal(view.kind, "found");
      assert.equal(view.detail.summary.recovery?.primary, "resubmit");
      const wrong = entry === "manual"
        ? await manager.resubmit(run.id, { requestId: "refresh-after-feedback" })
        : await manager.submitExternal(binding.id, { source, expectation });
      assert.ok(!wrong.ok);
      assert.equal(wrong.reason, "artifact_mismatch");
      state.headSha = EXPECTED_HEAD;
      const fresh = await manager.submitExternal(binding.id, { source, expectation });
      assert.ok(fresh.ok);
      assert.equal(fresh.value.submission.round, 2);
      assert.equal(fresh.value.run.id, run.id);
      const context = WorkflowContextSnapshotSchema.parse(fresh.value.submission.context);
      assert.equal(context.evidence.headOid, EXPECTED_HEAD);
      assert.deepEqual(context.operatorAnswers, [recorded.value]);
    } finally {
      await manager.stop();
    }
  });
}

test("an Ensemble hand-off puts its binding on the fleet stream", async () => {
  // What is at stake: this is a THIRD door onto arming a session, beside dispatch and the bind
  // dialog, and it was the one that did not publish. The row was `active` and the workflow was
  // runnable, but `registry.workflowBindings` never heard about it - so the winner's card went
  // on offering to attach a workflow it already had, until some unrelated mutation (archive,
  // reattach, orphan, pause) happened to touch that binding and publish it late.
  seedVersion("stream");
  const registry = new Registry();
  registry.applyDiscovery([discovered("stream-session")]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  // A DELTA rather than an empty-then-one, because this file shares one database across its
  // tests and a fresh Registry is seeded from it at construction. Asserting emptiness here
  // would be asserting test order.
  const before = new Set(
    registry.snapshot().workflowBindingSummaries.map((summary) => summary.id),
  );

  const created = workflows.ensureExternalBinding({
    source: { kind: "ensemble" as const, sourceId: "ens-stream", resultId: "member-1" },
    workflowVersionId: "v-stream",
    sessionId: "stream-session",
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const armed = registry.snapshot().workflowBindingSummaries
    .filter((summary) => !before.has(summary.id));
  assert.deepEqual(
    armed.map((summary) => [summary.id, summary.state, summary.sessionId]),
    [[created.value.binding.id, "active", "stream-session"]],
    "the hand-off's binding reaches the browser like every other arm does",
  );
  // Named, not just present: a chip drawn from this has to have something to say.
  assert.equal(armed[0]?.workflowName, "W stream");
  assert.equal(armed[0]?.workflowVersion, 1);
  await workflows.stop();
});

test("archived workflows refuse new external bindings without invalidating existing claims", async () => {
  seedVersion("archived");
  const registry = new Registry();
  registry.applyDiscovery([discovered("archived-session")]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  const source = { kind: "ensemble" as const, sourceId: "ens-archived", resultId: "member-1" };
  const input = {
    source,
    workflowVersionId: "v-archived",
    sessionId: "archived-session",
  };

  const archived = workflows.archive("w-archived", 1);
  assert.equal(archived.ok, true);
  const refused = workflows.ensureExternalBinding(input);
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.reason, "conflict");
  assert.match(refused.message, /archived and must be restored/);
  assert.equal(workflows.store.claimBySourceKey(externalSourceKey(source, "v-archived")), null);

  const restored = workflows.unarchive("w-archived", 2);
  assert.equal(restored.ok, true);
  const created = workflows.ensureExternalBinding(input);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  workflows.archiveBinding(created.value.binding.id);
  const rearchived = workflows.archive("w-archived", 3);
  assert.equal(rearchived.ok, true);

  const repeated = workflows.ensureExternalBinding(input);
  assert.equal(repeated.ok, true);
  if (!repeated.ok) return;
  assert.equal(repeated.value.binding.id, created.value.binding.id);
  assert.equal(repeated.value.created, false);
  assert.equal(repeated.value.binding.state, "archived");
  await workflows.stop();
});

test("an active binding on that conversation is a typed conflict, never an adoption", async () => {
  seedVersion("conflict");
  const registry = new Registry();
  registry.applyDiscovery([discovered("conflict-session")]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  const manual = workflows.createBinding({
    workflowVersionId: "v-conflict",
    sessionId: "conflict-session",
  });
  assert.equal(manual.ok, true);
  if (!manual.ok) return;
  const claimed = workflows.ensureExternalBinding({
    source: { kind: "ensemble", sourceId: "ens-conflict", resultId: "member-1" },
    workflowVersionId: "v-conflict",
    sessionId: "conflict-session",
  });
  assert.equal(claimed.ok, false);
  if (claimed.ok) return;
  assert.equal(claimed.reason, "conflict");
  assert.equal((claimed.current as WorkflowBinding | null)?.id, manual.value.id);
  // The operator's binding is untouched and nothing was recorded against it.
  assert.equal(workflows.store.getBinding(manual.value.id)?.state, "active");
  assert.equal(workflows.store.claimForBinding(manual.value.id), null);
  await workflows.stop();
});

test("an injected eligibility guard refuses the claim before any durable write", async () => {
  seedVersion("eligible");
  const registry = new Registry();
  registry.applyDiscovery([discovered("eligible-session")]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store, {
    externalBindingEligibility: ({ sessionId }) =>
      sessionId === "eligible-session" ? "This member is still implementing its candidate" : null,
  });
  const refused = workflows.ensureExternalBinding({
    source: { kind: "ensemble", sourceId: "ens-eligible", resultId: "member-1" },
    workflowVersionId: "v-eligible",
    sessionId: "eligible-session",
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.reason, "ineligible_session");
  assert.match(refused.message, /still implementing/);
  const db = openDb();
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM workflow_binding_claims WHERE source_id = 'ens-eligible'`)
      .get() as { n: number }).n,
    0,
  );
  await workflows.stop();
});

test("Preview Manual rejects wrong HEAD and dirty work, then accepts the original request after clean restoration", async () => {
  seedVersion("exact");
  const registry = new Registry();
  registry.applyDiscovery([discovered("exact-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD.slice(0, -1) + "b", dirty: false, reads: 0 };
  let compactions = 0;
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => {
      compactions++;
      return fallbackWorkflowContext(raw, "test fallback");
    },
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-exact", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-exact",
    sessionId: "exact-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const bindingId = bound.value.binding.id;

  // An abbreviated or upper-case commit id could never equal what capture reads, so it is
  // refused at the boundary rather than blocking forever with a message blaming the session.
  const malformed = await workflows.submitExternal(bindingId, {
    source,
    expectation: { expectedHeadSha: EXPECTED_HEAD.slice(0, 12), requireCleanWorktree: true },
  });
  assert.equal(malformed.ok, false);
  if (malformed.ok) return;
  assert.match(malformed.message, /complete lowercase commit id/);
  assert.deepEqual(counts(bindingId), { runs: 0, submissions: 0, claims: 1 });

  assert.equal(bound.value.binding.deliveryMode, "preview");
  assert.equal(bound.value.binding.triggerMode, "manual");
  const request = { source, expectation };
  const wrongHead = await workflows.submitExternal(bindingId, request);
  assert.equal(wrongHead.ok, false);
  if (wrongHead.ok) return;
  assert.equal(wrongHead.reason, "artifact_mismatch");
  const blockedRun = workflows.store.listRuns().find((run) => run.bindingId === bindingId)!;
  assert.equal(blockedRun.status, "blocked");
  assert.equal(blockedRun.currentPhase, "external_artifact_mismatch");
  // Nothing was spent and nothing was written: no provider call, and the round still holds
  // its placeholder fingerprint rather than evidence from the wrong commit.
  assert.equal(compactions, 0);
  const firstSubmission = workflows.store.latestSubmission(blockedRun.id)!;
  assert.equal(firstSubmission.status, "failed");
  assert.match(firstSubmission.evidenceFingerprint, /^capturing:/);

  // The right commit with uncommitted work beside it is still not the selected artifact.
  state.headSha = EXPECTED_HEAD;
  state.dirty = true;
  const replay = await workflows.submitExternal(bindingId, { ...request, retryFailedCapture: false });
  assert.ok(!replay.ok && replay.reason === "artifact_mismatch");
  assert.equal(state.reads, 1, "replaying a mismatch must not recapture the checkout");
  const dirty = await workflows.submitExternal(bindingId, request);
  assert.equal(state.reads, 2);
  assert.equal(dirty.ok, false);
  if (dirty.ok) return;
  assert.equal(dirty.reason, "artifact_mismatch");
  assert.equal(compactions, 0);
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });

  // Restored exactly: the SAME submission resumes rather than a second family starting.
  state.dirty = false;
  const restored = await workflows.submitExternal(bindingId, request);
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.equal(state.reads, 3);
  assert.equal(restored.value.run.id, blockedRun.id);
  assert.equal(restored.value.submission.id, firstSubmission.id);
  assert.equal(restored.value.submission.round, 1);
  assert.equal(compactions, 1);
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });
  assert.equal(workflows.store.getRun(blockedRun.id)?.status, "completed");
  await workflows.stop();
});

test("a restart between every durable step resumes the same run rather than starting another", async () => {
  seedVersion("restart");
  const registry = new Registry();
  registry.applyDiscovery([discovered("restart-session")]);
  const personas = new PersonaManager(registry);
  const source = { kind: "ensemble" as const, sourceId: "ens-restart", resultId: "member-1" };
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const options = {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw: Parameters<typeof fallbackWorkflowContext>[0]) =>
      fallbackWorkflowContext(raw, "test fallback"),
  };

  // Restart 1: the claim and binding are durable, nothing else is.
  const beforeRun = new WorkflowManager(registry, personas.store, options);
  const bound = beforeRun.ensureExternalBinding({
    source,
    workflowVersionId: "v-restart",
    sessionId: "restart-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const bindingId = bound.value.binding.id;
  await beforeRun.stop();

  // Restart 2: a fresh daemon re-derives the same key and adopts the same binding.
  const afterRestart = new WorkflowManager(registry, personas.store, options);
  const rebound = afterRestart.ensureExternalBinding({
    source,
    workflowVersionId: "v-restart",
    sessionId: "restart-session",
  });
  assert.equal(rebound.ok, true);
  if (!rebound.ok) return;
  assert.equal(rebound.value.binding.id, bindingId);
  assert.equal(rebound.value.created, false);

  // Restart 3: the run and its first submission exist but capture never finished. Engine
  // recovery blocks the interrupted round; the retry resumes that exact submission.
  const created = afterRestart.store.createInitialSubmission(
    {
      id: "restart-run",
      binding: rebound.value.binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "ensemble",
      triggerKey: rebound.value.claim.sourceKey,
      now: 5,
      // The pin commits with the run, so a mid-capture crash always leaves one behind.
      externalExpectation: expectation,
    },
    {
      id: "restart-submission",
      triggerSource: "ensemble",
      triggerKey: rebound.value.claim.sourceKey,
      context: {},
      evidence: {},
      now: 5,
    },
  );
  assert.equal(created.run.status, "capturing");
  const afterCapture = new WorkflowManager(registry, personas.store, options);
  afterCapture.start();
  assert.equal(afterCapture.store.getRun("restart-run")?.currentPhase, "capture_interrupted");
  const resumed = await afterCapture.submitExternal(bindingId, { source, expectation });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.value.run.id, "restart-run");
  assert.equal(resumed.value.submission.id, "restart-submission");
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });

  // Restart 4: after activation the answer is idempotent, not a fresh round.
  const afterActivation = new WorkflowManager(registry, personas.store, options);
  const again = await afterActivation.submitExternal(bindingId, { source, expectation });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.idempotent, true);
  assert.equal(again.value.submission.id, "restart-submission");
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });
  await afterCapture.stop();
  await afterActivation.stop();
});

test("the external result keeps its commit pin and an expired reservation refuses evidence before staging", async () => {
  seedVersion("pin");
  const registry = new Registry();
  registry.applyDiscovery([discovered("pin-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: OTHER_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-pin", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-pin",
    sessionId: "pin-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const bindingId = bound.value.binding.id;

  // Blocked on the wrong commit, which is where a caller is most tempted to "fix" it by
  // naming whatever the session now holds.
  const blocked = await workflows.submitExternal(bindingId, { source, expectation });
  assert.equal(blocked.ok, false);

  state.headSha = OTHER_HEAD;
  const swapped = await workflows.submitExternal(bindingId, {
    source,
    expectation: { expectedHeadSha: OTHER_HEAD, requireCleanWorktree: true },
  });
  assert.equal(swapped.ok, false);
  if (swapped.ok) return;
  assert.equal(swapped.reason, "conflict");
  assert.match(swapped.message, /already pinned a different commit/);
  // The run stayed blocked on its original artifact rather than reviewing the new one.
  const run = workflows.store.listRuns().find((candidate) => candidate.bindingId === bindingId)!;
  assert.equal(run.status, "blocked");
  assert.equal(workflows.store.externalExpectationFor(run.id)?.expectedHeadSha, EXPECTED_HEAD);
  assert.deepEqual(counts(bindingId), { runs: 1, submissions: 1, claims: 1 });

  // And after the run completes on its real artifact, a swapped retry is still refused
  // rather than answered as idempotent success for a commit this run never saw.
  state.headSha = EXPECTED_HEAD;
  const restored = await workflows.submitExternal(bindingId, { source, expectation });
  assert.equal(restored.ok, true);
  assert.equal(workflows.store.getRun(run.id)?.status, "completed");
  const afterCompletion = await workflows.submitExternal(bindingId, {
    source,
    expectation: { expectedHeadSha: OTHER_HEAD, requireCleanWorktree: true },
  });
  assert.equal(afterCompletion.ok, false);
  const completedAt = workflows.store.getRun(run.id)!.completedAt!;
  const sweep = () => workflows.store.runRetention({
    mode: "age-only", completedRunsBefore: completedAt, rawEvidenceBefore: 0, maxCompletedRuns: 1000, now: Date.now(),
  });
  const db = openDb();
  db.exec(`CREATE TEMP TRIGGER fail_history_expiry BEFORE DELETE ON workflow_runs
    BEGIN SELECT RAISE(ABORT, 'fixture: deletion interrupted'); END`);
  try {
    assert.ok(sweep().failedRunCount > 0);
    assert.equal(workflows.store.expiredSubmissionReceipt(bound.value.claim.sourceKey), undefined);
    const stillRetained = await workflows.submitExternal(bindingId, { source, expectation });
    assert.ok(stillRetained.ok && stillRetained.idempotent);
  } finally { db.exec("DROP TRIGGER fail_history_expiry"); }
  const swept = sweep();
  assert.ok(swept.deletedRunIds.includes(run.id));
  const triggerKey = bound.value.claim.sourceKey;
  const reservation = workflows.store.reserveInitialSubmission(
    { id: "replayed-run", binding: bound.value.binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: source.kind, triggerKey, now: completedAt, externalExpectation: expectation },
    { id: "replayed-submission", triggerSource: source.kind, triggerKey, context: {}, evidence: {}, now: completedAt },
    () => assert.fail("An expired request must be refused before staging evidence"),
  );
  assert.deepEqual(reservation, { expired: true, expectedHeadSha: EXPECTED_HEAD });
  assert.deepEqual(counts(bindingId), { runs: 0, submissions: 0, claims: 1 });
  const expired = await workflows.submitExternal(bindingId, { source, expectation });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.match(expired.message, /expired/);
  const swappedAfterExpiry = await workflows.submitExternal(bindingId, {
    source, expectation: { expectedHeadSha: OTHER_HEAD, requireCleanWorktree: true },
  });
  assert.equal(swappedAfterExpiry.ok, false);
  if (!swappedAfterExpiry.ok) assert.match(swappedAfterExpiry.message, /already pinned a different commit/);
  assert.deepEqual(counts(bindingId), { runs: 0, submissions: 0, claims: 1 });
  assert.equal(workflows.store.expiredSubmissionReceipt(bound.value.claim.sourceKey)?.expectedHeadSha, EXPECTED_HEAD);
  workflows.store.resetForNoteKey(bound.value.binding.noteKey);
  assert.equal(workflows.store.expiredSubmissionReceipt(bound.value.claim.sourceKey), undefined);
  await workflows.stop();
});

test("the pinned artifact commits with the run, and an unpinned external run is refused", async () => {
  seedVersion("atomic");
  const registry = new Registry();
  registry.applyDiscovery([discovered("atomic-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-atomic", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-atomic",
    sessionId: "atomic-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;

  // The pin rides with the run and its submission in ONE transaction, so there is no instant
  // at which an external run exists holding no expected commit.
  const created = workflows.store.createInitialSubmission(
    {
      id: "atomic-run",
      binding: bound.value.binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "ensemble",
      triggerKey: bound.value.claim.sourceKey,
      now: 5,
      externalExpectation: expectation,
    },
    {
      id: "atomic-submission",
      triggerSource: "ensemble",
      triggerKey: bound.value.claim.sourceKey,
      context: {},
      evidence: {},
      now: 5,
    },
  );
  assert.equal(created.idempotent, false);
  assert.equal(
    workflows.store.externalExpectationFor("atomic-run")?.expectedHeadSha,
    EXPECTED_HEAD,
  );
  // The pin is durable the moment the run is readable at all - not one write later.
  const pinIndex = workflows.store.listEvents("atomic-run")
    .findIndex((event) => event.kind === "external_expectation_pinned");
  assert.notEqual(pinIndex, -1);

  await workflows.stop();
});

test("an external submission with no pinned artifact is refused, not given a new one", async () => {
  // The backstop for a state the transaction above can no longer produce. It is asserted
  // because the alternative on being wrong is the artifact swap this whole boundary exists to
  // prevent: with nothing pinned, a retry naming any commit would simply be believed.
  seedVersion("stranded");
  const registry = new Registry();
  registry.applyDiscovery([discovered("stranded-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-stranded", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-stranded",
    sessionId: "stranded-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;

  // Exactly what a crash between the old two writes left behind: the run and submission the
  // idempotency key resolves to, with no pin.
  workflows.store.createInitialSubmission(
    {
      id: "stranded-run",
      binding: bound.value.binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "ensemble",
      triggerKey: bound.value.claim.sourceKey,
      now: 6,
    },
    {
      id: "stranded-submission",
      triggerSource: "ensemble",
      triggerKey: bound.value.claim.sourceKey,
      context: {},
      evidence: {},
      now: 6,
    },
  );
  assert.equal(workflows.store.externalExpectationFor("stranded-run"), null);

  const retried = await workflows.submitExternal(bound.value.binding.id, {
    source,
    expectation: { expectedHeadSha: OTHER_HEAD, requireCleanWorktree: true },
  });
  assert.equal(retried.ok, false);
  if (retried.ok) return;
  assert.equal(retried.reason, "conflict");
  assert.match(retried.message, /no pinned artifact/);
  // It refused instead of capturing: no evidence was read for the commit it was handed.
  assert.equal(state.reads, 0);
  assert.equal(workflows.store.getSubmission("stranded-submission")?.status, "capturing");
  await workflows.stop();
});

test("the manual re-capture paths refuse a run whose evidence is an external artifact", async () => {
  seedVersion("manual-bypass");
  const registry = new Registry();
  registry.applyDiscovery([discovered("bypass-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: OTHER_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-bypass", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-manual-bypass",
    sessionId: "bypass-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const blocked = await workflows.submitExternal(bound.value.binding.id, { source, expectation });
  assert.equal(blocked.ok, false);
  const run = workflows.store.listRuns().find((c) => c.bindingId === bound.value.binding.id)!;
  assert.equal(run.currentPhase, "external_artifact_mismatch");

  // `/api/workflow-runs/:id/resubmit` reaches this method, and it captures the session's
  // CURRENT state with no expectation. On this run that would be one click around exact-clean
  // capture, reviewing a working tree the external caller never selected.
  state.headSha = "c".repeat(40);
  state.dirty = true;
  const resubmitted = await workflows.resubmit(run.id, { requestId: "bypass", resubmitUnchanged: false });
  assert.equal(resubmitted.ok, false);
  if (resubmitted.ok) return;
  assert.equal(resubmitted.reason, "unsupported_mode");
  assert.match(resubmitted.message, /one exact external result/);
  assert.deepEqual(counts(bound.value.binding.id), { runs: 1, submissions: 1, claims: 1 });
  assert.equal(workflows.store.getRun(run.id)?.currentPhase, "external_artifact_mismatch");
  await workflows.stop();
});

test("Preview Manual holds stale background replay but a direct retry captures the clean pin on the same submission", async t => {
  seedVersion("preview-stale");
  const registry = new Registry();
  const sessionId = "preview-stale-winner";
  registry.applyDiscovery([discovered(sessionId)]);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  let changing = true;
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => {
      if (!changing) return false;
      state.headSha = OTHER_HEAD;
      state.dirty = true;
      return "repository evidence fingerprint";
    },
    compactContext: async raw => fallbackWorkflowContext(raw, null),
  });
  t.after(() => workflows.stop());
  const source = { kind: "ensemble" as const, sourceId: "ens-preview-stale", resultId: "winner" };
  const bound = workflows.ensureExternalBinding({ source, workflowVersionId: "v-preview-stale", sessionId });
  assert.ok(bound.ok);
  const { id } = bound.value.binding;
  const request = { source, expectation };
  const stale = await workflows.submitExternal(id, request);
  assert.ok(!stale.ok && stale.reason === "stale_capture");
  const run = workflows.store.activeRunForBinding(id)!;
  assert.equal(run.currentPhase, "stale_capture");
  const reserved = workflows.store.latestSubmission(run.id)!;
  const reads = state.reads;

  changing = false;
  state.headSha = EXPECTED_HEAD;
  state.dirty = false;
  const replay = await workflows.submitExternal(id, { ...request, retryFailedCapture: false });
  assert.ok(!replay.ok && replay.reason === "stale_capture");
  assert.equal(state.reads, reads);
  const accepted = await workflows.submitExternal(id, request);
  assert.ok(accepted.ok);
  assert.ok(state.reads > reads);
  assert.equal(accepted.value.run.id, run.id);
  assert.equal(accepted.value.submission.id, reserved.id);
  const { evidence } = WorkflowContextSnapshotSchema.parse(accepted.value.submission.context);
  assert.equal(evidence.headOid, EXPECTED_HEAD);
  assert.equal(evidence.workingTreeDirty, false);
  assert.deepEqual(counts(id), { claims: 1, runs: 1, submissions: 1 });
});

test("a stale external reservation rejects automatic replay and rechecks Live trust on each explicit retry", async () => {
  seedVersion("stale", "manual");
  const registry = new Registry();
  const sessionId = "stale-winner";
  registry.applyDiscovery([discovered(sessionId)]);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  let changing = true;
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store, {
    readContextRaw: capture(state), boundaryChanged: async () => changing ? "repository evidence fingerprint" : false,
    compactContext: async raw => fallbackWorkflowContext(raw, null),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-stale", resultId: "winner" };
  try {
    setLiveReview(true);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    const bound = workflows.ensureExternalBinding({ source, workflowVersionId: "v-stale", sessionId });
    assert.ok(bound.ok);
    const { id } = bound.value.binding;
    const submit = () => workflows.submitExternal(id, { source, expectation });
    const retry = () => workflows.submitExternal(id, { source, expectation, retryFailedCapture: true });
    const stale = await submit();
    assert.ok(!stale.ok && stale.reason === "stale_capture");
    const run = workflows.store.activeRunForBinding(id)!;
    const reserved = workflows.store.latestSubmission(run.id)!;
    const reads = state.reads;
    setWorkflowPolicy({ repoAllowlist: [] });
    const denied = await retry();
    assert.ok(!denied.ok && denied.reason === "unsupported_mode");
    assert.equal(state.reads, reads);
    setWorkflowPolicy({ repoAllowlist: ["/repo"] });
    const again = await retry();
    assert.ok(!again.ok && again.reason === "stale_capture");
    assert.ok(state.reads > reads);
    const retriedReads = state.reads;
    changing = false;
    const replay = await submit();
    assert.ok(!replay.ok && replay.reason === "stale_capture");
    assert.equal(replay.message, again.message);
    assert.equal(state.reads, retriedReads, "an earlier explicit retry cannot authorize a later replay");
    const accepted = await retry();
    assert.ok(accepted.ok);
    assert.equal(accepted.value.run.id, run.id);
    assert.equal(accepted.value.submission.id, reserved.id);
    assert.deepEqual(counts(id), { claims: 1, runs: 1, submissions: 1 });
  } finally {
    setLiveReview(false);
    await workflows.stop();
  }
});

test("Live handoff with a Manual trigger starts round one with Foreman disabled and stays accepted after retention", async () => {
  seedVersion("live-manual", "manual");
  const registry = new Registry();
  const sessionId = "manual-winner";
  registry.applyDiscovery([discovered(sessionId)]);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store, {
    readContextRaw: capture(state), boundaryChanged: async () => false,
    compactContext: async raw => fallbackWorkflowContext(raw, null),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-manual", resultId: "winner" };
  const foremanEnabled = getForemanConfig().enabled;
  try {
    setLiveReview(true);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    setForemanConfig({ enabled: false });
    assert.equal(getForemanConfig().enabled, false);
    const bound = workflows.ensureExternalBinding({ source, workflowVersionId: "v-live-manual", sessionId });
    assert.ok(bound.ok);
    const { binding } = bound.value;
    assert.equal(binding.deliveryMode, "live");
    assert.equal(binding.triggerMode, "manual");
    const started = await workflows.submitExternal(binding.id, { source, expectation });
    assert.ok(started.ok);
    assert.equal(started.value.run.bindingId, binding.id);
    assert.equal(started.value.submission.triggerSource, "ensemble");
    assert.equal(started.value.submission.round, 1);
    assert.equal(WorkflowContextSnapshotSchema.parse(started.value.submission.context).evidence.headOid, EXPECTED_HEAD);
    assert.deepEqual(counts(binding.id), { claims: 1, runs: 1, submissions: 1 });
    const { sourceKey } = bound.value.claim;
    const { run, submission } = started.value;
    const expired = workflows.store.runRetention({
      mode: "age-only", completedRunsBefore: Date.now(), rawEvidenceBefore: 0, maxCompletedRuns: 1000, now: Date.now(),
    });
    assert.ok(expired.deletedRunIds.includes(run.id));
    assert.deepEqual(counts(binding.id), { claims: 1, runs: 0, submissions: 0 });
    assert.deepEqual(workflows.acceptedExternalReceipt(binding.id, sourceKey, EXPECTED_HEAD), {
      runId: run.id, submissionId: submission.id,
    });
    assert.equal(workflows.acceptedExternalReceipt(binding.id, sourceKey, OTHER_HEAD), null);
    assert.equal(workflows.skipExternalHandoff(binding.id, sourceKey).ok, false);
    const manual = await workflows.submit(binding.id, { requestId: "manual-after-retention" });
    assert.ok(manual.ok, JSON.stringify(manual));
    assert.notEqual(manual.value.run.id, run.id);
    assert.equal(manual.value.submission.triggerSource, "manual");
  } finally {
    setForemanConfig({ enabled: foremanEnabled });
    setLiveReview(false);
    await workflows.stop();
  }
});

for (const change of ["exits", "changes conversation"] as const) {
  test(`Live capture refuses a claimed winner that ${change} before submission`, async () => {
    const sessionId = change === "exits" ? "exited-winner" : "reused-winner";
    seedVersion(sessionId, "foreman_complete");
    const registry = new Registry();
    const conversation = `original-${sessionId}`;
    registry.applyDiscovery([{ ...discovered(sessionId), agentSessionId: conversation }]);
    const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
    const workflows = new WorkflowManager(registry, new PersonaManager(registry).store, {
      readContextRaw: capture(state), boundaryChanged: async () => false,
      compactContext: async raw => fallbackWorkflowContext(raw, null),
    });
    const source = { kind: "ensemble" as const, sourceId: sessionId, resultId: "winner" };
    const foremanEnabled = getForemanConfig().enabled;
    try {
      setLiveReview(true);
      setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
      setForemanConfig({ enabled: true });
      const bound = workflows.ensureExternalBinding({ source, workflowVersionId: `v-${sessionId}`, sessionId });
      assert.ok(bound.ok);
      const { binding } = bound.value;
      assert.equal(binding.noteKey, conversation);
      const submit = () => workflows.submitExternal(binding.id, { source, expectation });
      const winner = registry.getSession(sessionId)!;
      if (change === "exits") winner.state = "exited";
      else winner.agentSessionId = "different-conversation";

      const refused = await submit();
      assert.ok(!refused.ok);
      assert.equal(refused.reason, "session_unavailable");
      assert.match(refused.message, /reconnect the winning session.*retry/i);
      assert.equal(state.reads, 0);
      assert.deepEqual(counts(binding.id), { claims: 1, runs: 0, submissions: 0 });

      winner.agentSessionId = conversation;
      winner.state = "idle";
      assert.deepEqual(await submit(), refused, "reconnecting alone must not authorize capture");
      assert.equal(state.reads, 0);
      assert.deepEqual(counts(binding.id), { claims: 1, runs: 0, submissions: 0 });
      const retry = await workflows.submitExternal(binding.id, { source, expectation, retryFailedCapture: true });
      assert.ok(retry.ok);
      assert.equal(retry.value.run.bindingId, binding.id);
      assert.equal(workflows.store.externalClaimRefusal(binding.id), null);
      assert.deepEqual(counts(binding.id), { claims: 1, runs: 1, submissions: 1 });
    } finally {
      setForemanConfig({ enabled: foremanEnabled });
      setLiveReview(false);
      await workflows.stop();
    }
  });
}

test("Live compaction rechecks the grant after the scheduler wait before sending any evidence", async t => {
  const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
  const providers = Object.values(LLM_RUNNERS).map(runner => t.mock.method(runner, "run", async () => ""));
  const id = "queued-compaction";
  seedVersion(id, "manual");
  const registry = new Registry();
  registry.applyDiscovery([discovered(id)]);
  const manager = new WorkflowManager(registry, new PersonaManager(registry).store, {
    readContextRaw: capture({ headSha: EXPECTED_HEAD, dirty: false, reads: 0 }), boundaryChanged: async () => false,
    reviewScheduler: async (start, priority) => {
      if (priority === "capture") setWorkflowPolicy({ repoAllowlist: [] });
      return start();
    },
  });
  try {
    setLiveReview(true);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    const source = { kind: "ensemble" as const, sourceId: id, resultId: "winner" };
    const bound = manager.ensureExternalBinding({ source, workflowVersionId: "v-" + id, sessionId: id });
    assert.ok(bound.ok);
    const { binding } = bound.value;
    const denied = await manager.submitExternal(binding.id, { source, expectation });
    assert.ok(!denied.ok && denied.reason === "unsupported_mode", JSON.stringify(denied));
    assert.match(denied.message, /Settings → Trust/);
    assert.equal(manager.store.activeRunForBinding(binding.id)?.currentPhase, "capture_error");
    for (const provider of providers) assert.equal(provider.mock.callCount(), 0);
  } finally {
    setLiveReview(false);
    await manager.stop();
  }
});

test("a manual evidence preflight child cannot move the first Live review off the clean winner", async () => {
  const id = "live-preflight";
  seedVersion(id, "manual");
  const registry = new Registry();
  registry.applyDiscovery([discovered(id)]);
  const store = new PersonaManager(registry).store;
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const manager = new WorkflowManager(registry, store, {
    readContextRaw: capture(state), boundaryChanged: async () => false,
    compactContext: async raw => fallbackWorkflowContext(raw, null),
  });
  try {
    setLiveReview(true);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    const source = { kind: "ensemble" as const, sourceId: id, resultId: "winner" };
    const bound = manager.ensureExternalBinding({ source, workflowVersionId: "v-" + id, sessionId: id });
    assert.ok(bound.ok);
    const { binding, claim } = bound.value;
    const { context } = await capture(state)(registry, binding);
    const now = Date.now();
    const { run, submission } = store.createInitialSubmission(
      { id: id + "-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: source.kind,
        triggerKey: claim.sourceKey, now, externalExpectation: expectation },
      { id: id + "-parent", triggerSource: source.kind, triggerKey: claim.sourceKey,
        context: context as unknown as WorkflowJson, evidence: {}, now },
    );
    store.setSubmissionState(submission.id, "waiting_for_evidence_readiness");
    store.setRunState(run.id, "waiting_for_evidence_readiness", "evidence_readiness", { submissionId: submission.id, gapCodes: ["missing_coverage"] });
    store.stageWorkflowEvidence(binding.noteKey, [{
      id: id + "-proof", clientItemId: "check", sourceKind: "command", evidenceKind: "text",
      sourceRoot: "/repo", sourceLocator: "check", inlineContent: "pass", commandExitCode: 0,
      displayName: "check.txt", caption: "Check", repositoryScope: "all", mimeType: "text/plain",
      bytes: 4, sha256: createHash("sha256").update("pass").digest("hex"),
    }]);
    state.headSha = OTHER_HEAD;
    const child = await manager.retryEvidenceReadiness(run.id, submission.id, "new-proof");
    assert.ok(!child.ok && child.reason === "artifact_mismatch", JSON.stringify(child));
    assert.equal(store.getRun(run.id)?.currentPhase, "external_artifact_mismatch");
    const latest = store.latestSubmission(run.id)!;
    assert.equal(latest.round, 1);
    assert.equal(latest.refinementReason, "evidence_preflight");
    assert.equal(latest.status, "failed");
  } finally {
    setLiveReview(false);
    await manager.stop();
  }
});

test("Live handoff rechecks trust on claim and restarted capture, then replays one clean receipt", async () => {
  const { resolveEnsembleWorkflowVersion } = await import("../src/server/ensembles/finalize-deps.ts");
  const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
  seedVersion("live", "foreman_complete");
  const registry = new Registry();
  registry.applyDiscovery([discovered("live-session")]);
  const store = new PersonaManager(registry).store;
  const state = { headSha: EXPECTED_HEAD, dirty: true, reads: 0 };
  let revokeDuringCapture = false;
  const manager = () => new WorkflowManager(registry, store, {
    readContextRaw: capture(state), boundaryChanged: async () => false,
    compactContext: async raw => {
      if (revokeDuringCapture) setWorkflowPolicy({ repoAllowlist: [] });
      return fallbackWorkflowContext(raw, null);
    },
  });
  let workflows = manager();
  const source = { kind: "ensemble" as const, sourceId: "ens-live", resultId: "member-1" };
  const request = { source, workflowVersionId: "v-live", sessionId: "live-session" };
  const preview = () => resolveEnsembleWorkflowVersion(testRouterForManager(workflows, registry), "w-live", 1, "/repo", ["claude"])!;
  const refused = (pattern: RegExp) => {
    assert.match(preview().unsupportedReason ?? "", pattern);
    const result = workflows.ensureExternalBinding(request);
    assert.ok(!result.ok);
    assert.equal(result.reason, "unsupported_mode");
    assert.match(result.message, pattern);
    assert.equal(store.claimBySourceKey(externalSourceKey(source, request.workflowVersionId)), null);
  };
  try {
    refused(/Feature flags/);
    setLiveReview(true);
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
    refused(/Settings → Workflows/);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo-other"] });
    refused(/Settings → Trust/);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    setForemanConfig({ enabled: false });
    refused(/Enable Foreman/);
    setForemanConfig({ enabled: true });
    assert.equal(preview().supported, true);
    const withGemini = resolveEnsembleWorkflowVersion(testRouterForManager(workflows, registry), "w-live", 1, "/repo", ["claude", "gemini"]);
    assert.equal(withGemini?.supported, true);
    assert.equal(withGemini?.unsupportedReason, null);
    registry.applyDiscovery([discovered("live-session"), { ...discovered("live-gemini-terminal"), agent: "gemini" }]);
    const hooklessTerminal = workflows.ensureExternalBinding({ ...request, sessionId: "live-gemini-terminal" });
    assert.ok(!hooklessTerminal.ok && hooklessTerminal.reason === "unsupported_mode");
    assert.match(hooklessTerminal.message, /completion boundary detection/);
    const unsupported = workflows.ensureExternalBinding({ ...request, deliveryMode: "preview" });
    assert.ok(!unsupported.ok && unsupported.reason === "unsupported_mode");
    const bound = workflows.ensureExternalBinding(request);
    assert.ok(bound.ok);
    const { id } = bound.value.binding;
    const submit = () => workflows.submitExternal(id, { source, expectation });
    const premature = await workflows.submit(id, { requestId: "manual-before-handoff" });
    assert.ok(!premature.ok && premature.reason === "conflict");
    assert.equal(workflows.updateBinding(id, { deliveryMode: "preview" }).ok, false);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
    const revoked = await submit();
    assert.ok(!revoked.ok && revoked.reason === "unsupported_mode");
    assert.deepEqual(await workflows.submitExternal(id, { source, expectation, retryFailedCapture: true }), revoked);
    assert.deepEqual(counts(id), { runs: 0, submissions: 0, claims: 1 });
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    await workflows.stop();
    workflows = manager();
    assert.deepEqual(await submit(), revoked);
    assert.equal(state.reads, 0);
    assert.deepEqual(counts(id), { runs: 0, submissions: 0, claims: 1 });
    const dirty = await workflows.submitExternal(id, { source, expectation, retryFailedCapture: true });
    assert.ok(!dirty.ok && dirty.reason === "artifact_mismatch");
    const first = store.latestRunForBinding(id)!;
    const reserved = store.latestSubmission(first.id)!;
    registry.applyDiscovery([discovered("live-session"), discovered("live-replacement")]);
    const reattached = workflows.reattach(id, "live-replacement");
    assert.ok(!reattached.ok && reattached.reason === "conflict");
    assert.match(reattached.message, /retry or skip/i);
    assert.equal(store.getBinding(id)?.sessionId, "live-session");
    const bypass = await workflows.resubmit(first.id, { requestId: "bypass-winner" });
    assert.ok(!bypass.ok && bypass.reason === "unsupported_mode");
    assert.deepEqual(counts(id), { claims: 1, runs: 1, submissions: 1 });
    await workflows.stop();
    workflows = manager();
    state.dirty = false;
    setLiveReview(false);
    const disabled = await submit();
    assert.ok(!disabled.ok && disabled.reason === "unsupported_mode");
    assert.equal(store.getRun(first.id)?.currentPhase, "capture_error");
    setLiveReview(true);
    const replayDenied = await submit();
    assert.ok(!replayDenied.ok && replayDenied.reason === "stale_capture");
    assert.equal(replayDenied.message, disabled.message);
    assert.equal(store.latestSubmission(first.id)?.id, reserved.id);
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
    const denied = await workflows.submitExternal(id, { source, expectation, retryFailedCapture: true });
    assert.ok(!denied.ok && denied.reason === "unsupported_mode");
    assert.equal(state.reads, 1);
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
    revokeDuringCapture = true;
    const interrupted = await workflows.submitExternal(id, { source, expectation, retryFailedCapture: true });
    assert.ok(!interrupted.ok && interrupted.reason === "unsupported_mode");
    assert.equal(store.getRun(first.id)?.currentPhase, "capture_error");
    assert.equal(workflows.acceptedExternalReceipt(id, bound.value.claim.sourceKey, EXPECTED_HEAD), null);
    revokeDuringCapture = false;
    setWorkflowPolicy({ repoAllowlist: ["/repo"] });
    const reads = state.reads;
    const held = await submit();
    assert.ok(!held.ok);
    assert.match(held.message, /Settings → Trust/);
    assert.equal(state.reads, reads);
    const accepted = await workflows.submitExternal(id, { source, expectation, retryFailedCapture: true });
    assert.ok(accepted.ok);
    assert.equal(accepted.value.submission.id, reserved.id);
    await workflows.stop();
    workflows = manager();
    setLiveReview(false);
    const key = bound.value.claim.sourceKey;
    assert.deepEqual(workflows.acceptedExternalReceipt(id, key, EXPECTED_HEAD), { runId: first.id, submissionId: reserved.id });
    assert.equal(workflows.acceptedExternalReceipt(id, key, "wrong-head"), null);
    assert.equal(workflows.acceptedExternalReceipt(id, "wrong-source", EXPECTED_HEAD), null);
    const replay = await submit();
    assert.ok(replay.ok && replay.idempotent);
    assert.equal(replay.value.run.id, first.id);
    assert.equal(workflows.skipExternalHandoff(id, bound.value.claim.sourceKey).ok, false);
    assert.deepEqual(counts(id), { runs: 1, submissions: 1, claims: 1 });
  } finally {
    setLiveReview(false);
    await workflows.stop();
  }
});

test("a bound Live winner rechecks the conversation, checkout and grant before restoring the same reservation", async t => {
  const { withPaneLockWait } = await import("../src/server/actions.ts");
  const { createFinalizeDeps } = await import("../src/server/ensembles/finalize-deps.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const cwd = tempDir("winner-checkout-");
  const snapshotSha = seedGitRepo(cwd, { branch: "feature" });
  const ref = "refs/mission-control/ensembles/ens-restore/selected";
  gitIn(cwd, "update-ref", ref, snapshotSha);
  const sessionId = "restore-live";
  seedVersion(sessionId, "foreman_complete");
  const registry = new Registry();
  registry.applyDiscovery([{ ...discovered(sessionId), cwd, repoRoot: cwd, gitRoot: cwd, agentSessionId: "winner-note" }]);
  registry.upsertGoal(sessionId, { prompt: "Keep the winner", text: "Keep the winner", source: "heuristic" });
  const goal = registry.getGoal(sessionId);
  assert.ok(goal);
  const store = new PersonaManager(registry).store;
  let revokeDuringCapture = false;
  const workflows = new WorkflowManager(registry, store, {
    readContextRaw: async (...args) => {
      const captured = await readWorkflowContextRaw(...args);
      if (revokeDuringCapture) setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
      return captured;
    },
    compactContext: async raw => fallbackWorkflowContext(raw, null),
  });
  const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
  const deps = createFinalizeDeps({ registry, tasks: new TaskManager(registry), workflows: testRouterForManager(workflows, registry) });
  const source = { sourceId: "ens-restore", resultId: "selected" };
  try {
    setForemanConfig({ enabled: true });
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [cwd] });
    setLiveReview(true);
    const bound = deps.workflow!.ensureBinding({ ...source, sessionId, workflowVersionId: "v-restore-live" });
    assert.ok(bound.ok);
    const { bindingId } = bound;
    const binding = store.getBinding(bindingId)!;
    const claim = store.claimForBinding(bindingId)!;
    const submit = () => deps.workflow!.submit({ ...source, bindingId, winnerSessionId: sessionId, expectedHeadSha: snapshotSha });
    const retryCapture = () => deps.workflow!.submit({ ...source, bindingId, winnerSessionId: sessionId, expectedHeadSha: snapshotSha, retryFailedCapture: true });
    const restore = () => deps.restoreWinner({ sessionId, snapshotSha, ref, retryBindingId: bindingId });

    // The winner advances HEAD and leaves untracked work after binding but before capture.
    writeFileSync(join(cwd, "keep.txt"), "drift");
    gitIn(cwd, "commit", "-am", "drift");
    writeFileSync(join(cwd, "untracked.txt"), "dirty");
    const drift = gitIn(cwd, "rev-parse", "HEAD");
    assert.notEqual(drift, snapshotSha);
    const mismatch = await submit();
    assert.ok(!mismatch.ok && mismatch.reason === "mismatch", JSON.stringify(mismatch));
    const run = store.activeRunForBinding(bindingId)!;
    const reserved = store.latestSubmission(run.id)!;
    assert.equal(run.currentPhase, "external_artifact_mismatch");
    assert.equal(reserved.status, "failed");

    const winner = registry.getSession(sessionId)!;
    winner.state = "working";
    const refused = await restore();
    assert.ok(!refused.ok);
    assert.match(refused.detail, /wait.*idle/i);
    assert.equal(gitIn(cwd, "rev-parse", "HEAD"), drift);
    assert.match(gitIn(cwd, "status", "--porcelain"), /untracked.txt/);
    // Queue the restore while the original conversation still owns this idle pane.
    // A different conversation takes over the same session and checkout before it runs.
    winner.state = "idle";
    winner.terminals = [mkMuxHandle()];
    const restoreAfter = async (change: () => void) => {
      let pending!: ReturnType<typeof restore>;
      await withPaneLockWait(winner, async owner => {
        assert.ok(owner);
        pending = restore();
        change();
      });
      return pending;
    };
    const moved = await restoreAfter(() => {
      winner.terminals = [mkMuxHandle({ paneId: "%2" })];
    });
    assert.ok(!moved.ok);
    assert.match(moved.detail, /winning pane.*retry/i);
    assert.equal(gitIn(cwd, "rev-parse", "HEAD"), drift);
    assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "dirty");
    const changed = await restoreAfter(() => {
      winner.agentSessionId = "replacement-note";
      writeFileSync(join(cwd, "keep.txt"), "replacement work");
    });
    assert.ok(!changed.ok);
    assert.match(changed.detail, /reconnect.*winning conversation.*retry.*skip/i);
    assert.equal(gitIn(cwd, "rev-parse", "HEAD"), drift);
    assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "replacement work");
    assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "dirty");
    assert.equal(store.latestSubmission(run.id)?.id, reserved.id);

    winner.agentSessionId = binding.noteKey;
    const wrongPin = await deps.restoreWinner({ sessionId, snapshotSha: drift, ref, retryBindingId: bindingId });
    assert.ok(!wrongPin.ok);
    assert.match(wrongPin.detail, /snapshot/i);
    assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "replacement work");

    const retryMismatch = async () => {
      const retry = await retryCapture();
      assert.ok(!retry.ok && retry.reason === "mismatch", JSON.stringify(retry));
      assert.equal(store.latestSubmission(run.id)?.id, reserved.id);
    };
    await t.test("same conversation edits a dirty file while restore waits for the pane lock", async () => {
      await retryMismatch();
      const edited = await restoreAfter(() => writeFileSync(join(cwd, "untracked.txt"), "newer"));
      assert.ok(!edited.ok);
      assert.match(edited.detail, /checkout changed.*retry.*skip/i);
      assert.equal(gitIn(cwd, "rev-parse", "HEAD"), drift);
      assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "replacement work");
      assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "newer");
    });
    await t.test("same conversation advances HEAD without changing the tree while restore waits", async () => {
      await retryMismatch();
      const advanced = await restoreAfter(() => gitIn(cwd, "commit", "--allow-empty", "-qm", "new work"));
      assert.ok(!advanced.ok);
      assert.match(advanced.detail, /checkout changed.*retry.*skip/i);
      assert.equal(gitIn(cwd, "rev-parse", "HEAD^"), drift);
      assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "newer");
    });
    await t.test("revoking Live trust while restoration waits for the pane lock prevents reset", async () => {
      await retryMismatch();
      const denied = await restoreAfter(() => setWorkflowPolicy({ repoAllowlist: [] }));
      assert.ok(!denied.ok);
      assert.match(denied.detail, /Settings → Trust/);
      assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "newer");
      setWorkflowPolicy({ repoAllowlist: [cwd] });
    });
    await t.test("revoking Live trust during mismatching capture prevents reset and preserves local work", async () => {
      const head = gitIn(cwd, "rev-parse", "HEAD");
      revokeDuringCapture = true;
      const denied = await retryCapture();
      assert.ok(!denied.ok && denied.reason === "unavailable");
      assert.match(denied.detail, /Settings → Trust/);
      assert.equal(store.latestSubmission(run.id)?.id, reserved.id);
      assert.equal(store.activeRunForBinding(bindingId)?.currentPhase, "capture_error");
      setWorkflowPolicy({ repoAllowlist: [cwd] });
      assert.equal((await restore()).ok, false);
      assert.equal(gitIn(cwd, "rev-parse", "HEAD"), head);
      assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "replacement work");
      assert.equal(readFileSync(join(cwd, "untracked.txt"), "utf8"), "newer");
    });
    revokeDuringCapture = false;
    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [cwd] });
    await retryMismatch();
    const restored = await restore();
    assert.ok(restored.ok, JSON.stringify(restored));
    assert.equal(gitIn(cwd, "rev-parse", "HEAD"), snapshotSha);
    assert.equal(gitIn(cwd, "status", "--porcelain"), "");
    assert.equal(registry.getSession(sessionId)?.agentSessionId, "winner-note");
    assert.deepEqual(registry.getGoal(sessionId), goal);
    assert.equal(store.activeBindingForNote(binding.noteKey)?.id, bindingId);
    assert.deepEqual(store.claimForBinding(bindingId), claim);
    const accepted = await retryCapture();
    assert.deepEqual(accepted, { ok: true, runId: run.id, submissionId: reserved.id });
    const evidence = WorkflowContextSnapshotSchema.parse(store.latestSubmission(run.id)!.context).evidence;
    assert.equal(evidence.headOid, snapshotSha);
    assert.equal(evidence.headSha, gitIn(cwd, "rev-parse", "--short", "HEAD"));
    assert.equal(evidence.workingTreeDirty, false);
    assert.deepEqual(counts(bindingId), { claims: 1, runs: 1, submissions: 1 });
  } finally {
    setLiveReview(false);
    await workflows.stop();
  }
});

for (const afterReservation of [false, true]) {
  const scenario = afterReservation ? "after failed capture cancels the reservation" : "after revocation disarms the unstarted binding";
  test(`skipping a Live claim ${scenario}`, async () => {
    const id = afterReservation ? "skip-reserved" : "skip-live";
    seedVersion(id, "foreman_complete");
    const registry = new Registry();
    registry.applyDiscovery([discovered(id)]);
    const state = { headSha: EXPECTED_HEAD, dirty: true, reads: 0 };
    const store = new PersonaManager(registry).store;
    const manager = new WorkflowManager(registry, store, {
      readContextRaw: capture(state), boundaryChanged: async () => false,
      compactContext: async raw => fallbackWorkflowContext(raw, null),
    });
    try {
      setForemanConfig({ enabled: true });
      setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
      setLiveReview(true);
      const source = { kind: "ensemble" as const, sourceId: id, resultId: "member-1" };
      const bound = manager.ensureExternalBinding({ source, workflowVersionId: `v-${id}`, sessionId: id });
      assert.ok(bound.ok);
      const { binding, claim } = bound.value;
      if (!afterReservation) setWorkflowPolicy({ repoAllowlist: [] });
      const submit = () => manager.submitExternal(binding.id, { source, expectation });
      const failed = await submit();
      assert.ok(!failed.ok);
      assert.equal(failed.reason, afterReservation ? "artifact_mismatch" : "unsupported_mode");
      const run = store.activeRunForBinding(binding.id);
      if (afterReservation) {
        assert.ok(run);
        assert.equal(run.status, "blocked");
        assert.equal(store.latestSubmission(run.id)?.status, "failed");
      } else {
        assert.equal(run, null);
      }
      assert.equal(manager.skipExternalHandoff(binding.id, "unrelated").ok, false);
      assert.equal(store.activeBindingForNote(binding.noteKey)?.id, binding.id);
      // A crash before the ensemble records the binding id leaves only the claim key.
      assert.equal(manager.skipExternalHandoff(afterReservation ? binding.id : null, claim.sourceKey).ok, true);
      assert.equal(store.activeBindingForNote(binding.noteKey), null);
      assert.equal(store.getBinding(binding.id)?.state, "archived");
      assert.equal(manager.skipExternalHandoff(binding.id, "unrelated").ok, false);
      assert.equal(manager.skipExternalHandoff(binding.id, claim.sourceKey).ok, true);
      assert.equal(manager.skipExternalHandoff(null, claim.sourceKey).ok, true);
      state.dirty = false;
      setWorkflowPolicy({ repoAllowlist: ["/repo"] });
      const replay = await submit();
      assert.ok(!replay.ok && replay.reason === "inactive_binding");
      if (run) {
        assert.equal(store.getRun(run.id)?.status, "cancelled");
        assert.equal(store.activeRunForBinding(binding.id), null);
        assert.deepEqual(counts(binding.id), { claims: 1, runs: 1, submissions: 1 });
        assert.equal(state.reads, 1);
        const expired = store.runRetention({
          mode: "age-only", completedRunsBefore: Date.now(), rawEvidenceBefore: 0, maxCompletedRuns: 1000, now: Date.now(),
        });
        assert.ok(expired.deletedRunIds.includes(run.id));
        assert.equal(store.acceptedExternalSubmission(binding.id, claim.sourceKey), null);
      }
    } finally {
      setLiveReview(false);
      await manager.stop();
    }
  });
}

test("run detail carries display provenance and never the opaque idempotency key", async () => {
  seedVersion("detail");
  const registry = new Registry();
  registry.applyDiscovery([discovered("detail-session"), discovered("detail-manual-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-detail", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-detail",
    sessionId: "detail-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const submitted = await workflows.submitExternal(bound.value.binding.id, { source, expectation });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) return;

  const result = workflows.run(submitted.value.run.id);
  assert.equal(result.kind, "found");
  if (result.kind !== "found") return;
  const detail = result.detail;
  assert.deepEqual(detail.externalSource, {
    kind: "ensemble",
    sourceId: "ens-detail",
    createdAt: detail.externalSource!.createdAt,
  });
  assert.equal(JSON.stringify(detail.externalSource).includes(bound.value.claim.sourceKey), false);
  // Run SUMMARIES travel over SSE for every run in the fleet, so the key set is pinned: a
  // field added here is paid for on every run on every change.
  //
  // `externalSource` is on that list now, and it was deliberately NOT before. What changed is
  // that the Line's Review drawer lists every live run at triage grain, and "this run came
  // out of an ensemble" is the fact that makes a handoff row legible - a drawer that fetched
  // a run DETAIL per row to learn it would trade one compact optional field for N bounded
  // HTTP reads behind a click on a strip. The compactness argument is honoured rather than
  // dropped: the field is OMITTED entirely for a run nobody claimed, which is almost all of
  // them (asserted below), and it is resolved by one LEFT JOIN rather than a lookup per run.
  const SUMMARY_KEYS = [
    // The two continuation fields are compact scalars: the evidence segment inside the
    // current repair round, and why a session action is waiting. They ride the summary
    // rather than run detail precisely so no surface has to re-derive them from attempts or
    // live session activity.
    "actionWait",
    "activePersonaIds",
    "activePersonaNames",
    "activeSessionActionIds",
    "bindingId",
    // The binding state and scheduled wake travel even with Workflow attention off.
    // Only the verdict itself is omitted until the preview is enabled.
    "bindingState",
    "wakeAt",
    "bypassedPersonaReview",
    // Delivery and resumption decide whether a parked repair round needs a person.
    // Older daemons can omit these fields, so readers preserve the old fallback for them.
    //
    // They are paid for on the same terms `externalSource` was, and for a stronger reason:
    // without them `workflowRunWaitsOnOperator` had to assume every `waiting_for_session` run
    // resumes itself, which is true only under `auto` + `live`. Every other posture - a
    // manual version, a Preview binding - parked a round that only a human Resubmit clears,
    // and the Line strip, the Review drawer and the palette all said nothing about it. Both
    // are compact scalars off joins the summary query already had.
    "deliveryMode",
    "resumptionPolicy",
    "failedPersonaCount",
    "gate",
    "gateHeadShort",
    "gatePrNumber",
    "id",
    "maxRepairRounds",
    "noteKey",
    "phase",
    "recovery",
    "refusedDeliveryCount",
    // The repository this run reviews, and the third field on this list paid for
    // deliberately. One workflow run is one repository, and a multi-repo task's session
    // carries several - sharing a conversation, a workflow, a version and usually a status,
    // so this is the only thing that tells two of its chips apart. Conditionally spread like
    // the two above it, so a run whose binding named no repository carries no key at all.
    "repoRoot",
    "reviewPosture",
    "round",
    "segment",
    "sessionId",
    // The binding's captured session title, and the second field on this list to be paid for
    // deliberately. It rides the summary because a RUN OUTLIVES THE SESSION IT REVIEWED: once
    // the session is removed, `sessionId` is null and the only human name left is this one -
    // without it the Line's Review drawer has nothing to print but the `noteKey` GUID, which
    // is exactly what a fleet of blocked runs looked like. Conditionally spread like
    // `externalSource`, so a binding that captured no name carries no key at all
    // (`workflow-store-summary.test.ts` pins that half).
    "sessionName",
    // When the run started. Added for headless mode's inbox, which uses it to tell a run that began
    // before a task took over a session from the task's own. A plain timestamp, never an identity.
    "startedAt",
    "status",
    "uncertainDeliveryCount",
    "updatedAt",
    "workflowId",
    "workflowName",
    "workflowVersion",
  ];
  assert.deepEqual(
    Object.keys(detail.summary).sort(),
    ["externalSource", ...SUMMARY_KEYS].sort(),
  );
  // The summary's copy and the detail's are the same object, because they are the same read:
  // the detail takes it off the summary rather than looking the claim up a second way.
  assert.deepEqual(detail.summary.externalSource, detail.externalSource);
  assert.equal(JSON.stringify(detail.summary).includes(bound.value.claim.sourceKey), false);
  // A manual run reports no provenance at all rather than an empty badge.
  const manual = workflows.createBinding({
    workflowVersionId: "v-detail",
    sessionId: "detail-manual-session",
  });
  assert.equal(manual.ok, true);
  if (!manual.ok) return;
  const manualSubmit = await workflows.submit(manual.value.id, { requestId: "detail-manual" });
  assert.equal(manualSubmit.ok, true);
  if (!manualSubmit.ok) return;
  const manualResult = workflows.run(manualSubmit.value.run.id);
  assert.equal(manualResult.kind, "found");
  if (manualResult.kind !== "found") return;
  assert.equal(manualResult.detail.externalSource, null);
  assert.equal(workflows.store.getRun(manualSubmit.value.run.id)?.triggerSource, "manual");
  // Omitted, not null: an unclaimed run's summary carries no provenance key at all.
  assert.deepEqual(Object.keys(manualResult.detail.summary).sort(), SUMMARY_KEYS.sort());

  // A CLAIMED binding stays usable by the manual path, and a later manual run on it is
  // genuinely not the external one. Provenance follows the run's own trigger source, so an
  // operator's run never renders under somebody else's name.
  const laterManual = await workflows.submit(bound.value.binding.id, { requestId: "detail-later" });
  assert.equal(laterManual.ok, true);
  if (!laterManual.ok) return;
  assert.equal(workflows.store.getRun(laterManual.value.run.id)?.triggerSource, "manual");
  const laterManualResult = workflows.run(laterManual.value.run.id);
  assert.equal(laterManualResult.kind, "found");
  if (laterManualResult.kind !== "found") return;
  assert.equal(laterManualResult.detail.externalSource, null);
  // The external run on that same binding still reports its provenance.
  const externalResult = workflows.run(submitted.value.run.id);
  assert.equal(externalResult.kind, "found");
  if (externalResult.kind !== "found") return;
  assert.equal(externalResult.detail.externalSource?.sourceId, "ens-detail");
  await workflows.stop();
});

test("Reset removes the claim with its binding and leaves no claim pointing at a deleted row", async () => {
  seedVersion("reset");
  const registry = new Registry();
  registry.applyDiscovery([discovered("reset-session")]);
  const personas = new PersonaManager(registry);
  const state = { headSha: EXPECTED_HEAD, dirty: false, reads: 0 };
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: capture(state),
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const source = { kind: "ensemble" as const, sourceId: "ens-reset", resultId: "member-1" };
  const bound = workflows.ensureExternalBinding({
    source,
    workflowVersionId: "v-reset",
    sessionId: "reset-session",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  await workflows.submitExternal(bound.value.binding.id, { source, expectation });

  await resetSession(registry, registry.getSession("reset-session")!, false, async () => ({
    ok: true,
    error: null,
    root: "/repo",
    cleared: false,
    detached: false,
    clean: true,
  }));

  const db = openDb();
  const orphans = db.prepare(
    `SELECT COUNT(*) AS n FROM workflow_binding_claims c
      WHERE NOT EXISTS (SELECT 1 FROM workflow_bindings b WHERE b.id = c.binding_id)`,
  ).get() as { n: number };
  assert.equal(orphans.n, 0);
  assert.equal(workflows.store.claimBySourceKey(bound.value.claim.sourceKey), null);
  assert.equal(workflows.store.getBinding(bound.value.binding.id), null);
  // The reusable definitions the orchestrator pinned survive; only the session family goes.
  assert.equal(workflows.store.getWorkflowVersionById("v-reset")?.id, "v-reset");
  await workflows.stop();
});
