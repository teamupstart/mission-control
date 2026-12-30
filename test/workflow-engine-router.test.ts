import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import type { PlanPublicationContext } from "../src/shared/plan-publication.ts";
import type { WorkflowGateStanding } from "../src/shared/shipping.ts";
import type {
  WorkflowBinding,
  WorkflowBindingSummary,
  WorkflowCompletionClaimResult,
  WorkflowRunRepeatOffender,
  WorkflowRunSummary,
} from "../src/shared/workflow.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type {
  WorkflowEnginePort,
  WorkflowFacts,
  WorkflowOwnership,
  WorkflowRuntimeMutation,
} from "../src/server/workflow-engines/port.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-engine-router-");
process.env.MISSION_HOME = home;

const { closeDb, openDb, workflowOwnerEngine } = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { V1WorkflowEngineAdapter } = await import("../src/server/workflow-engines/v1-adapter.ts");
const { WorkflowEngineRouter } = await import("../src/server/workflow-engines/router.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { RELAYED_GOAL_FLAG } = await import("../src/shared/feature-flag-registry.ts");
const { amendmentDeliveryCurrent, proposeGoalAmendment } = await import(
  "../src/server/goal/relayed-amendment.ts"
);
const { localPlanAuthorityContext } = await import("../src/server/plans/publication.ts");
const { seedGoal } = await import("./helpers/goal-seed.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function discovered(id: string, agentSessionId: string, cwd: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: `work-${id}`,
    nameSource: "process",
    cwd,
    gitBranch: "feature",
    gitRoot: cwd,
    repoRoot: cwd,
    pid: 2000 + id.length,
    tty: `ttys-${id}`,
    terminals: [],
    startedAt: 1,
    agentSessionId,
  } as DiscoveredSession;
}

