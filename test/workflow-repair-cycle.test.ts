/**
 * What is at stake: the automatic repair loop has every part it needs and, until this change,
 * had never run end to end for anybody.
 *
 * The cycle is: a Persona fails, the run parks in `waiting_for_session`, the packet is typed
 * into the pane, the session fixes the work, Foreman notices completion, and round N+1 re-runs
 * the graph FROM THE TOP. Three defaults kept it switched off and two dead ends killed it the
 * first time a session signalled completion without changing anything. No test asserted the
 * cycle - `workflow-delivery.test.ts` pinned the drain re-arm as `false`, and
 * `workflow-completion-http.test.ts` reached round two by clearing `wrapup_asked_at` with raw
 * SQL, which is the gap written down as a workaround.
 *
 * So this file contains NO raw SQL, deliberately and as a merge criterion. Every piece of state
 * it needs is produced by the code that produces it in production: the workflow is created and
 * published through `PersonaManager`/`WorkflowManager`, the queue and its items through
 * `QueueManager`, the goal through `Registry.upsertGoal`, and the completion claim through the
 * very `drainCompletionClaim`/`promptedCompletionClaim` builders the Foreman worker calls. A
 * test that has to hand-write a row to reach the next step is a test proving the step is
 * unreachable.
 *
 * `resumptionPolicy` is pinned to `manual` throughout. That is not avoidance: PR #327's
 * resumption observer is a SECOND, independent way to open round N+1, and leaving it armed
 * would let it win the race and hide whether the Foreman path works at all. The two are proved
 * separately - the observer in `workflow-resumption.test.ts`, the completion claim here.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type {
  PromptedCompletionDecision,
  PromptedDirectHandoff,
  Session,
  SessionQueue,
} from "../src/shared/types.ts";
import type { InjectDeps, PromptWriteGuard } from "../src/server/actions.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

const home = tempDir("workflow-repair-cycle-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ENSEMBLE_LIVE_REVIEW_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { Registry } = await import("../src/server/registry.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WorkflowStore: CommandStore } = await import("../src/server/workflows/store.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");
const { closeDb, getQueueRow } = await import("../src/server/db.ts");
const { drainCompletionClaim, promptedCompletionClaim } =
  await import("../src/server/foreman/workflow-claim.ts");
const { runSupervisedCheck } = await import("../src/server/workflows/check-supervisor.ts");
const { checkRuntimeSupport } = await import("../src/server/workflows/check-identity.ts");

function setLiveReview(enabled: boolean) {
  applyFeatureFlagIntent({ kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled });
}

/**
 * The gate the check cases drive, as a REAL command whose verdict the "session" can change.
 *
 * A file the command reads and the test writes is the check-shaped equivalent of `head.sha`:
 * one knob meaning "the session did the repair", read by a real process that really exits
 * non-zero and then really exits zero. Faking the exit code would have left the loop being
 * proved against a stub in exactly the place the loop is supposed to have stopped being one.
 */
const marker = join(home, "check-marker.txt");
writeFileSync(marker, "broken\n");
const CHECK_COMMAND = [
  process.execPath,
  "-e",
  "const v = require('node:fs').readFileSync(process.argv[1], 'utf8').trim();"
    + "if (v === 'fixed') { console.log('0 problems'); process.exit(0); }"
    + "console.error('src/thing.ts(4,1): error TS2345: nope'); process.exit(2);",
  marker,
];
/** Where the command runs. A real directory, standing in for the worktree a lease would hand over. */
const checkCwd = join(home, "check-tree");
mkdirSync(checkCwd, { recursive: true });

// Live delivery consent, and the check gate's own second consent beside it: `checksEnabled`
// plus an allowlisted repository, both deliberate and both required. `liveEnabled` is omitted
// rather than passed: it now defaults ON, and letting the schema supply it means this fixture
// breaks if that default is ever quietly reverted, instead of papering over the revert with an
// explicit `true`.
setWorkflowPolicy({
  repoAllowlist: ["/repo"],
  checksEnabled: true,
});
// The command itself now lives in the Global Command catalog rather than beside the consent
// switches, so the fixture writes it there. An OVERRIDE and not the global default, because
// what this file drives is a repository-scoped gate.
//
// TWO runs of the budget, not the default one. What this file drives is a gate that fails in
// round 1 and is re-run in round 2 against the repair, and the shipped default deliberately
// skips that second execution and leans on CI instead. Pinning the budget here keeps this
// file about the repair CYCLE - the packet, the re-capture, the second verdict - and leaves
// the budget's own behaviour to `workflow-check-run-budget-engine`, rather than letting one
// setting silently decide what two different suites are testing.
new CommandStore().replaceWorkflowCommandCas("test", 1, {
  defaultCommand: null,
  maxRuns: 2,
  overrides: [{ repoRoot: "/repo", command: CHECK_COMMAND }],
});
setForemanConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });

/** Two reviewers, so "the graph re-runs from the top" is more than one attempt row. */
const PERSONA_NODES = ["quality", "safety"] as const;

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
    pid: 5000 + id.length,
    tty: `tty-${id}`,
    terminals: [mkMuxHandle({ paneId: `%${id.length}` })],
    startedAt: 1,
  } as DiscoveredSession;
}