function seedWorkflowRow(id: string, versionId: string, engine: "v1" | "v2"): void {
  const db = openDb();
  const graph = JSON.stringify({
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "e-end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  });
  const defaults = JSON.stringify({
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
  });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, engine, copied_from, name, normalized_name, description, draft_graph_json,
       completion_policy_json, binding_defaults_json, draft_revision, current_version_id,
       archived_at, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, '', ?, '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(id, engine, `Workflow ${id}`, `workflow ${id}`, graph, defaults, versionId);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(versionId, id, graph, defaults);
}

interface FakeV2State {
  facts: Map<string, WorkflowFacts>;
  bindings: Map<string, { binding: WorkflowBinding; workflowId: string; workflowName: string }>;
  runs: Map<string, WorkflowRunSummary>;
  mergeGates: Map<string, WorkflowGateStanding>;
  submitted: { sessionId: string; submittedAt: number }[];
  offenders: WorkflowRunRepeatOffender[];
  calls: string[];
  resetBlocker: string | null;
  planOwner: PlanPublicationContext;
}

function createFakeV2Port(registry: InstanceType<typeof Registry>): {
  port: WorkflowEnginePort;
  state: FakeV2State;
} {
  const state: FakeV2State = {
    facts: new Map(),
    bindings: new Map(),
    runs: new Map(),
    mergeGates: new Map(),
    submitted: [],
    offenders: [],
    calls: [],
    resetBlocker: null,
    planOwner: { owner: "skill" },
  };

  const toSummary = (entry: { binding: WorkflowBinding; workflowId: string; workflowName: string }): WorkflowBindingSummary => ({
    id: entry.binding.id,
    workflowId: entry.workflowId,
    workflowName: entry.workflowName,
    workflowVersionId: entry.binding.workflowVersionId,
    workflowVersion: 1,
    noteKey: entry.binding.noteKey,
    sessionId: entry.binding.sessionId,
    repoRoot: entry.binding.repoRoot,
    triggerMode: entry.binding.triggerMode,
    deliveryMode: entry.binding.deliveryMode,
    state: entry.binding.state,
    updatedAt: entry.binding.updatedAt,
  });

  const port: WorkflowEnginePort = {
    engine: "v2",
    start() { state.calls.push("start"); },
    async stop() { state.calls.push("stop"); },
    hasInFlightWork: () => false,

    facts(workflowId) {
      return state.facts.get(workflowId) ?? null;
    },
    launchBlock(workflowId) {
      state.calls.push(`launchBlock:${workflowId}`);
      if (!state.facts.has(workflowId)) {
        return { message: `V2 workflow ${workflowId} not found` };
      }
      return null;
    },

    bind(input): WorkflowRuntimeMutation<WorkflowBinding> {
      state.calls.push(`bind:${input.workflowVersionId}`);
      const match = [...state.facts.entries()].find(([, f]) => f.versionId === input.workflowVersionId);
      if (!match) {
        return { ok: false, reason: "not_found", message: "V2 workflow version not found" };
      }
      const [workflowId, facts] = match;
      const session = registry.getSession(input.sessionId);
      if (!session) {
        return { ok: false, reason: "session_unavailable", message: "Session unavailable" };
      }
      const noteKey = noteKeyFor(session);
      const binding: WorkflowBinding = {
        id: `v2-bind-${randomUUID()}`,
        workflowVersionId: input.workflowVersionId,
        noteKey,
        sessionId: session.id,
        sessionAgent: session.agent,
        sessionName: session.name,
        sessionCwd: session.cwd,
        sessionRepoRoot: session.repoRoot,
        repoRoot: "",
        triggerMode: input.triggerMode ?? "manual",
        deliveryMode: input.deliveryMode ?? "preview",
        maxRepairRounds: input.maxRepairRounds ?? 3,
        state: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.bindings.set(binding.id, { binding, workflowId, workflowName: facts.name });
      return { ok: true, value: binding };
    },
    updateBinding(id, input): WorkflowRuntimeMutation<WorkflowBinding> {
      state.calls.push(`updateBinding:${id}`);
      const current = state.bindings.get(id);
      if (!current) return { ok: false, reason: "not_found", message: "Not found" };
      const updated: WorkflowBinding = {
        ...current.binding,
        triggerMode: input.triggerMode ?? current.binding.triggerMode,
        deliveryMode: input.deliveryMode ?? current.binding.deliveryMode,
        maxRepairRounds: input.maxRepairRounds ?? current.binding.maxRepairRounds,
        state: input.state ?? current.binding.state,
        updatedAt: Date.now(),
      };
      state.bindings.set(id, { ...current, binding: updated });
      return { ok: true, value: updated };
    },
    unbind(id): WorkflowRuntimeMutation<WorkflowBinding> {
      state.calls.push(`unbind:${id}`);
      const current = state.bindings.get(id);
      if (!current) return { ok: false, reason: "not_found", message: "Not found" };
      const archived: WorkflowBinding = { ...current.binding, state: "archived", updatedAt: Date.now() };
      state.bindings.delete(id);
      return { ok: true, value: archived };
    },
    bindings: () => [...state.bindings.values()].map((entry) => entry.binding),
    bindingSummaries: () => [...state.bindings.values()].map(toSummary),
    checkout: (bindingId) => state.bindings.get(bindingId)?.binding.sessionCwd ?? null,

    ownership(noteKey): WorkflowOwnership | null {
      const entry = [...state.bindings.values()].find(
        (e) => e.binding.noteKey === noteKey && e.binding.state !== "archived",
      );
      if (!entry) return null;
      return {
        engine: "v2",
        bindingId: entry.binding.id,
        workflowId: entry.workflowId,
        workflowVersionId: entry.binding.workflowVersionId,
        triggerMode: entry.binding.triggerMode,
        state: entry.binding.state as "active" | "paused" | "orphaned",
        acceptsEvidence: false,
        ownSkillIds: [],
      };
    },
    planOwner(): PlanPublicationContext {
      state.calls.push("planOwner");
      return state.planOwner;
    },
    assignmentBlock(workflowId, session) {
      const owner = port.ownership(noteKeyFor(session));
      if (!owner || owner.state !== "active") return null;
      if (workflowId !== owner.workflowId) return "V2 binding already active";
      return null;
    },
    async claimCompletion(sessionId): Promise<WorkflowCompletionClaimResult> {
      state.calls.push(`claimCompletion:${sessionId}`);
      return {
        claimed: true,
        runId: `v2-claim-${sessionId}`,
        submissionId: null,
        state: "started",
      };
    },
    async stageEvidence(sessionId) {
      state.calls.push(`stageEvidence:${sessionId}`);
      return {
        generation: 1,
        images: [],
        artifacts: [],
      };
    },
    async registeredEvidence(sessionId) {
      state.calls.push(`registeredEvidence:${sessionId}`);
      return null;
    },
    ownsLastPrompt(prompt) {
      state.calls.push(`ownsLastPrompt:${prompt.runId}`);
      return state.runs.has(prompt.runId);
    },
    reset(noteKey, mode) {
      state.calls.push(`reset:${mode}:${noteKey}`);
      if (mode === "check") return state.resetBlocker;
      for (const [id, e] of state.bindings) {
        if (e.binding.noteKey === noteKey) state.bindings.delete(id);
      }
      return null;
    },
    move: {
      pinned(noteKey) {
        return [...state.bindings.values()]
          .filter((e) => e.binding.noteKey === noteKey && e.binding.state !== "archived")
          .map((e) => ({
            engine: "v2" as const,
            bindingId: e.binding.id,
            revision: String(e.binding.updatedAt),
            sessionId: e.binding.sessionId,
          }));
      },
      unchanged(noteKey, pinned) {
        const current = port.move.pinned(noteKey);
        return JSON.stringify(current) === JSON.stringify(pinned);
      },
      messageInFlight: () => false,
      beforeMove: async () => {},
      move(from, to) {
        for (const [id, e] of state.bindings) {
          if (e.binding.noteKey === from.noteKey) {
            state.bindings.set(id, {
              ...e,
              binding: { ...e.binding, noteKey: noteKeyFor(to), sessionId: to.id, sessionCwd: to.cwd },
            });
          }
        }
        return () => {};
      },
      abandon() {},
    },
    pullRequests: {
      async read(session, input) {
        state.calls.push(`pr.read:${session.id}`);
        return {
          repoSlot: input.repoSlot,
          workflow: true,
          writing: {
            version: 1,
            source: "shipped",
            digest: "d".repeat(64),
            markdown: "V2 PR guidance",
          },
        };
      },
      createProblem(session) {
        state.calls.push(`pr.createProblem:${session.id}`);
        return null;
      },
      async editProblem(session) {
        state.calls.push(`pr.editProblem:${session.id}`);
        return null;
      },
    },

    runs(filter) {
      return [...state.runs.values()].filter((r) => {
        if (!filter) return true;
        if (filter.noteKey && filter.sessionId) {
          return r.noteKey === filter.noteKey || r.sessionId === filter.sessionId;
        }
        if (filter.noteKey) return r.noteKey === filter.noteKey;
        if (filter.sessionId) return r.sessionId === filter.sessionId;
        return true;
      });
    },
    submittedSessions: () => state.submitted,
    repeatOffenders: () => state.offenders,
    cancel(runId): WorkflowRuntimeMutation<WorkflowRunSummary> {
      state.calls.push(`cancel:${runId}`);
      const run = state.runs.get(runId);
      if (!run) return { ok: false, reason: "not_found", message: "V2 run not found" };
      const cancelled: WorkflowRunSummary = { ...run, status: "cancelled" };
      state.runs.set(runId, cancelled);
      return { ok: true, value: cancelled };
    },
    async mergeGate(prKey) {
      return state.mergeGates.get(prKey) ?? "none";
    },
  };

  return { port, state };
}

test("router routes workflow, binding and run ids to their owning engine and joins lists", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore();
  const v1Manager = new WorkflowManager(registry, store);
  const v1 = new V1WorkflowEngineAdapter(v1Manager);
  const { port: v2, state: v2State } = createFakeV2Port(registry);
  const router = new WorkflowEngineRouter(v1, v2, registry);

  try {
    const w1 = `w1-${suffix}`;
    const v1Ver = `v1-${suffix}`;
    const w2 = `w2-${suffix}`;
    const v2Ver = `v2-${suffix}`;
    seedWorkflowRow(w1, v1Ver, "v1");
    seedWorkflowRow(w2, v2Ver, "v2");
    v2State.facts.set(w2, {
      engine: "v2",
      name: `Workflow ${w2}`,
      versionId: v2Ver,
      archived: false,
      acceptsEvidence: false,
      opensPullRequest: false,
      needsLiveDelivery: false,
    });

    const s1Id = `s1-${suffix}`;
    const s2Id = `s2-${suffix}`;
    const s1Cwd = `/repo/s1-${suffix}`;
    const s2Cwd = `/repo/s2-${suffix}`;
    registry.applyDiscovery([
      discovered(s1Id, `n1-${suffix}`, s1Cwd),
      discovered(s2Id, `n2-${suffix}`, s2Cwd),
    ]);

    // Workflow id routing
    assert.equal(router.facts(w1)?.engine, "v1");
    assert.equal(router.facts(w2)?.engine, "v2");
    assert.equal(router.launchBlock(w2), null);
    assert.ok(v2State.calls.includes(`launchBlock:${w2}`));

    // Bindings routed by workflow version's engine
    const b1 = router.bind({ sessionId: s1Id, workflowVersionId: v1Ver });
    assert.equal(b1.ok, true);
    const b2 = router.bind({ sessionId: s2Id, workflowVersionId: v2Ver });
    assert.equal(b2.ok, true);

    assert.equal(router.checkout(b1.value.id), s1Cwd);
    assert.equal(router.checkout(b2.value.id), s2Cwd);

    // Joined binding lists
    assert.deepEqual(
      new Set(router.bindings().map((b) => b.id)),
      new Set([b1.value.id, b2.value.id]),
    );
    assert.deepEqual(
      new Set(router.bindingSummaries().map((b) => b.id)),
      new Set([b1.value.id, b2.value.id]),
    );

    // Binding updates route by binding id
    assert.equal(router.updateBinding(b2.value.id, { state: "paused" }).ok, true);
    assert.ok(v2State.calls.includes(`updateBinding:${b2.value.id}`));

    // Seed one V1 run and one V2 run
    const v1RunId = `r1-${suffix}`;
    const v2RunId = `r2-${suffix}`;
    const v1Binding = store.getBinding(b1.value.id)!;
    store.createInitialSubmission(
      {
        id: v1RunId,
        binding: v1Binding,
        intent: FIXTURE_RUN_INTENT,
        triggerSource: "manual",
        triggerKey: `trig-${v1RunId}`,
        now: 100,
      },
      {
        id: `sub-${v1RunId}`,
        triggerSource: "manual",
        triggerKey: `trig-${v1RunId}`,
        context: {},
        evidence: {},
        now: 100,
      },
    );
    store.setSubmissionState(`sub-${v1RunId}`, "completed", 101);
    store.setRunState(v1RunId, "blocked", "delivery_refused", null, 101);

    v2State.runs.set(v2RunId, {
      id: v2RunId,
      bindingId: b2.value.id,
      workflowId: w2,
      workflowName: `Workflow ${w2}`,
      workflowVersion: 1,
      noteKey: `n2-${suffix}`,
      sessionId: s2Id,
      repoRoot: "",
      status: "running",
      phase: "running",
      round: 1,
      maxRepairRounds: 3,
      activePersonaNames: [],
      failedPersonaCount: 0,
      bypassedPersonaReview: false,
      gate: "none",
      gatePrNumber: null,
      gateHeadShort: null,
      reviewPosture: null,
      startedAt: 200,
      updatedAt: 200,
      deliveryMode: "preview",
    });
    v2State.submitted.push({ sessionId: s2Id, submittedAt: 201 });
    v2State.offenders.push({
      runId: v2RunId,
      workflowName: `Workflow ${w2}`,
      sessionId: s2Id,
      nodeId: "step-1",
      personaName: "Reviewer",
      rounds: 2,
      round: 2,
      maxRepairRounds: 3,
    });

    // Joined run lists, submittedSessions, repeatOffenders
    const allRunIds = new Set(router.runs().map((r) => r.id));
    assert.ok(allRunIds.has(v1RunId));
    assert.ok(allRunIds.has(v2RunId));
    assert.ok(router.submittedSessions().some((s) => s.sessionId === s2Id));
    assert.ok(router.repeatOffenders().some((o) => o.runId === v2RunId));

    // Run id routing for cancel and ownsLastPrompt
    assert.equal(
      router.ownsLastPrompt({
        runId: v2RunId,
        sessionId: s2Id,
        episodeId: "ep-v2",
        promptedAt: 205,
        promptRevision: 1,
      }),
      true,
    );
    assert.equal(router.cancel(v2RunId, "req-v2").ok, true);
    assert.ok(v2State.calls.includes(`cancel:${v2RunId}`));
    assert.equal(router.cancel(v1RunId, "req-v1").ok, true);
    assert.equal(store.getRun(v1RunId)?.status, "cancelled");

    // Unbind routes by binding id
    assert.equal(router.unbind(b2.value.id).ok, true);
    assert.ok(v2State.calls.includes(`unbind:${b2.value.id}`));
  } finally {
    await router.stop();
  }
});

test("router mergeGate holds merge when either engine returns pending or spent (pending wins)", async () => {
  const registry = new Registry();
  const { port: fakeV1, state: v1State } = createFakeV2Port(registry);
  const { port: fakeV2, state: v2State } = createFakeV2Port(registry);
  const v1Port: WorkflowEnginePort = { ...fakeV1, engine: "v1" };
  const router = new WorkflowEngineRouter(v1Port, fakeV2, registry);

  const pr = "https://github.com/example/repo/pull/7";
  assert.equal(await router.mergeGate(pr), "none");

  v2State.mergeGates.set(pr, "spent");
  assert.equal(await router.mergeGate(pr), "spent");

  v1State.mergeGates.set(pr, "pending");
  assert.equal(await router.mergeGate(pr), "pending");

  v1State.mergeGates.set(pr, "none");
  v2State.mergeGates.set(pr, "pending");
  assert.equal(await router.mergeGate(pr), "pending");
});

test("claimCompletion routes to V2 when a task names a V2 workflow even before anything is bound", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore();
  const v1Manager = new WorkflowManager(registry, store);
  const v1 = new V1WorkflowEngineAdapter(v1Manager);
  const { port: v2, state: v2State } = createFakeV2Port(registry);
  const router = new WorkflowEngineRouter(v1, v2, registry);

  try {
    const w2 = `w2-unbound-${suffix}`;
    const v2Ver = `v2-unbound-${suffix}`;
    seedWorkflowRow(w2, v2Ver, "v2");
    v2State.facts.set(w2, {
      engine: "v2",
      name: "Unbound V2 Workflow",
      versionId: v2Ver,
      archived: false,
      acceptsEvidence: false,
      opensPullRequest: false,
      needsLiveDelivery: false,
    });

    const sessionId = `s-unbound-${suffix}`;
    const cwd = `/repo/unbound-${suffix}`;
    registry.applyDiscovery([discovered(sessionId, `n-unbound-${suffix}`, cwd)]);
    const task = mkTask({
      id: `task-unbound-${suffix}`,
      sessionId,
      status: "running",
      worktreePath: cwd,
      workflowId: w2,
    });
    registry.upsertTask(task);

    assert.equal(router.ownership(`n-unbound-${suffix}`), null, "nothing is bound yet");
    const claim = await router.claimCompletion(sessionId, {
      completionKind: "prompted",
      marker: "a".repeat(64),
      expectedWorkCycle: null,
      summary: "Done",
      evidenceFingerprint: "b".repeat(64),
      expectedIntent: null,
    });
    assert.equal(claim.claimed, true);
    if (claim.claimed) {
      assert.equal(claim.runId, `v2-claim-${sessionId}`);
      assert.equal(claim.state, "started");
    }
    assert.ok(v2State.calls.includes(`claimCompletion:${sessionId}`));
  } finally {
    await router.stop();
  }
});

test("V1 ignores a task naming a V2 workflow and no session can acquire two owners", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore();
  const v1Manager = new WorkflowManager(registry, store);
  const v1 = new V1WorkflowEngineAdapter(v1Manager);
  const { port: v2, state: v2State } = createFakeV2Port(registry);
  const router = new WorkflowEngineRouter(v1, v2, registry);

  try {
    const w1 = `w1-own-${suffix}`;
    const v1Ver = `v1-own-${suffix}`;
    const w2 = `w2-own-${suffix}`;
    const v2Ver = `v2-own-${suffix}`;
    seedWorkflowRow(w1, v1Ver, "v1");
    seedWorkflowRow(w2, v2Ver, "v2");
    v2State.facts.set(w2, {
      engine: "v2",
      name: "V2 Owned Workflow",
      versionId: v2Ver,
      archived: false,
      acceptsEvidence: false,
      opensPullRequest: false,
      needsLiveDelivery: false,
    });

    const sV2Task = `s-v2task-${suffix}`;
    const sV2Owned = `s-v2owned-${suffix}`;
    const sV1Owned = `s-v1owned-${suffix}`;
    registry.applyDiscovery([
      discovered(sV2Task, `n-v2task-${suffix}`, `/repo/v2task-${suffix}`),
      discovered(sV2Owned, `n-v2owned-${suffix}`, `/repo/v2owned-${suffix}`),
      discovered(sV1Owned, `n-v1owned-${suffix}`, `/repo/v1owned-${suffix}`),
    ]);

    // 1. V1 bindDispatchedTaskWorkflow leaves a task naming a V2 workflow alone.
    const v2Task = mkTask({
      id: `task-v2-${suffix}`,
      sessionId: sV2Task,
      status: "running",
      worktreePath: `/repo/v2task-${suffix}`,
      workflowId: w2,
    });
    registry.upsertTask(v2Task);
    v1Manager.reconcileDispatchedTaskWorkflows();
    assert.equal(v1.ownership(`n-v2task-${suffix}`), null, "V1 must not bind a V2 workflow");

    // 2. V1 createBinding refuses a V2 workflow version directly.
    const directV1 = v1Manager.createBinding({
      sessionId: sV2Task,
      workflowVersionId: v2Ver,
    });
    assert.equal(directV1.ok, false);
    assert.equal(directV1.reason, "unsupported_mode");

    // 3. When V2 owns a conversation, neither router nor V1 can bind V1 onto it.
    const boundV2 = router.bind({ sessionId: sV2Owned, workflowVersionId: v2Ver });
    assert.equal(boundV2.ok, true);
    const conflictViaRouter = router.bind({ sessionId: sV2Owned, workflowVersionId: v1Ver });
    assert.equal(conflictViaRouter.ok, false);
    assert.equal(conflictViaRouter.reason, "conflict");

    const conflictDirectV1 = v1Manager.createBinding({
      sessionId: sV2Owned,
      workflowVersionId: v1Ver,
    });
    assert.equal(conflictDirectV1.ok, false);
    assert.equal(conflictDirectV1.reason, "conflict");

    const v1TaskOnV2Session = mkTask({
      id: `task-v1-on-v2-${suffix}`,
      sessionId: sV2Owned,
      status: "running",
      worktreePath: `/repo/v2owned-${suffix}`,
      workflowId: w1,
    });
    registry.upsertTask(v1TaskOnV2Session);
    v1Manager.reconcileDispatchedTaskWorkflows();
    assert.equal(v1.ownership(`n-v2owned-${suffix}`), null);

    // 4. When V1 owns a conversation, router refuses binding V2 onto it and blocks cross-engine assignment.
    const boundV1 = router.bind({ sessionId: sV1Owned, workflowVersionId: v1Ver });
    assert.equal(boundV1.ok, true);
    const conflictV2 = router.bind({ sessionId: sV1Owned, workflowVersionId: v2Ver });
    assert.equal(conflictV2.ok, false);
    assert.equal(conflictV2.reason, "conflict");
    assert.ok(router.assignmentBlock(w2, registry.getSession(sV1Owned)!));
  } finally {
    await router.stop();
  }
});