/** A reviewer that always fails, so every round really parks in `waiting_for_session`. */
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
      summary: "One issue",
      requestedChanges: [{
        basis: "substantive",
        title: "Rename the misleading helper",
        rationale: "The evidence requires it.",
        evidence: [{ kind: "diff", quote: "bad line" }],
      }],
      confidence: 1,
    });
  },
};

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    // This file drives real check subprocesses twice. Under the suite's six workers (and CI's
    // eight), a repaired round can spend more than five seconds waiting for CPU even though its
    // isolated runtime is under a second. Keep the poll frequent, but give the owning workflow
    // the same contention headroom as the other real-process integration fixtures.
    if (Date.now() - started > 15_000) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Harness {
  registry: InstanceType<typeof Registry>;
  queues: InstanceType<typeof QueueManager>;
  store: InstanceType<typeof PersonaManager>["store"];
  manager: InstanceType<typeof WorkflowManager>;
  injected: string[];
  head: { sha: string };
  sessionId: string;
  noteKey: string;
  versionId: string;
  stop(): void;
}

/**
 * One daemon-shaped stack per test: real Registry, real store, real manager, real queues.
 *
 * `head.sha` is the single knob that means "the session changed something" - it feeds the
 * captured evidence, so moving it moves the fingerprint and NOT moving it is exactly the
 * unchanged-evidence case. That is the whole mechanism under test, so it is one variable
 * rather than several that have to be kept consistent by hand.
 */
async function harness(
  sessionId: string,
  opts: { gate?: "personas" | "check"; uncertainFirstDelivery?: boolean } = {},
): Promise<Harness> {
  const gate = opts.gate ?? "personas";
  const registry = new Registry();
  registry.applyDiscovery([discovered(sessionId)]);
  const queues = new QueueManager(registry);
  const personas = new PersonaManager(registry);
  const store = personas.store;
  const injected: string[] = [];
  const head = { sha: "head-1" };
  const manager = new WorkflowManager(registry, store, {
    queueManager: queues,
    requireSkill: () => ({ ok: true, command: "/mission-pull-request" }),
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      injected.push(payload);
      if (opts.uncertainFirstDelivery && injected.length === 1) {
        return { ok: false, error: "connection lost after paste", pasted: true, submitVerified: false };
      }
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: (() => {}) as never,
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Ship the feature", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude" as const, name: sessionId, cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: head.sha,
          diffFingerprint: `diff-${head.sha}`,
          diff: `patch at ${head.sha}`,
          diffTruncated: false,
          workingTreeDirty: false,
          workingTreeStatus: [],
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
          headSha: head.sha,
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: `repo-${head.sha}`,
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, null),
    engine: {
      runnerFor: () => failingRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
    // The execution runtime, wired the way the daemon wires it - bound per attempt - but
    // handed a plain directory instead of a pooled lease. This file has no repository and no
    // pool; what it needs from the runtime is a command that really runs and really fails, and
    // the lease half is proved against a real pool in `workflow-check-runtime.test.ts`.
    ...(gate === "check"
      ? {
          checkDeps: (attempt: { attemptId: string }) => ({
            // Declines nested matching without shelling out to git for a path that is a
            // fixture rather than a checkout.
            checkoutSubpath: async () => null,
            execute: async (request: { command: string[]; workingSubpath: string }) =>
              (await runSupervisedCheck({
                attemptId: attempt.attemptId,
                command: request.command,
                leasePath: checkCwd,
                workingSubpath: request.workingSubpath,
                timeoutMs: 30_000,
              }, {
                registry: { record: () => {}, clear: () => {} },
                teardown: { graceMs: 300, confirmMs: 3_000, pollMs: 20 },
              })).result,
          }),
        }
      : {}),
  });

  // The workflow itself, through the real create/publish path rather than seeded rows: publish
  // validates the graph against the persona catalog, so a fixture that inserted versions
  // directly could pin a shape the product would refuse.
  const personaIds = PERSONA_NODES.map((name) => {
    const created = personas.create({
      name: `${name}-${sessionId}`,
      description: "",
      guidanceMarkdown: "# Review",
      runner: "claude",
      model: "fake",
    });
    assert.equal(created.ok, true, `persona ${name} was refused`);
    return created.ok ? created.persona.id : "";
  });
  // Two shapes, ONE loop. The check gate swaps the reviewers for a command node and changes
  // nothing else - same trigger mode, same live delivery, same return_for_changes edge - which
  // is the claim: a check failure and a persona failure reach the repair cycle by the same
  // route, and nothing about it was written twice.
  const gateNodes = gate === "check" ? (["gate"] as const) : PERSONA_NODES;
  const draft = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      ...(gate === "check"
        ? [{ id: "gate", kind: "check", slot: "test", position: { x: 200, y: 0 } }]
        : PERSONA_NODES.map((name, index) => ({
            id: name,
            kind: "persona",
            personaId: personaIds[index]!,
            position: { x: 200, y: index * 120 },
          }))),
      { id: "end", kind: "end", outcome: "Approved", position: { x: 420, y: 0 } },
    ],
    edges: gateNodes.flatMap((name) => [
      { id: `a-${name}`, source: "session", sourcePort: "submitted", target: name, targetPort: "activate" },
      { id: `p-${name}`, source: name, sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: `f-${name}`, source: name, sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ]),
  };
  const created = manager.create({
    name: `Repair cycle ${sessionId}`,
    description: "",
    draft: draft as never,
    completionPolicy: { kind: "none" },
    // See the file header: the resumption observer is the OTHER way to open round N+1 and
    // would race this one.
    resumptionPolicy: "manual",
    bindingDefaults: {
      triggerMode: "foreman_complete",
      deliveryMode: "live",
      maxRepairRounds: 8,
    },
  });
  assert.equal(created.ok, true, "the workflow was refused");
  const workflowId = created.ok ? created.workflow.id : "";
  const published = manager.publish(workflowId, 1);
  assert.equal(published.ok, true, "publish was refused");
  const versionId = published.ok ? published.version.id : "";

  // Bind the conversation before the workflow binding exists, so the note key is stable and a
  // later idle report cannot read as a new conversation.
  registry.applyHook({
    agent: "claude",
    event: "PreToolUse",
    sessionId: `agent-${sessionId}`,
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: `%${sessionId.length}` },
    prCreated: false,
  });
  manager.start();
  const noteKey = `agent-${sessionId}`;
  return {
    registry,
    queues,
    store,
    manager,
    injected,
    head,
    sessionId,
    noteKey,
    versionId,
    stop: () => manager.stop(),
  };
}