test("Registry keeps workflow runs, bindings and reset hooks isolated per engine", () => {
  const registry = new Registry();
  const baseRun = (id: string): WorkflowRunSummary => ({
    id,
    bindingId: `b-${id}`,
    workflowId: `w-${id}`,
    workflowName: `W ${id}`,
    workflowVersion: 1,
    noteKey: `n-${id}`,
    sessionId: `s-${id}`,
    repoRoot: "",
    status: "running",
    phase: "running",
    round: 1,
    maxRepairRounds: 3,
    activePersonaNames: [],
    failedPersonaCount: 0,
    bypassedPersonaReview: false,
    gate: "none",
    gatePrNumber: null,
    gateHeadShort: null,
    reviewPosture: null,
    startedAt: 1,
    updatedAt: 1,
    deliveryMode: "preview",
  });
  const baseBinding = (id: string): WorkflowBindingSummary => ({
    id,
    workflowId: `w-${id}`,
    workflowName: `W ${id}`,
    workflowVersionId: `v-${id}`,
    workflowVersion: 1,
    noteKey: `n-${id}`,
    sessionId: `s-${id}`,
    repoRoot: "",
    triggerMode: "manual",
    deliveryMode: "preview",
    state: "active",
    updatedAt: 1,
  });

  registry.initializeWorkflowRuns("v1", [baseRun("r-v1")]);
  registry.initializeWorkflowRuns("v2", [baseRun("r-v2")]);
  assert.deepEqual(
    new Set(registry.workflowRunSummaries().map((r) => r.id)),
    new Set(["r-v1", "r-v2"]),
  );

  // Replacing V2's list leaves V1's rows intact.
  registry.initializeWorkflowRuns("v2", []);
  assert.deepEqual(registry.workflowRunSummaries().map((r) => r.id), ["r-v1"]);

  registry.initializeWorkflowBindings("v1", [baseBinding("b-v1")]);
  registry.initializeWorkflowBindings("v2", [baseBinding("b-v2")]);
  assert.deepEqual(
    new Set(registry.snapshot().workflowBindingSummaries.map((b) => b.id)),
    new Set(["b-v1", "b-v2"]),
  );
  registry.initializeWorkflowBindings("v1", []);
  assert.deepEqual(
    registry.snapshot().workflowBindingSummaries.map((b) => b.id),
    ["b-v2"],
  );

  // Reset hooks run per engine and the first refusal wins.
  const calls: string[] = [];
  registry.registerWorkflowReset(
    "v1",
    (noteKey) => { calls.push(`v1:cleanup:${noteKey}`); },
    (noteKey) => {
      calls.push(`v1:check:${noteKey}`);
      return null;
    },
  );
  registry.registerWorkflowReset(
    "v2",
    (noteKey) => { calls.push(`v2:cleanup:${noteKey}`); },
    (noteKey) => {
      calls.push(`v2:check:${noteKey}`);
      return "V2 run in flight";
    },
  );
  assert.equal(registry.workflowResetBlocker("note-1"), "V2 run in flight");
  assert.deepEqual(calls, ["v1:check:note-1", "v2:check:note-1"]);
  registry.clearWorkflowState("note-1");
  assert.deepEqual(calls, [
    "v1:check:note-1",
    "v2:check:note-1",
    "v1:cleanup:note-1",
    "v2:cleanup:note-1",
  ]);
});

test("relayed Goal amendment gate handles owner=v1, non-v1 owner via shared views, and no owner", (t) => {
  applyFeatureFlagIntent({ kind: "flag", id: RELAYED_GOAL_FLAG, enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: RELAYED_GOAL_FLAG, enabled: false }));

  const suffix = randomUUID();
  const db = openDb();
  const registry = new Registry();
  const store = new WorkflowStore(db);

  const senderId = `sender-${suffix}`;
  const v1SessionId = `s-goal-v1-${suffix}`;
  const v2SessionId = `s-goal-v2-${suffix}`;
  const noneSessionId = `s-goal-none-${suffix}`;
  const v1Note = `n-goal-v1-${suffix}`;
  const v2Note = `n-goal-v2-${suffix}`;
  const noneNote = `n-goal-none-${suffix}`;

  registry.applyDiscovery([
    discovered(senderId, `n-sender-${suffix}`, `/repo/sender-${suffix}`),
    discovered(v1SessionId, v1Note, `/repo/goal-v1-${suffix}`),
    discovered(v2SessionId, v2Note, `/repo/goal-v2-${suffix}`),
    discovered(noneSessionId, noneNote, `/repo/goal-none-${suffix}`),
  ]);

  const setupTarget = (sessionId: string, cwd: string) => {
    registry.upsertTask(
      mkTask({
        id: `task-${sessionId}`,
        kind: "ship",
        status: "running",
        sessionId,
        repoRoot: cwd,
        worktreePath: cwd,
      }),
    );
    seedGoal(registry, sessionId, {
      objective: "Ship the parser with strict mode.",
      prompt: "Ship the parser with strict mode.",
      promptRevision: 1,
      objectiveVersion: 1,
      resolvedPromptRevision: 1,
      relationship: "initial",
    });
    return registry.getSession(sessionId)!;
  };

  const v1Target = setupTarget(v1SessionId, `/repo/goal-v1-${suffix}`);
  const v2Target = setupTarget(v2SessionId, `/repo/goal-v2-${suffix}`);
  const noneTarget = setupTarget(noneSessionId, `/repo/goal-none-${suffix}`);

  // Case 1: owner = v1 (allowed before open run, captures V1 binding id, blocked once open run exists).
  const w1 = `w-goal-v1-${suffix}`;
  const v1Ver = `v-goal-v1-${suffix}`;
  seedWorkflowRow(w1, v1Ver, "v1");
  const v1Binding = store.insertBinding({
    id: `b-goal-v1-${suffix}`,
    workflowVersionId: v1Ver,
    noteKey: v1Note,
    sessionId: v1SessionId,
    sessionAgent: "claude",
    sessionName: v1Target.name,
    sessionCwd: v1Target.cwd,
    sessionRepoRoot: v1Target.repoRoot,
    repoRoot: "",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 3,
    now: 100,
  });
  assert.equal(workflowOwnerEngine(v1Note), "v1");

  const v1Before = proposeGoalAmendment(registry, v1Target, senderId, "Use lenient mode.", {
    replaces: "strict",
    replacement: "lenient",
  });
  assert.ok(typeof v1Before !== "string", String(v1Before));
  assert.deepEqual(v1Before.proposal.workflowBindingIds, [v1Binding.id]);
  assert.equal(amendmentDeliveryCurrent(registry, v1Before), true);

  store.createInitialSubmission(
    {
      id: `run-goal-v1-${suffix}`,
      binding: v1Binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: `trig-goal-v1-${suffix}`,
      now: 110,
    },
    {
      id: `sub-goal-v1-${suffix}`,
      triggerSource: "manual",
      triggerKey: `trig-goal-v1-${suffix}`,
      context: {},
      evidence: {},
      now: 110,
    },
  );
  assert.equal(
    proposeGoalAmendment(registry, v1Target, senderId, "Use lenient mode.", {
      replaces: "strict",
      replacement: "lenient",
    }),
    "The bound workflow has already started.",
  );
  assert.equal(amendmentDeliveryCurrent(registry, v1Before), false);

  // Case 2: non-v1 owner (v2) exposed through workflow_owners & workflow_open_runs views.
  const origOwnersSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'workflow_owners'").get() as { sql: string }
  ).sql;
  const origOpenRunsSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'workflow_open_runs'").get() as { sql: string }
  ).sql;
  t.after(() => {
    db.exec(`
      DROP VIEW IF EXISTS workflow_owners;
      DROP VIEW IF EXISTS workflow_open_runs;
      DROP TABLE IF EXISTS test_v2_goal_owners;
      DROP TABLE IF EXISTS test_v2_goal_open_runs;
      ${origOwnersSql};
      ${origOpenRunsSql};
    `);
  });

  db.exec(`
    CREATE TABLE test_v2_goal_owners (
      engine TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      workflow_version_id TEXT NOT NULL,
      note_key TEXT NOT NULL,
      session_id TEXT,
      session_cwd TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      trigger_mode TEXT NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE test_v2_goal_open_runs (
      engine TEXT NOT NULL,
      run_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      note_key TEXT NOT NULL,
      session_id TEXT,
      session_cwd TEXT NOT NULL,
      repo_root TEXT NOT NULL
    );
    DROP VIEW workflow_owners;
    CREATE VIEW workflow_owners AS
      SELECT 'v1' AS engine, id AS binding_id, workflow_version_id, note_key, session_id, session_cwd, repo_root, trigger_mode, state
        FROM workflow_bindings WHERE state <> 'archived'
      UNION ALL
      SELECT engine, binding_id, workflow_version_id, note_key, session_id, session_cwd, repo_root, trigger_mode, state
        FROM test_v2_goal_owners WHERE state <> 'archived';
    DROP VIEW workflow_open_runs;
    CREATE VIEW workflow_open_runs AS
      SELECT 'v1' AS engine, r.id AS run_id, r.binding_id, b.note_key, b.session_id, b.session_cwd, b.repo_root
        FROM workflow_runs r JOIN workflow_bindings b ON b.id = r.binding_id
       WHERE r.status NOT IN ('completed', 'failed', 'cancelled')
      UNION ALL
      SELECT engine, run_id, binding_id, note_key, session_id, session_cwd, repo_root
        FROM test_v2_goal_open_runs;
  `);

  const v2BindingId = `v2-bind-goal-${suffix}`;
  db.prepare(
    `INSERT INTO test_v2_goal_owners VALUES ('v2', ?, 'v2-ver-1', ?, ?, ?, '', 'foreman_complete', 'active')`,
  ).run(v2BindingId, v2Note, v2SessionId, v2Target.cwd);
  assert.equal(workflowOwnerEngine(v2Note), "v2");

  const v2Before = proposeGoalAmendment(registry, v2Target, senderId, "Use lenient mode.", {
    replaces: "strict",
    replacement: "lenient",
  });
  assert.ok(typeof v2Before !== "string", String(v2Before));
  assert.deepEqual(
    v2Before.proposal.workflowBindingIds,
    [v2BindingId],
    "non-v1 owner captures engine-neutral binding ids from workflow_owners",
  );
  assert.equal(amendmentDeliveryCurrent(registry, v2Before), true);

  db.prepare(
    `INSERT INTO test_v2_goal_open_runs VALUES ('v2', ?, ?, ?, ?, ?, '')`,
  ).run(`v2-run-goal-${suffix}`, v2BindingId, v2Note, v2SessionId, v2Target.cwd);

  assert.equal(
    proposeGoalAmendment(registry, v2Target, senderId, "Use lenient mode.", {
      replaces: "strict",
      replacement: "lenient",
    }),
    "The bound workflow has already started.",
  );
  assert.equal(amendmentDeliveryCurrent(registry, v2Before), false);

  // Case 3: no workflow owner (allowed with empty workflowBindingIds, stays current).
  assert.equal(workflowOwnerEngine(noneNote), null);
  const noOwner = proposeGoalAmendment(registry, noneTarget, senderId, "Use lenient mode.", {
    replaces: "strict",
    replacement: "lenient",
  });
  assert.ok(typeof noOwner !== "string", String(noOwner));
  assert.deepEqual(noOwner.proposal.workflowBindingIds, []);
  assert.equal(amendmentDeliveryCurrent(registry, noOwner), true);
});