/** Round 1: bind, submit, and let both reviewers fail so the run parks with a packet sent. */
async function parkedAfterRoundOne(h: Harness): Promise<{ runId: string; bindingId: string }> {
  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
  });
  assert.equal(bound.ok, true, "the foreman_complete binding was refused");
  const bindingId = bound.ok ? bound.value.id : "";
  assert.equal(h.store.getBinding(bindingId)?.triggerMode, "foreman_complete");
  assert.equal(h.store.getBinding(bindingId)?.deliveryMode, "live");

  const submitted = await h.manager.submit(bindingId, { requestId: "round-1" });
  assert.equal(submitted.ok, true, "round 1 submission failed");
  const runId = submitted.ok ? submitted.value.run.id : "";
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session"
      && h.store.getRun(runId)?.currentPhase === "persona_feedback",
    "round 1 never parked in waiting_for_session/persona_feedback",
  );
  await waitFor(
    () => h.store.listDeliveries(runId).some((d) => d.state === "delivered"),
    "the repair packet never reached the pane",
  );
  return { runId, bindingId };
}

/** A drained work queue, built the way `SessionQueue.add` plus a verify would build one. */
function drainedQueue(h: Harness, intent: string): SessionQueue {
  const item = h.queues.add(h.sessionId, intent);
  assert.ok(item, "the work item was refused");
  const verified = h.queues.setState(item.id, { state: "verified" });
  assert.equal(verified.ok, true, "the work item could not be verified");
  const queue = h.queues.getByKey(h.noteKey);
  assert.ok(queue, "the queue must exist once an item has been added");
  return queue;
}

/** The guard columns, read through the same row accessor the Registry uses. */
function guard(noteKey: string): {
  wrapupAskedAt: number | null;
  wrapupAnswer: string | null;
  promptedGoal: string | null;
  promptedConsumedGeneration: number | null;
  promptedDirectHandoff: PromptedDirectHandoff | null;
  promptedDecision: PromptedCompletionDecision | null;
} {
  const row = getQueueRow(noteKey);
  return {
    promptedDecision: row?.promptedDecision ?? null,
    wrapupAskedAt: row?.wrapupAskedAt ?? null,
    wrapupAnswer: row?.wrapupAnswer ?? null,
    promptedGoal: row?.promptedGoal ?? null,
    promptedConsumedGeneration: row?.promptedConsumedGeneration ?? null,
    promptedDirectHandoff: row?.promptedDirectHandoff ?? null,
  };
}

/** Every persona node that ran under one submission, by node id. */
function personaAttempts(h: Harness, submissionId: string): string[] {
  return h.store.listAttempts(submissionId)
    .filter((attempt) => (PERSONA_NODES as readonly string[]).includes(attempt.nodeId))
    .map((attempt) => attempt.nodeId)
    .sort();
}