test("router owns unboundWrapup suppression and routes localReview across engines", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const { port: baseV1 } = createFakeV2Port(registry);
  const { port: v2, state: v2State } = createFakeV2Port(registry);

  let v1WrapupCalls = 0;
  const v1Port: WorkflowEnginePort = {
    ...baseV1,
    engine: "v1",
    unboundWrapup: () => {
      v1WrapupCalls++;
      return { hold: true, notAfter: 999 };
    },
    localReview: async () => null,
  };
  const v2Port: WorkflowEnginePort = {
    ...v2,
    localReview: async (prKey) => (prKey === "o/r#9" ? "publication_pending" : null),
  };
  const router = new WorkflowEngineRouter(v1Port, v2Port, registry);

  const w2 = `w2-wrap-${suffix}`;
  const v2Ver = `v2-wrap-${suffix}`;
  v2State.facts.set(w2, {
    engine: "v2",
    name: "V2 Wrapup Workflow",
    versionId: v2Ver,
    archived: false,
    acceptsEvidence: false,
    opensPullRequest: false,
    needsLiveDelivery: false,
  });

  const sOwned = `s-wrap-owned-${suffix}`;
  const sFree = `s-wrap-free-${suffix}`;
  registry.applyDiscovery([
    discovered(sOwned, `n-wrap-owned-${suffix}`, `/repo/wrap-owned-${suffix}`),
    discovered(sFree, `n-wrap-free-${suffix}`, `/repo/wrap-free-${suffix}`),
  ]);

  assert.equal(router.bind({ sessionId: sOwned, workflowVersionId: v2Ver }).ok, true);

  // V2 active owner suppresses unbound wrap-up inside the router without calling V1.
  assert.equal(router.unboundWrapup(registry.getSession(sOwned)!), null);
  assert.equal(v1WrapupCalls, 0);

  // Unbound conversation delegates to V1's unboundWrapup.
  assert.deepEqual(router.unboundWrapup(registry.getSession(sFree)!), { hold: true, notAfter: 999 });
  assert.equal(v1WrapupCalls, 1);

  // localReview asks across engines.
  assert.equal(
    await router.localReview("o/r#9", { headSha: "abc", baseRefName: "main" }),
    "publication_pending",
  );
  assert.equal(
    await router.localReview("o/r#10", { headSha: "abc", baseRefName: "main" }),
    null,
  );
});