for (const deliveryMode of ["live", "preview"] as const) {
  test(`Workflow Runs recovery for a ${deliveryMode} ensemble winner before and after first capture`, async () => {
    const h = await harness(`winner-summary-${deliveryMode}`);
    try {
      setLiveReview(true);
      const source = { kind: "ensemble" as const, sourceId: h.sessionId, resultId: "winner" };
      const bound = h.manager.ensureExternalBinding({
        source, workflowVersionId: h.versionId, sessionId: h.sessionId, triggerMode: "manual", deliveryMode,
      });
      assert.ok(bound.ok);
      const bindingId = bound.value.binding.id;
      const expectation = { expectedHeadSha: "a".repeat(40), requireCleanWorktree: true as const };
      // A mismatch leaves a reservation that only the ensemble may resume.
      h.head.sha = "b".repeat(40);
      const mismatch = await h.manager.submitExternal(bindingId, { source, expectation });
      assert.ok(!mismatch.ok && mismatch.reason === "artifact_mismatch");
      const runId = h.store.activeRunForBinding(bindingId)!.id;
      const blocked = h.store.runSummary(runId)!;
      assert.equal(blocked.phase, "external_artifact_mismatch");
      assert.equal(blocked.recovery?.primary, null);
      assert.ok(!blocked.recovery.operations.includes("resubmit"));
      assert.match(blocked.recovery.resubmit?.refusal ?? "", /externally sourced/);

      h.head.sha = expectation.expectedHeadSha;
      const accepted = await h.manager.submitExternal(bindingId, { source, expectation, retryFailedCapture: true });
      assert.ok(accepted.ok);
      assert.equal(accepted.value.run.id, runId);
      await waitFor(() => h.store.getRun(runId)?.currentPhase === "persona_feedback", "review did not park");
      const parked = h.store.runSummary(runId)!;
      assert.equal(parked.status, "waiting_for_session");
      assert.equal(parked.deliveryMode, deliveryMode);
      assert.equal(parked.externalSource?.kind, "ensemble");
      const recovery = parked.recovery;
      assert.ok(recovery);
      if (deliveryMode === "live") {
        assert.equal(recovery.primary, "resubmit");
        assert.ok(recovery.operations.includes("resubmit"));
        assert.equal(recovery.resubmit?.refusal, null);
        // Cancellation after acceptance must not turn a review into a skippable reservation.
        const cancelled = h.manager.cancel(runId, "cancel-accepted");
        assert.ok(cancelled.ok && cancelled.value.status === "cancelled");
        assert.deepEqual(h.manager.acceptedExternalReceipt(bindingId, bound.value.claim.sourceKey, expectation.expectedHeadSha),
          { runId, submissionId: accepted.value.submission.id });
        assert.equal(h.manager.skipExternalHandoff(bindingId, bound.value.claim.sourceKey).ok, false);
        assert.equal(h.store.getBinding(bindingId)?.state, "active");
        const replay = await h.manager.submitExternal(bindingId, { source, expectation });
        assert.ok(replay.ok && replay.idempotent);
        assert.equal(replay.value.submission.id, accepted.value.submission.id);
      } else {
        assert.equal(recovery.primary, null);
        assert.ok(!recovery.operations.includes("resubmit"));
        assert.match(recovery.resubmit?.refusal ?? "", /externally sourced/);
      }
    } finally {
      setLiveReview(false);
      h.stop();
    }
  });
}

async function checkWinnerRepair(expected: "delivered" | "refused") {
  const h = await harness(`winner-repair-${expected}`);
  try {
    setLiveReview(true);
    const source = { kind: "ensemble" as const, sourceId: h.sessionId, resultId: "winner" };
    const bound = h.manager.ensureExternalBinding({ source, workflowVersionId: h.versionId, sessionId: h.sessionId });
    assert.ok(bound.ok);
    const bindingId = bound.value.binding.id;
    h.head.sha = "a".repeat(40);
    const expectation = { expectedHeadSha: h.head.sha, requireCleanWorktree: true as const };
    const premature = drainCompletionClaim(drainedQueue(h, "winner ready"), h.head.sha, 99);
    await assert.rejects(h.manager.claimCompletion(h.sessionId, premature), /pending workflow handoff/);
    const initial = await h.manager.submitExternal(bindingId, { source, expectation });
    assert.ok(initial.ok);
    const runId = initial.value.run.id;
    await waitFor(() => h.store.listDeliveries(runId)[0]?.state === "delivered", "no Live feedback");
    assert.equal(h.injected.length, 1);
    setLiveReview(false); // The handoff has finished. The binding now follows ordinary delivery consent.
    const queue = drainedQueue(h, "repair the findings");
    h.head.sha = "b".repeat(40);
    if (expected === "refused") setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
    const claim = drainCompletionClaim(queue, h.head.sha, 100);
    const result = await h.manager.claimCompletion(h.sessionId, claim);
    assert.ok(result.claimed);
    assert.equal(result.state, "resubmitted");
    assert.equal(result.runId, runId);
    await waitFor(() => h.store.listDeliveries(runId)[1]?.state === expected, `round two feedback was not ${expected}`);
    const repair = h.store.latestSubmission(runId)!;
    assert.equal(repair.triggerSource, "foreman");
    assert.equal(repair.round, 2);
    assert.equal((repair.context as { evidence: { headSha: string } }).evidence.headSha, h.head.sha);
    assert.deepEqual(personaAttempts(h, repair.id), ["quality", "safety"]);
    assert.deepEqual(h.store.externalExpectationFor(runId), expectation);
    const replay = await h.manager.submitExternal(bindingId, { source, expectation });
    assert.ok(replay.ok && replay.idempotent);
    assert.equal(replay.value.submission.id, initial.value.submission.id);
    assert.equal(h.store.listSubmissions(runId).length, 2);
    const deliveries = h.store.listDeliveries(runId);
    assert.deepEqual(deliveries.map((d) => d.submissionId), [initial.value.submission.id, repair.id]);
    const feedback = deliveries[1]!;
    assert.equal(feedback.runId, runId);
    assert.equal(feedback.sessionId, h.sessionId);
    assert.equal(feedback.kind, "persona_feedback");
    if (expected === "delivered") {
      assert.equal(feedback.error, null);
      assert.deepEqual(h.injected, [deliveries[0]!.payload, feedback.payload]);
    } else {
      assert.equal(feedback.error, "live_not_authorized");
      assert.deepEqual(h.injected, [deliveries[0]!.payload]);
    }
  } finally {
    setWorkflowPolicy({ repoAllowlist: ["/repo"], checksEnabled: true });
    setLiveReview(false);
    h.stop();
  }
}

test("Foreman repair delivers feedback for the repaired HEAD to the Live ensemble winner once on the original run", () =>
  checkWinnerRepair("delivered"));

test("Foreman repair reviews the Live ensemble winner's repaired HEAD but refuses feedback after grant revocation", () =>
  checkWinnerRepair("refused"));

for (const action of ["resubmit", "discard_and_new_round"] as const) {
  test(`Live winner operator recovery via ${action} captures updated HEAD once on the same run`, async () => {
    const discard = action === "discard_and_new_round";
    const h = await harness(`winner-${action}`, { uncertainFirstDelivery: discard });
    try {
      setLiveReview(true);
      const source = { kind: "ensemble" as const, sourceId: h.sessionId, resultId: "winner" };
      const bound = h.manager.ensureExternalBinding({ source, workflowVersionId: h.versionId, sessionId: h.sessionId });
      assert.ok(bound.ok);
      const bindingId = bound.value.binding.id;
      h.head.sha = "a".repeat(40);
      const expectation = { expectedHeadSha: h.head.sha, requireCleanWorktree: true as const };
      const first = await h.manager.submitExternal(bindingId, { source, expectation });
      assert.ok(first.ok);
      const runId = first.value.run.id;
      const state = discard ? "uncertain" : "delivered";
      await waitFor(() => h.store.listDeliveries(runId)[0]?.state === state, `first delivery never became ${state}`);
      const packet = h.store.listDeliveries(runId)[0]!;
      h.head.sha = "b".repeat(40);
      const recover = () => discard
        ? h.manager.resolveDelivery(packet.id, {
            requestId: "replace-packet", resolution: "discard_and_new_round",
            confirmation: "DISCARD AND SEND A NEW REPAIR ROUND",
            expectedSessionId: h.sessionId, expectedNoteKey: h.noteKey,
          })
        : h.manager.resubmit(runId, { requestId: "review-repair" });
      const result = await recover();
      assert.ok(result.ok, result.ok ? "" : result.message);
      assert.ok("submission" in result.value);
      const { run, submission } = result.value;
      assert.equal(run.id, runId);
      assert.equal(run.bindingId, bindingId);
      assert.equal(submission.round, 2);
      assert.equal(submission.triggerSource, "manual");
      assert.equal((submission.context as { evidence: { headSha: string } }).evidence.headSha, h.head.sha);
      await waitFor(() => h.store.listDeliveries(runId)[1]?.state === "delivered", "replacement feedback never delivered");
      if (discard) {
        assert.equal(h.store.getDelivery(packet.id)?.state, "cancelled");
        assert.equal(h.store.getDelivery(packet.id)?.error, "discarded_by_operator");
      }
      const replay = await recover();
      assert.ok(replay.ok && replay.idempotent && "submission" in replay.value);
      assert.equal(replay.value.submission.id, submission.id);
      assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), [first.value.submission.id, submission.id]);
      assert.equal(h.injected.length, 2);
      assert.deepEqual(h.store.externalExpectationFor(runId), expectation);
    } finally {
      setLiveReview(false);
      h.stop();
    }
  });
}

test("a drained session repairs itself: packet, re-arm, claim, and the graph re-runs from the top", async () => {
  const h = await harness("drain-cycle");
  try {
    const { runId, bindingId } = await parkedAfterRoundOne(h);
    const roundOne = h.store.latestSubmission(runId)!;
    assert.deepEqual(
      personaAttempts(h, roundOne.id),
      ["quality", "safety"],
      "round 1 must have run both reviewers",
    );

    // The confirmed delivery re-armed the drain episode. Asserted through the guard columns
    // rather than the return value, because the guard is what Foreman actually reads next.
    const queue = drainedQueue(h, "finish the feature");
    assert.equal(guard(h.noteKey).wrapupAskedAt, null, "a drained queue starts armed");

    // The session did the repair.
    h.head.sha = "head-2";

    // Foreman claims completion with the exact proof its worker builds.
    const claim = drainCompletionClaim(queue, h.head.sha, 100);
    assert.equal(claim.completionKind, "drain");
    const claimed = await h.manager.claimCompletion(h.sessionId, claim);
    assert.equal(claimed.claimed, true, "the drain completion claim was refused");
    assert.equal(claimed.claimed && claimed.state, "resubmitted");

    // Round 2 exists. The claim having succeeded at all IS the proof it spent the guard:
    // `retireDrainGuard` matches only an armed row and `claimForemanCompletion` throws when it
    // changes nothing, so an unarmed episode could not have got this far. The guard columns are
    // deliberately not read here - round 2 delivers its own packet and re-arms them, so the
    // window in which they read "spent" is a race, and the re-arm is asserted below where it
    // has a stable answer.
    const roundTwo = h.store.latestSubmission(runId)!;
    assert.equal(roundTwo.round, 2);
    assert.notEqual(roundTwo.id, roundOne.id);
    assert.equal(
      h.store.listEvents(runId).filter((event) => event.kind === "workflow_completion_claimed").length,
      1,
      "the claim must be on the run's event log exactly once",
    );

    // "Start over" is literal: every reachable persona node gets a FRESH attempt under the new
    // submission id, not a continuation of round 1's.
    await waitFor(
      () => personaAttempts(h, roundTwo.id).length === PERSONA_NODES.length,
      "round 2 did not re-run every reviewer from the top",
    );
    assert.deepEqual(personaAttempts(h, roundTwo.id), ["quality", "safety"]);
    assert.deepEqual(
      personaAttempts(h, roundOne.id),
      ["quality", "safety"],
      "round 1's attempts must be untouched",
    );

    // And the loop closed: round 2 failed too, parked again, and typed a second packet.
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_session"
        && h.store.listDeliveries(runId).filter((d) => d.state === "delivered").length === 2,
      "round 2 never parked and delivered its own packet",
    );
    assert.equal(h.injected.length, 2, "one packet per parked round, typed into the pane");
    assert.equal(h.store.getBinding(bindingId)?.state, "active");

    // The second confirmed delivery re-armed the drain episode again, which is what makes the
    // loop a loop rather than a single extra round.
    assert.equal(
      guard(h.noteKey).wrapupAskedAt,
      null,
      "round 2's delivery must re-arm the drain guard for the next claim",
    );
  } finally {
    h.stop();
  }
});