test("router routes localPlanStore by owner and never falls back to V1 for V2-owned conversations", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore();
  const v1Manager = new WorkflowManager(registry, store);
  const v1 = new V1WorkflowEngineAdapter(v1Manager);
  const { port: v2, state: v2State } = createFakeV2Port(registry);
  const router = new WorkflowEngineRouter(v1, v2, registry);

  try {
    const w1 = `w1-plan-${suffix}`;
    const v1Ver = `v1-plan-${suffix}`;
    const w2 = `w2-plan-${suffix}`;
    const v2Ver = `v2-plan-${suffix}`;
    seedWorkflowRow(w1, v1Ver, "v1");
    seedWorkflowRow(w2, v2Ver, "v2");
    v2State.facts.set(w2, {
      engine: "v2",
      name: "V2 Plan Workflow",
      versionId: v2Ver,
      archived: false,
      acceptsEvidence: false,
      opensPullRequest: false,
      needsLiveDelivery: false,
    });

    const sV1 = `s-plan-v1-${suffix}`;
    const sV2 = `s-plan-v2-${suffix}`;
    const nV1 = `n-plan-v1-${suffix}`;
    const nV2 = `n-plan-v2-${suffix}`;
    registry.applyDiscovery([
      discovered(sV1, nV1, `/repo/plan-v1-${suffix}`),
      discovered(sV2, nV2, `/repo/plan-v2-${suffix}`),
    ]);

    assert.equal(router.bind({ sessionId: sV1, workflowVersionId: v1Ver }).ok, true);
    const v2Bind = router.bind({ sessionId: sV2, workflowVersionId: v2Ver });
    assert.equal(v2Bind.ok, true);

    // Owner-routed localPlanStore: V1 gets V1's store; V2 gets null (never V1's store).
    assert.equal(router.localPlanStore({ noteKey: nV1 }), store);
    assert.equal(router.localPlanStore({ sessionId: sV1 }), store);
    assert.equal(router.localPlanStore({ workflowId: w1 }), store);

    assert.equal(router.localPlanStore({ noteKey: nV2 }), null);
    assert.equal(router.localPlanStore({ sessionId: sV2 }), null);
    assert.equal(router.localPlanStore({ workflowId: w2 }), null);

    // Even if V2 claims workflow plan ownership pointing at a V1 version id,
    // localPlanAuthorityContext asks router.localPlanStore({ sessionId: sV2 }) -> null and fails closed.
    v2State.planOwner = {
      owner: "workflow",
      bindingId: v2Bind.value.id,
      workflowVersionId: v1Ver,
      triggerMode: "manual",
    };
    assert.throws(
      () => localPlanAuthorityContext(router, sV2),
      /publication actions incompatible/,
    );
  } finally {
    await v1Manager.stop();
  }
});