test("an item-less session resumes prompted completion through a new natural work cycle", async () => {
  const h = await harness("prompted-cycle");
  try {
    // The case the drain re-arm structurally cannot serve: no work queue. Prompted
    // completion must resume only after the delivered repair creates and completes a
    // new lifecycle generation.
    const { runId } = await parkedAfterRoundOne(h);
    assert.equal(h.queues.getByKey(h.noteKey), null, "this fixture must have no work queue");

    const goal = "Ship the prompted feature";
    // Keyed by SESSION id - `upsertGoal` resolves the note key itself, exactly as the
    // `UserPromptSubmit` hook that normally writes this does.
    seedGoal(h.registry, h.sessionId, {
      prompt: goal,
      text: goal,
      objective: goal,
      focus: goal,
      relationship: "initial",
      rationale: "Initial objective",
      objectiveVersion: 1,
      promptRevision: 1,
      resolvedPromptRevision: 1,
      pendingPrompts: [],
      source: "heuristic",
    }, 5);
    h.head.sha = "head-2";
    h.registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: h.noteKey,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: `%${"prompted-cycle".length}` },
      ts: 6,
    });

    const claim = promptedCompletionClaim({
      noteKey: h.noteKey,
      workCycle: { logicalKey: h.noteKey, generation: 1 },
      intent: {
        objective: goal,
        objectiveVersion: 1,
        promptRevision: 1,
        episodeKey: "intent:1:1",
      },
      headSha: h.head.sha,
      transcriptAnchor: 100,
      summary: "complete",
    });
    const claimed = await h.manager.claimCompletion(h.sessionId, claim);
    assert.equal(claimed.claimed, true, "the prompted completion claim was refused");

    assert.equal(guard(h.noteKey).promptedConsumedGeneration, 1);
    // The generation and the REASON it was spent are one durable fact, written by the same
    // transaction that created the run. Routing this through the ordinary consume route
    // afterwards would split one atomic claim into two writes a crash could land between,
    // leaving a spent generation nobody can explain - the exact state the reported deadlock
    // was invisible in.
    assert.deepEqual(guard(h.noteKey).promptedDecision, {
      logicalKey: h.noteKey,
      generation: 1,
      episodeKey: "intent:1:1",
      outcome: "workflow_claimed",
      summary: "complete",
      gaps: [],
      decidedAt: guard(h.noteKey).promptedDecision!.decidedAt,
    });
    const roundTwo = h.store.latestSubmission(runId)!;
    assert.equal(roundTwo.round, 2);

    // Confirmed workflow delivery does not mutate the prompted guard. It is only proof
    // that a repair turn was requested; lifecycle observation is what arms the next claim.
    await waitFor(
      () => h.store.listDeliveries(runId).filter((d) => d.state === "delivered").length === 2,
      "round 2 never delivered its packet",
    );
    const rearmed = h.store.listEvents(runId)
      .filter((event) => event.kind === "foreman_completion_rearmed");
    assert.equal(rearmed.length, 0, "workflow delivery must not re-arm prompted completion");
    assert.equal(guard(h.noteKey).promptedConsumedGeneration, 1);
    assert.equal(h.queues.getByKey(h.noteKey)?.items.length ?? 0, 0, "no items were invented");

    // The session performs the delivered repair under unchanged intent. A fresh work
    // start/end advances generation 2 and is sufficient for a second completion claim.
    h.registry.applyHook({
      agent: "claude",
      event: "PreToolUse",
      sessionId: h.noteKey,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: `%${"prompted-cycle".length}` },
      toolName: "Edit",
      ts: 7,
    });
    h.registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: h.noteKey,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: `%${"prompted-cycle".length}` },
      ts: 8,
    });
    h.head.sha = "head-3";
    const next = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
      noteKey: h.noteKey,
      workCycle: { logicalKey: h.noteKey, generation: 2 },
      intent: {
        objective: goal,
        objectiveVersion: 1,
        promptRevision: 1,
        episodeKey: "intent:1:1",
      },
      headSha: h.head.sha,
      transcriptAnchor: 200,
      summary: "repair complete",
    }));
    assert.equal(next.claimed, true, "the naturally completed second generation was refused");
    assert.equal(guard(h.noteKey).promptedConsumedGeneration, 2);
    // A later generation REPLACES the current reason, atomically and in place. History
    // belongs to the episode ledger; this row is current projection only.
    assert.equal(guard(h.noteKey).promptedDecision?.generation, 2);
    assert.equal(guard(h.noteKey).promptedDecision?.summary, "repair complete");
    // A Workflow claim is not a direct-shipping handoff. Latching one here would disarm
    // every later repair round in this intent episode against an instruction Foreman
    // never typed - which is the mirror image of the loop the latch exists to close.
    assert.equal(
      guard(h.noteKey).promptedDirectHandoff,
      null,
      "a Foreman Complete claim must not latch the direct-PR handoff",
    );
    assert.equal(h.store.latestSubmission(runId)?.round, 3);
  } finally {
    h.stop();
  }
});

test("one confirmed delivery re-arms exactly one episode, never both", async () => {
  const h = await harness("one-episode");
  try {
    const { runId } = await parkedAfterRoundOne(h);

    // A session that has BOTH a drained queue and a spent prompted episode - the only shape in
    // which "exactly one" is a claim with teeth. Re-arming both would let one repair produce
    // two completion claims and therefore two rounds for one fix.
    const goal = "Ship it";
    h.registry.upsertGoal(h.sessionId, { prompt: goal, text: goal, source: "heuristic" }, 5);
    const queue = drainedQueue(h, "finish the feature");
    h.registry.setQueueWrapup(h.noteKey, { promptedGoal: goal });
    assert.equal(guard(h.noteKey).wrapupAskedAt, null, "the drain episode must start armed");
    assert.equal(guard(h.noteKey).promptedGoal, goal, "the prompted episode must start spent");

    h.head.sha = "head-2";
    const before = h.store.listDeliveries(runId).filter((d) => d.state === "delivered").length;
    const claimed = await h.manager.claimCompletion(
      h.sessionId,
      drainCompletionClaim(queue, h.head.sha, 100),
    );
    assert.equal(claimed.claimed, true, "the drain claim was refused");
    await waitFor(
      () => h.store.listDeliveries(runId).filter((d) => d.state === "delivered").length === before + 1,
      "round 2 never delivered its packet",
    );

    // Drain fired; prompted did not. Asserted BOTH ways, so a future change that re-armed the
    // pair would fail here rather than quietly doubling the rounds.
    const after = guard(h.noteKey);
    assert.equal(after.wrapupAskedAt, null, "the drain episode is the one that re-arms");
    assert.equal(after.promptedGoal, goal, "the prompted episode must be left exactly as it was");

    // One event, not two. Round 1's packet was delivered before this session had any wrap-up
    // state at all, so it re-armed nothing; round 2's had both episodes available and still
    // chose one. A build that re-armed the pair would record two events here for one delivery.
    const rearmed = h.store.listEvents(runId)
      .filter((event) => event.kind === "foreman_completion_rearmed");
    assert.equal(rearmed.length, 1, "one confirmed delivery re-arms one episode, no more");
    assert.equal(
      (rearmed[0]!.payload as { completionKind?: string }).completionKind,
      "drain",
      "the event must name the episode that actually re-armed",
    );
  } finally {
    h.stop();
  }
});

test("unchanged evidence nudges twice, then blocks, and a real change resets the count", async () => {
  const h = await harness("unchanged-cycle");
  try {
    const { runId } = await parkedAfterRoundOne(h);
    const goal = "Ship it";
    h.registry.upsertGoal(h.noteKey, { prompt: goal, text: goal, source: "heuristic" }, 5);

    /** Signal completion the way Foreman does, without touching `head.sha`. */
    const claimUnchanged = async (intent: string): Promise<void> => {
      const queue = drainedQueue(h, intent);
      const claimed = await h.manager.claimCompletion(
        h.sessionId,
        drainCompletionClaim(queue, h.head.sha, 100),
      );
      assert.equal(claimed.claimed, true, `the claim for ${intent} was refused`);
    };

    const nudges = () => h.store.listDeliveries(runId)
      .filter((d) => d.kind === "unchanged_evidence_nudge");

    // Refusal 1: the session signalled completion having changed nothing. The run parks rather
    // than blocking, and it is TOLD so - which is the whole fix. Before this, the guard was
    // already spent by the time capture refused and no later signal could ever arrive.
    await claimUnchanged("first pass");
    await waitFor(() => nudges().length === 1, "the first refusal never prepared a nudge");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
    assert.equal(h.store.getRun(runId)?.currentPhase, "unchanged_evidence");
    await waitFor(
      () => nudges()[0]?.state === "delivered",
      "the first nudge never reached the pane",
    );
    const packet = nudges()[0]!.payload;
    assert.match(packet, /reported complete, but nothing changed/);
    assert.match(packet, /Nudge 1 of 2/);
    assert.match(packet, /Exactly two responses are acceptable/);
    assert.match(packet, /Rename the misleading helper/, "the nudge must name what was asked for");

    // And the nudge's own confirmed delivery re-armed the episode, so the NEXT claim is
    // legitimate rather than needing the guard cleared by hand.
    assert.equal(guard(h.noteKey).wrapupAskedAt, null, "the nudge must re-arm one episode");

    // Refusal 2 is still a nudge, NOT a block. The bound is "blocks when the count exceeds
    // two", and reading it as "stop after the second" silently shortens the loop by a round.
    await claimUnchanged("second pass");
    await waitFor(() => nudges().length === 2, "the second refusal must nudge, not block");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
    assert.match(nudges()[1]!.payload, /Nudge 2 of 2/);

    // Refusal 3 blocks, visibly, for a human.
    await claimUnchanged("third pass");
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "unchanged_evidence_exhausted",
      "the third refusal never blocked the run",
    );
    assert.equal(h.store.getRun(runId)?.status, "blocked");
    assert.equal(nudges().length, 2, "an exhausted run must not prepare a third packet");
    assert.equal(
      h.store.listEvents(runId)
        .filter((event) => event.kind === "unchanged_evidence_exhausted").length,
      1,
      "the block must be on the event log, not only in the phase",
    );
  } finally {
    h.stop();
  }
});