test("createFinalizeDeps routes externalHandoff by target and returns structured refusals when unavailable", async () => {
  const { createFinalizeDeps } = await import("../src/server/ensembles/finalize-deps.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const routerWithoutHandoff = createTestWorkflowRouter({}, registry);
  const deps = createFinalizeDeps({ registry, tasks, workflows: routerWithoutHandoff });

  assert.equal(deps.workflow!.acceptedReceipt("b-missing", "src-1", "sha-1"), null);
  assert.deepEqual(deps.workflow!.skipPending("b-missing", "src-1"), {
    ok: false,
    detail: "Workflow handoff unavailable",
  });
  assert.deepEqual(
    deps.workflow!.ensureBinding({
      sessionId: "s-1",
      workflowVersionId: "builtin-workflow-v2:missing:1",
      sourceId: "ens-1",
      resultId: "res-1",
    }),
    { ok: false, reason: "unavailable", detail: "Workflow handoff unavailable" },
  );
  assert.deepEqual(
    await deps.workflow!.submit({
      bindingId: "b-missing",
      winnerSessionId: "s-1",
      sourceId: "ens-1",
      resultId: "res-1",
      expectedHeadSha: "sha-1",
    }),
    { ok: false, reason: "unavailable", detail: "Workflow handoff unavailable" },
  );
});

test("router routes recordRecoveryMove by run owner and stop() delegates to every engine", async () => {
  const registry = new Registry();
  const { port: baseV1, state: v1State } = createFakeV2Port(registry);
  const { port: baseV2, state: v2State } = createFakeV2Port(registry);
  const recorded: string[] = [];
  const stopped: string[] = [];

  const v1Port: WorkflowEnginePort = {
    ...baseV1,
    engine: "v1",
    stop: async () => { stopped.push("v1"); },
    recordRecoveryMove: (runId, move) => { recorded.push(`v1:${runId}:${String((move as { move?: unknown }).move)}`); },
  };
  const v2Port: WorkflowEnginePort = {
    ...baseV2,
    engine: "v2",
    stop: async () => { stopped.push("v2"); },
    recordRecoveryMove: (runId, move) => { recorded.push(`v2:${runId}:${String((move as { move?: unknown }).move)}`); },
  };

  const mkRun = (id: string): WorkflowRunSummary => ({
    id,
    bindingId: `b-${id}`,
    workflowId: `w-${id}`,
    workflowName: `Workflow ${id}`,
    workflowVersion: 1,
    noteKey: `nk-${id}`,
    sessionId: `s-${id}`,
    repoRoot: "",
    status: "running",
    phase: "running",
    round: 1,
    maxRepairRounds: 3,
    activePersonaNames: [],
    failedPersonaCount: 0,
    bypassedPersonaReview: false,
    gate: "none",
    gatePrNumber: null,
    gateHeadShort: null,
    reviewPosture: null,
    startedAt: 100,
    updatedAt: 100,
    deliveryMode: "preview",
  });

  v1State.runs.set("run-v1", mkRun("run-v1"));
  v2State.runs.set("run-v2", mkRun("run-v2"));
  const router = new WorkflowEngineRouter(v1Port, v2Port, registry);

  router.recordRecoveryMove("run-v1", { move: "nudge" });
  router.recordRecoveryMove("run-v2", { move: "continue" });
  assert.deepEqual(recorded, ["v1:run-v1:nudge", "v2:run-v2:continue"]);

  await router.stop();
  assert.deepEqual(stopped.sort(), ["v1", "v2"]);
});

test("archived primary V1 binding keeps active secondary binding visible for resumeNeedsEvidence and liveIntentRuns", async () => {
  const suffix = randomUUID();
  const db = openDb();
  const registry = new Registry();
  const store = new WorkflowStore(db);
  const manager = new WorkflowManager(registry, store);
  const v1Adapter = new V1WorkflowEngineAdapter(manager);
  const router = new WorkflowEngineRouter(v1Adapter, null, registry);

  try {
    const sessionId = `s-sec-${suffix}`;
    const noteKey = `nk-sec-${suffix}`;
    const cwd = `/repo/sec-primary-${suffix}`;
    const secondaryRepo = `/repo/sec-other-${suffix}`;
    registry.applyDiscovery([discovered(sessionId, noteKey, cwd)]);
    const session = registry.getSession(sessionId)!;

    // Pick a shipped evidence-capable V1 workflow version (one containing a persona node).
    const evidenceVersion = store
      .workflowCatalog()
      .map((wf) => (wf.currentVersionId ? store.getWorkflowVersionById(wf.currentVersionId) : null))
      .find((ver) => ver !== null && ver.graph.nodes.some((node) => node.kind === "persona"));
    assert.ok(evidenceVersion, "expected a shipped V1 workflow version with a persona node");
    const verId = evidenceVersion.id;

    const primaryBinding = store.insertBinding({
      id: `b-sec-primary-${suffix}`,
      workflowVersionId: verId,
      noteKey,
      sessionId,
      sessionAgent: "claude",
      sessionName: session.name,
      sessionCwd: cwd,
      sessionRepoRoot: cwd,
      repoRoot: "",
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 2,
      now: 100,
    });
    const secondaryBinding = store.insertBinding({
      id: `b-sec-other-${suffix}`,
      workflowVersionId: verId,
      noteKey,
      sessionId,
      sessionAgent: "claude",
      sessionName: session.name,
      sessionCwd: cwd,
      sessionRepoRoot: cwd,
      repoRoot: secondaryRepo,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 2,
      now: 101,
    });
    const runId = `run-sec-${suffix}`;
    store.createInitialSubmission(
      {
        id: runId,
        binding: secondaryBinding,
        intent: FIXTURE_RUN_INTENT,
        triggerSource: "manual",
        triggerKey: `trig-sec-${suffix}`,
        now: 102,
      },
      {
        id: `sub-sec-${suffix}`,
        triggerSource: "manual",
        triggerKey: `trig-sec-${suffix}`,
        context: {},
        evidence: {},
        now: 102,
      },
    );

    // Archive only the primary binding; the secondary binding and its live run remain active.
    const archived = router.unbind(primaryBinding.id);
    assert.equal(archived.ok, true);

    const owner = router.ownership(noteKey);
    assert.ok(owner);
    assert.equal(owner.engine, "v1");
    assert.equal(owner.bindingId, secondaryBinding.id);
    assert.equal(owner.state, "active");
    assert.equal(owner.acceptsEvidence, true);

    assert.equal(router.resumeNeedsEvidence(session), true);

    seedGoal(registry, sessionId, {
      objective: "Keep secondary runs visible.",
      prompt: "Keep secondary runs visible.",
      promptRevision: 1,
      objectiveVersion: 1,
      resolvedPromptRevision: 1,
      relationship: "initial",
    });
    const goal = registry.getGoal(sessionId)!;
    const liveRuns = router.liveIntentRuns(sessionId, noteKey, goal);
    assert.deepEqual(
      liveRuns.map((run) => run.runId),
      [runId],
    );
  } finally {
    await manager.stop();
  }
});

test("router launchBlock refuses stored v2 workflows when no V2 port is wired and ownsLastPrompt skips runs() enumeration", async () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore(openDb());
  const manager = new WorkflowManager(registry, store);
  const v1Adapter = new V1WorkflowEngineAdapter(manager);

  try {
    const v2WfId = `wf-unwired-v2-${suffix}`;
    const v2VerId = `ver-unwired-v2-${suffix}`;
    seedWorkflowRow(v2WfId, v2VerId, "v2");

    const v1OnlyRouter = new WorkflowEngineRouter(v1Adapter, null, registry);
    const v2Block = v1OnlyRouter.launchBlock(v2WfId);
    assert.deepEqual(v2Block, { message: "Workflow engine v2 is not available" });

    const missingBlock = v1OnlyRouter.launchBlock(`wf-nonexistent-${suffix}`);
    assert.deepEqual(missingBlock, { message: "Choose a workflow with a published version" });

    // ownsLastPrompt must invoke targeted per-engine checks without enumerating runs().
    const { port: baseV1 } = createFakeV2Port(registry);
    const { port: baseV2 } = createFakeV2Port(registry);
    let runsCalls = 0;
    let v1Checks = 0;
    let v2Checks = 0;
    const v1Port: WorkflowEnginePort = {
      ...baseV1,
      engine: "v1",
      runs: () => {
        runsCalls++;
        return [];
      },
      ownsLastPrompt: () => {
        v1Checks++;
        return false;
      },
    };
    const v2Port: WorkflowEnginePort = {
      ...baseV2,
      engine: "v2",
      runs: () => {
        runsCalls++;
        return [];
      },
      ownsLastPrompt: (prompt) => {
        v2Checks++;
        return prompt.runId === "run-v2-targeted";
      },
    };
    const router = new WorkflowEngineRouter(v1Port, v2Port, registry);
    assert.equal(
      router.ownsLastPrompt({
        runId: "run-v2-targeted",
        sessionId: "s-1",
        episodeId: "ep-1",
        promptedAt: 100,
        promptRevision: 1,
      }),
      true,
    );
    assert.equal(runsCalls, 0);
    assert.equal(v1Checks, 1);
    assert.equal(v2Checks, 1);
  } finally {
    await manager.stop();
  }
});