test("a changed fingerprint resets the unchanged-evidence count", async () => {
  const h = await harness("unchanged-reset");
  try {
    const { runId } = await parkedAfterRoundOne(h);
    const nudges = () => h.store.listDeliveries(runId)
      .filter((d) => d.kind === "unchanged_evidence_nudge");
    const claim = async (intent: string): Promise<void> => {
      const queue = drainedQueue(h, intent);
      const claimed = await h.manager.claimCompletion(
        h.sessionId,
        drainCompletionClaim(queue, h.head.sha, 100),
      );
      assert.equal(claimed.claimed, true, `the claim for ${intent} was refused`);
    };

    // Two refusals, so the run is one away from the bound.
    await claim("first pass");
    await waitFor(() => nudges().length === 1, "the first refusal never nudged");
    await waitFor(() => nudges()[0]?.state === "delivered", "the first nudge never landed");
    await claim("second pass");
    await waitFor(() => nudges().length === 2, "the second refusal never nudged");
    await waitFor(() => nudges()[1]?.state === "delivered", "the second nudge never landed");

    // Now the session actually changes something. That capture succeeds, which is the honest
    // reset: the counter is derived from refusals since the last `submission_captured`.
    h.head.sha = "head-2";
    await claim("real repair");
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "persona_feedback",
      "the changed round never captured",
    );
    assert.equal(nudges().length, 2, "a captured round must not nudge");

    // A refusal AFTER the reset is refusal one again, not the third strike, so the run gets a
    // nudge rather than the block it would have hit had the counter carried over.
    await claim("regressed pass");
    await waitFor(() => nudges().length === 3, "the counter did not reset on a changed capture");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
    assert.notEqual(h.store.getRun(runId)?.currentPhase, "unchanged_evidence_exhausted");
    assert.match(nudges()[2]!.payload, /Nudge 1 of 2/);
  } finally {
    h.stop();
  }
});

/**
 * The same loop, triggered by a command instead of a model.
 *
 * Deliberately in THIS file rather than a new one. The point of the check gate landing is not
 * that checks got their own repair path - it is that they got the existing one, so a failing
 * build reaches a session exactly the way a failing reviewer does. A forked test would have
 * proved a second implementation exists, which is the outcome to avoid.
 *
 * And it is a real command: a real process, a real non-zero exit, and its own stderr quoted
 * back in the packet. Before the executor was wired, this gate recorded "Not run" and PASSED,
 * so round 1 would never have parked at all and there would have been no cycle to drive.
 */
test("a failing check drives the same repair cycle, and round 2 runs it again and passes", {
  skip: !checkRuntimeSupport().supported,
}, async () => {
  writeFileSync(marker, "broken\n");
  const h = await harness("check-cycle", { gate: "check" });
  try {
    const { runId } = await parkedAfterRoundOne(h);
    const roundOne = h.store.latestSubmission(runId)!;
    const gateOne = h.store.listAttempts(roundOne.id).find((a) => a.nodeId === "gate")!;

    // The gate RAN, and failed on its own exit code rather than on anybody's opinion.
    const outcomeOne = gateOne.output as { status: string; exitCode: number | null };
    assert.equal(outcomeOne.status, "failed");
    assert.equal(outcomeOne.exitCode, 2);
    assert.equal((gateOne.verdict as { verdict: string }).verdict, "fail");
    // And the command's own output is what the session was given to work from.
    assert.match(JSON.stringify(gateOne.verdict), /TS2345/);
    assert.equal(h.injected.length, 1, "the failing check must type exactly one packet");
    assert.match(h.injected[0]!, /TS2345/, "the packet did not carry the command's output");

    // The session did the repair: the commit moved, and the command's answer moved with it.
    writeFileSync(marker, "fixed\n");
    h.head.sha = "head-2";

    const queue = drainedQueue(h, "fix the failing check");
    const claimed = await h.manager.claimCompletion(
      h.sessionId,
      drainCompletionClaim(queue, h.head.sha, 100),
    );
    assert.equal(claimed.claimed, true, "the drain completion claim was refused");

    // Round 2 re-ran the check against the repaired state and it passed, so the run finished
    // instead of parking for a third round.
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "round 2 never completed after the check was repaired",
    );
    const roundTwo = h.store.latestSubmission(runId)!;
    assert.equal(roundTwo.round, 2);
    assert.notEqual(roundTwo.id, roundOne.id);
    const gateTwo = h.store.listAttempts(roundTwo.id).find((a) => a.nodeId === "gate")!;
    const outcomeTwo = gateTwo.output as { status: string; exitCode: number | null };
    assert.equal(outcomeTwo.status, "passed");
    assert.equal(outcomeTwo.exitCode, 0);
    assert.equal(h.injected.length, 1, "a passing round must not type a repair packet");
  } finally {
    h.stop();
  }
});
