import { shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { PublishedWorkflowGraph, WorkflowJudgeRepairPolicy } from "../src/shared/workflow.ts";
import { mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-bindings-http-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ENSEMBLE_LIVE_REVIEW_FLAG_ID, PULL_REQUEST_WRITING_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });

function discovered(over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return {
    syntheticId: "session-1",
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 1,
    tty: "ttys1",
    terminals: [],
    startedAt: 1,
    ...over,
  } as DiscoveredSession;
}

function seedVersion(): void {
  const db = openDb();
  const graph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  };
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 7 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('w', 'W', 'w', '', ?, '{"kind":"none"}', ?, 1, 'v', NULL, 1, 1)`,
  ).run(JSON.stringify(graph), defaults);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('v', 'w', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(graph), defaults);
}

function seedRuntimeVersion(id: string, graph: PublishedWorkflowGraph): void {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`w-${id}`, `W ${id}`, `w-${id}`, defaults, `v-${id}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`v-${id}`, `w-${id}`, JSON.stringify(graph), defaults);
}

function advanceRuntimeVersion(id: string, graph: PublishedWorkflowGraph): void {
  const db = openDb();
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1 });
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 2, 2, ?, '{"kind":"none"}', ?, 2)`,
  ).run(`v-${id}-2`, `w-${id}`, JSON.stringify(graph), defaults);
  db.prepare(
    `UPDATE workflow_definitions
        SET current_version_id = ?, draft_revision = 2, updated_at = 2
      WHERE id = ?`,
  ).run(`v-${id}-2`, `w-${id}`);
}

function request(app: ReturnType<typeof buildApp>, path: string, body?: unknown, method = "POST") {
  return app.request(path, {
    method,
    headers: {
      host: "127.0.0.1:7317",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("switching workflow versions archives the prior binding atomically", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "done", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  };
  seedRuntimeVersion("switch-old", graph);
  seedRuntimeVersion("switch-new", graph);
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: "switch-session", tty: "ttys-switch" })]);
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    workflows,
  });
  const firstResponse = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-switch-old", sessionId: "switch-session",
  });
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json() as { id: string };

  const invalid = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-missing", sessionId: "switch-session", replaceBindingId: first.id,
  });
  assert.equal(invalid.status, 404);
  assert.equal(workflows.store.getBinding(first.id)?.state, "active");
  const stale = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-switch-new", sessionId: "switch-session", replaceBindingId: "old-binding-id",
  });
  assert.equal(stale.status, 409);
  assert.equal(workflows.store.getBinding(first.id)?.state, "active");

  const session = registry.getSession("switch-session");
  assert.ok(session);
  const sibling = workflows.store.insertBinding({
    id: "switch-sibling", workflowVersionId: "v-switch-old", noteKey: noteKeyFor(session),
    sessionId: session.id, sessionAgent: session.agent, sessionName: session.name,
    sessionCwd: "/second", sessionRepoRoot: "/second", repoRoot: "/second",
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: 2,
  });
  workflows.store.createInitialSubmission(
    { id: "switch-sibling-run", binding: sibling, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: "switch-sibling-trigger", now: 3 },
    { id: "switch-sibling-submission", triggerSource: "manual",
      triggerKey: "switch-sibling-trigger", context: {}, evidence: {}, now: 3 },
  );
  workflows.store.setRunState("switch-sibling-run", "running", "persona_review", null, 4);

  const db = openDb();
  db.exec(`CREATE TRIGGER refuse_switch_insert BEFORE INSERT ON workflow_bindings
    WHEN NEW.workflow_version_id = 'v-switch-new'
    BEGIN SELECT RAISE(ABORT, 'replacement insert failed'); END`);
  try {
    assert.throws(() => workflows.createBinding({
      workflowVersionId: "v-switch-new", sessionId: "switch-session", replaceBindingId: first.id,
    }), /replacement insert failed/);
    assert.equal(workflows.store.getBinding(first.id)?.state, "active");
    assert.equal(workflows.store.getBinding(sibling.id)?.state, "active");
    assert.equal(workflows.store.getRun("switch-sibling-run")?.status, "running");
  } finally {
    db.exec("DROP TRIGGER refuse_switch_insert");
  }

  const switched = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-switch-new", sessionId: "switch-session",
    replaceBindingId: first.id, triggerMode: "manual", deliveryMode: "preview",
  });
  assert.equal(switched.status, 201);
  const next = await switched.json() as { id: string; workflowVersionId: string; state: string };
  assert.notEqual(next.id, first.id);
  assert.equal(next.workflowVersionId, "v-switch-new");
  assert.equal(next.state, "active");
  assert.equal(workflows.store.getBinding(first.id)?.state, "archived");
  assert.equal(workflows.store.getBinding(sibling.id)?.state, "archived");
  assert.equal(workflows.store.getRun("switch-sibling-run")?.status, "cancelled");
  assert.equal(workflows.store.getBinding(next.id)?.state, "active");
  assert.deepEqual(workflows.store.listBindings().map((binding) => binding.id).filter((id) =>
    id === first.id || id === next.id), [next.id]);
  const repeated = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-switch-new", sessionId: "switch-session", replaceBindingId: first.id,
  });
  assert.equal(repeated.status, 409);
  assert.equal(workflows.store.getBinding(next.id)?.state, "active");
  assert.equal(workflows.archiveBinding(next.id).ok, true);
});

test("session evidence routes expose and remove staging before a binding exists", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered({
    syntheticId: "session-prebinding-evidence",
    name: "prebinding evidence",
    tty: "ttys-prebinding-evidence",
  })]);
  const session = registry.getSession("session-prebinding-evidence");
  assert.ok(session);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  const noteKey = noteKeyFor(session);
  assert.equal(workflows.store.activeBindingForNote(noteKey), null);
  workflows.store.stageWorkflowEvidence(noteKey, [{
    id: "staged-prebinding-evidence",
    clientItemId: "prebinding-proof",
    sourceKind: "agent",
    evidenceKind: "image",
    sourceRoot: "/repo",
    sourceLocator: ".evidence/prebinding-proof.png",
    displayName: "prebinding-proof.png",
    caption: "Stale proof must be visible before the first binding",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: 68,
    sha256: "a".repeat(64),
  }], 100);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });

  const listed = await request(
    app,
    `/api/sessions/${session.id}/workflow-evidence`,
    undefined,
    "GET",
  );
  assert.equal(listed.status, 200);
  const packet = await listed.json() as {
    generation: number;
    images: Array<{ clientItemId: string; caption: string }>;
  };
  assert.equal(packet.generation, 1);
  assert.deepEqual(packet.images, [{
    clientItemId: "prebinding-proof",
    caption: "Stale proof must be visible before the first binding",
    id: "staged-prebinding-evidence",
    sourceKind: "agent",
    sourceLocator: ".evidence/prebinding-proof.png",
    episodeKey: null,
    displayName: "prebinding-proof.png",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: 68,
    sha256: "a".repeat(64),
    generation: 1,
    createdAt: 100,
    updatedAt: 100,
  }]);
  assert.doesNotMatch(JSON.stringify(packet), /sourceRoot|inlineContent/);

  const removed = await request(
    app,
    `/api/sessions/${session.id}/workflow-evidence/prebinding-proof`,
    undefined,
    "DELETE",
  );
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json() as { images: unknown[] }).images, []);
  assert.deepEqual(workflows.store.listWorkflowEvidence(noteKey).images, []);

  const missing = await request(
    app,
    "/api/sessions/missing-session/workflow-evidence",
    undefined,
    "GET",
  );
  assert.equal(missing.status, 404);
});

test("a dispatched task arms its selected published workflow at Foreman Complete", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [
      {
        id: "end",
        source: "session",
        sourcePort: "submitted",
        target: "end",
        targetPort: "terminal",
      },
    ],
  };
  seedRuntimeVersion("dispatch-auto", graph);
  setForemanConfig({ enabled: true });
  const registry = new Registry();
  registry.applyDiscovery([
    discovered({
      syntheticId: "session-dispatch-auto",
      tty: "ttys-auto",
      terminals: [mkMuxHandle({ paneId: "%auto" })],
    }),
  ]);
  registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: "agent-dispatch-auto",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: "%auto" },
  });
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  workflows.start();

  assert.equal(workflows.dispatchWorkflowBlock("w-dispatch-auto", "claude"), null);
  registry.upsertTask(mkTask({
    id: "task-dispatch-auto",
    status: "running",
    sessionId: "session-dispatch-auto",
    workflowId: "w-dispatch-auto",
  }));

  const binding = workflows.store.activeBindingForNote("agent-dispatch-auto");
  assert.ok(binding);
  assert.equal(binding.workflowVersionId, "v-dispatch-auto");
  assert.equal(binding.triggerMode, "foreman_complete");
  assert.equal(binding.deliveryMode, "preview");

  seedRuntimeVersion("dispatch-replacement", graph);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    workflows,
  });
  for (const workflowId of ["w-dispatch-replacement", null]) {
    const changed = await request(
      app,
      "/api/tasks/task-dispatch-auto/update",
      { workflowId },
    );
    assert.equal(changed.status, 409);
    assert.match(
      (await changed.json() as { error: string }).error,
      /cannot change once the task has a session/,
    );
    assert.equal(registry.getTask("task-dispatch-auto")?.workflowId, "w-dispatch-auto");
    assert.equal(
      workflows.store.activeBindingForNote("agent-dispatch-auto")?.workflowVersionId,
      "v-dispatch-auto",
    );
  }

  registry.upsertTask(mkTask({
    id: "task-conflicting-assignment",
    status: "backlog",
    workflowId: "w-dispatch-replacement",
  }));
  const conflictingAssignment = await request(
    app,
    "/api/tasks/task-conflicting-assignment/assign",
    { sessionId: "session-dispatch-auto", overrideDisabled: true },
  );
  assert.equal(conflictingAssignment.status, 409);
  assert.match(
    (await conflictingAssignment.json() as { error: string }).error,
    /different active Workflow binding/,
  );
  assert.equal(registry.getTask("task-conflicting-assignment")?.status, "backlog");
  assert.equal(registry.getTask("task-conflicting-assignment")?.sessionId, null);
  assert.equal(
    workflows.store.activeBindingForNote("agent-dispatch-auto")?.workflowVersionId,
    "v-dispatch-auto",
  );

  assert.equal(workflows.archiveBinding(binding.id).ok, true);
  await workflows.stop();
  setForemanConfig({ enabled: false });
});

test("restart reconciliation keeps an older immutable version of the selected workflow", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [
      {
        id: "end",
        source: "session",
        sourcePort: "submitted",
        target: "end",
        targetPort: "terminal",
      },
    ],
  };
  seedRuntimeVersion("dispatch-pinned", graph);
  seedRuntimeVersion("dispatch-different", graph);
  setForemanConfig({ enabled: true });
  const registry = new Registry();
  registry.applyDiscovery([
    discovered({
      syntheticId: "session-dispatch-pinned",
      tty: "ttys-pinned",
      terminals: [mkMuxHandle({ paneId: "%pinned" })],
    }),
    discovered({
      syntheticId: "session-dispatch-manual",
      tty: "ttys-manual",
      terminals: [mkMuxHandle({ paneId: "%manual" })],
    }),
    discovered({
      syntheticId: "session-dispatch-unresolved",
      tty: "ttys-unresolved",
      terminals: [mkMuxHandle({ paneId: "%unresolved" })],
    }),
    discovered({
      syntheticId: "session-dispatch-different",
      tty: "ttys-different",
      terminals: [mkMuxHandle({ paneId: "%different" })],
    }),
  ]);
  for (const [agentSessionId, pane] of [
    ["agent-dispatch-pinned", "%pinned"],
    ["agent-dispatch-manual", "%manual"],
    ["agent-dispatch-unresolved", "%unresolved"],
    ["agent-dispatch-different", "%different"],
  ] as const) {
    registry.applyHook({
      agent: "claude",
      event: "PostToolUse",
      sessionId: agentSessionId,
      cwd: "/repo",
      transcriptPath: null,
      env: { tmuxPane: pane },
    });
  }
  const personas = new PersonaManager(registry);
  let workflows = new WorkflowManager(registry, personas.store);
  workflows.start();
  registry.upsertTask(mkTask({
    id: "task-dispatch-pinned",
    status: "running",
    sessionId: "session-dispatch-pinned",
    workflowId: "w-dispatch-pinned",
  }));

  const original = workflows.store.activeBindingForNote("agent-dispatch-pinned");
  assert.ok(original);
  assert.equal(original.workflowVersionId, "v-dispatch-pinned");
  assert.equal(original.triggerMode, "foreman_complete");

  advanceRuntimeVersion("dispatch-pinned", graph);
  assert.equal(
    workflows.get("w-dispatch-pinned")?.workflow.currentVersionId,
    "v-dispatch-pinned-2",
  );
  await workflows.stop();
  workflows = new WorkflowManager(registry, personas.store);
  workflows.start();

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    const session = registry.getSession("session-dispatch-pinned");
    assert.ok(session);
    registry.emit("event", { type: "session_upsert", session });
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(
    workflows.store.activeBindingForNote("agent-dispatch-pinned"),
    original,
  );

  const manual = workflows.createBinding({
    workflowVersionId: original.workflowVersionId,
    sessionId: "session-dispatch-manual",
    triggerMode: "manual",
  });
  assert.equal(manual.ok, true);
  assert.equal(
    workflows.assignmentWorkflowBlock(
      "w-dispatch-pinned",
      registry.getSession("session-dispatch-manual")!,
    ),
    "This conversation already has a different active Workflow binding",
  );

  const different = workflows.createBinding({
    workflowVersionId: "v-dispatch-different",
    sessionId: "session-dispatch-different",
    triggerMode: "foreman_complete",
  });
  assert.equal(different.ok, true);
  assert.equal(
    workflows.assignmentWorkflowBlock(
      "w-dispatch-pinned",
      registry.getSession("session-dispatch-different")!,
    ),
    "This conversation already has a different active Workflow binding",
  );

  assert.equal(workflows.store.getWorkflowVersionById("v-dispatch-unresolved"), null);
  workflows.store.insertBinding({
    id: "binding-dispatch-unresolved",
    workflowVersionId: "v-dispatch-unresolved",
    noteKey: "agent-dispatch-unresolved",
    sessionId: "session-dispatch-unresolved",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "foreman_complete",
    deliveryMode: "preview",
    maxRepairRounds: 1,
    now: 3,
  });
  assert.equal(
    workflows.assignmentWorkflowBlock(
      "w-dispatch-pinned",
      registry.getSession("session-dispatch-unresolved")!,
    ),
    "This conversation already has a different active Workflow binding",
  );

  assert.equal(workflows.archiveBinding(original.id).ok, true);
  if (manual.ok) assert.equal(workflows.archiveBinding(manual.value.id).ok, true);
  if (different.ok) assert.equal(workflows.archiveBinding(different.value.id).ok, true);
  assert.equal(workflows.archiveBinding("binding-dispatch-unresolved").ok, true);
  await workflows.stop();
  setForemanConfig({ enabled: false });
  assert.deepEqual(errors, []);
});

test("task creation inherits the dispatch default while explicit None opts out", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [
      {
        id: "end",
        source: "session",
        sourcePort: "submitted",
        target: "end",
        targetPort: "terminal",
      },
    ],
  };
  seedRuntimeVersion("dispatch-default", graph);
  const repo = join(home, "dispatch-default-repo");
  execFileSync("git", ["init", "-q", repo]);
  setForemanConfig({ enabled: false });
  setWorkflowPolicy({
    liveEnabled: false,
    repoAllowlist: [],
    kindWorkflowDefaults: { ship: "w-dispatch-default" },
  });
  const registry = new Registry();
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    workflows,
  });

  const inherited = await request(app, "/api/tasks", {
    repoRoot: repo,
    intent: "Use the default review",
    title: "Inherited Workflow",
    agent: "claude",
    backlog: true,
  });
  assert.equal(inherited.status, 200);
  const inheritedTask = await inherited.json() as {
    id: string;
    status: string;
    workflowId: string | null;
  };
  assert.equal(inheritedTask.status, "backlog");
  assert.equal(inheritedTask.workflowId, "w-dispatch-default");

  const optedOut = await request(app, "/api/tasks", {
    repoRoot: repo,
    intent: "Finish without review",
    title: "No Workflow",
    agent: "claude",
    workflowId: null,
    backlog: true,
  });
  assert.equal(optedOut.status, 200);
  assert.equal((await optedOut.json() as { workflowId: string | null }).workflowId, null);

  const launchBlocked = await request(
    app,
    `/api/tasks/${inheritedTask.id}/dispatch`,
    { overrideDisabled: true },
  );
  assert.equal(launchBlocked.status, 409);
  assert.match(
    (await launchBlocked.json() as { error: string }).error,
    /Turn on Foreman before dispatching/,
  );
  assert.equal(registry.getTask(inheritedTask.id)?.status, "backlog");

  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [], kindWorkflowDefaults: { ship: null } });
  setForemanConfig({ enabled: false });
});

test("binding routes pin immutable versions, enforce one active owner, and refuse future modes", async () => {
  seedVersion();
  const registry = new Registry();
  registry.applyDiscovery([discovered()]);
  const personas = new PersonaManager(registry);
  let releaseCompaction!: () => void;
  const compactionBlocked = new Promise<void>((resolve) => {
    releaseCompaction = resolve;
  });
  let markCompactionStarted!: () => void;
  const compactionStarted = new Promise<void>((resolve) => {
    markCompactionStarted = resolve;
  });
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Review this", refined: "Review", sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "abc",
          diffFingerprint: "diff",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [" M file.ts"],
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
          headSha: "abc",
          transcriptPath: null,
          transcriptSize: 1,
          repositoryFingerprint: "repository",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => {
      markCompactionStarted();
      await compactionBlocked;
      return fallbackWorkflowContext(raw, "test fallback");
    },
  });
  workflows.start();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });

  const created = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-1",
  });
  assert.equal(created.status, 201);
  const binding = await created.json() as {
    id: string;
    workflowVersionId: string;
    noteKey: string;
    maxRepairRounds: number;
  };
  assert.equal(binding.workflowVersionId, "v");
  assert.equal(binding.noteKey, "session-1");
  assert.equal(binding.maxRepairRounds, 7);

  const duplicate = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-1",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
  });
  assert.equal(duplicate.status, 409);

  const live = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-1",
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 5,
  });
  assert.equal(live.status, 422);

  const listed = await request(app, "/api/workflow-bindings", undefined, "GET");
  assert.equal(listed.status, 200);
  assert.equal((await listed.json() as unknown[]).length, 1);

  const submitted = await request(app, `/api/workflow-bindings/${binding.id}/submit`, {
    requestId: "submit-1",
  });
  assert.equal(submitted.status, 202);
  const first = await submitted.json() as { run: { id: string; status: string }; submission: { id: string } };
  assert.equal(first.run.status, "capturing");
  await compactionStarted;
  assert.equal(workflows.store.getRun(first.run.id)?.status, "capturing");

  const duplicateSubmit = await request(app, `/api/workflow-bindings/${binding.id}/submit`, {
    requestId: "submit-1",
  });
  assert.equal(duplicateSubmit.status, 200);
  const repeated = await duplicateSubmit.json() as {
    run: { id: string };
    submission: { id: string };
    idempotent: boolean;
  };
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.run.id, first.run.id);
  assert.equal(repeated.submission.id, first.submission.id);

  releaseCompaction();
  const completionStarted = Date.now();
  while (workflows.store.getRun(first.run.id)?.status !== "completed") {
    if (Date.now() - completionStarted > 3_000) {
      throw new Error("timed out waiting for accepted workflow submission to complete");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const detail = await request(app, `/api/workflow-runs/${first.run.id}`, undefined, "GET");
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as { summary: { workflowVersion: number } }).summary.workflowVersion, 1);

  const archived = await request(app, `/api/workflow-bindings/${binding.id}`, {}, "DELETE");
  assert.equal(archived.status, 200);
  assert.equal((await archived.json() as { state: string }).state, "archived");

  const archivedWorkflow = await request(app, "/api/workflows/w", {
    expectedDraftRevision: 1,
  }, "DELETE");
  assert.equal(archivedWorkflow.status, 200);
  const archivedWorkflowBody = await archivedWorkflow.json() as {
    workflow: { draftRevision: number };
  };
  assert.equal(workflows.store.getBinding(binding.id)?.state, "archived");

  const refused = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-1",
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error: "This workflow is archived and must be restored before it can be bound",
    code: "workflow_conflict",
    current: null,
  });

  const restored = await request(app, "/api/workflows/w/unarchive", {
    expectedDraftRevision: archivedWorkflowBody.workflow.draftRevision,
  });
  assert.equal(restored.status, 200);
  const rebound = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-1",
  });
  assert.equal(rebound.status, 201);
  await workflows.stop();
});

test("the Ship it review route starts the built-in workflow and never replaces another binding", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [
      { id: "end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" },
    ],
  };
  seedRuntimeVersion("manual-review-conflict", graph);
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [], kindWorkflowDefaults: { ship: null } });

  const registry = new Registry();
  registry.applyDiscovery([
    discovered({
      syntheticId: "review-session",
      tty: "ttys-review",
      terminals: [mkMuxHandle({ paneId: "%review" })],
    }),
    discovered({
      syntheticId: "conflict-session",
      tty: "ttys-conflict",
      terminals: [mkMuxHandle({ paneId: "%conflict" })],
    }),
  ]);
  registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: "agent-review",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: "%review" },
  });
  registry.applyHook({
    agent: "claude",
    event: "PostToolUse",
    sessionId: "agent-conflict",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: "%conflict" },
  });
  const personas = new PersonaManager(registry);
  const queues = new QueueManager(registry);
  assert.equal(registry.ensureQueue("review-session", 1), "agent-review");
  const workflows = new WorkflowManager(registry, personas.store, {
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Review this", refined: "Review this", sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "abc",
          diffFingerprint: "diff",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [" M file.ts"],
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
          headSha: "abc",
          transcriptPath: null,
          transcriptSize: 1,
          repositoryFingerprint: "repository",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues,
    personas,
    workflows,
  });

  const invalidEvidence = await request(
    app,
    "/api/sessions/review-session/workflow-review",
    {
      requestId: "ship-review-invalid-evidence",
      evidence: [{
        kind: "upload",
        clientItemId: "dashboard-image",
        uploadId: "opaque.png",
        caption: " ",
        repositoryScope: "repo-01",
      }],
    },
  );
  assert.equal(invalidEvidence.status, 400);
  assert.match((await invalidEvidence.json() as { error: string }).error, /caption/i);

  const started = await request(
    app,
    "/api/sessions/review-session/workflow-review",
    { requestId: "ship-review-1" },
  );
  assert.equal(started.status, 200);
  const first = await started.json() as {
    run: { id: string };
    submission: { id: string };
    idempotent: boolean;
  };
  const binding = workflows.store.activeBindingForNote("agent-review");
  assert.ok(binding);
  assert.equal(
    workflows.store.getWorkflowVersionById(binding.workflowVersionId)?.workflowId,
    NO_MISTAKES_REVIEW_WORKFLOW_ID,
  );
  assert.equal(binding.triggerMode, "manual");
  assert.equal(binding.deliveryMode, "preview");
  assert.equal(queues.get("review-session")?.wrapupAnswer, "workflow:no-mistakes-review");

  const repeated = await request(
    app,
    "/api/sessions/review-session/workflow-review",
    { requestId: "ship-review-2" },
  );
  assert.equal(repeated.status, 200);
  const second = await repeated.json() as typeof first;
  assert.equal(second.run.id, first.run.id);
  assert.equal(second.submission.id, first.submission.id);
  assert.equal(second.idempotent, true);

  const conflicting = workflows.createBinding({
    workflowVersionId: "v-manual-review-conflict",
    sessionId: "conflict-session",
  });
  assert.equal(conflicting.ok, true);
  const refused = await request(
    app,
    "/api/sessions/conflict-session/workflow-review",
    { requestId: "ship-review-conflict" },
  );
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /different workflow binding/);
});

test("a hand-started orphan can recover only its exact session and conversation", async t => {
  const registry = new Registry();
  const sessionId = "unassigned-original";
  registry.applyDiscovery([discovered({ syntheticId: sessionId, tty: "ttys87" })]);
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  workflows.start();
  t.after(() => workflows.stop());
  const created = workflows.createBinding({ workflowVersionId: "builtin-workflow:bug-fix-review@4",
    sessionId, triggerMode: "manual", deliveryMode: "preview" });
  assert.ok(created.ok);
  const binding = created.value;
  assert.ok(!binding.ownerTaskId && !binding.ownerWorkUnitId);
  registry.emit("event", { type: "session_remove", id: sessionId });
  const orphan = workflows.store.getBinding(binding.id)!;
  assert.equal(orphan.sessionId, null);
  assert.equal(orphan.lastSessionId, sessionId);
  assert.equal(workflows.store.reattachBinding(binding.id, { ...binding, sessionId: "different" }), null);
  assert.equal(workflows.store.reattachBinding(binding.id, { ...binding, sessionId, noteKey: "different" }), null);
  assert.deepEqual(workflows.bindings().find(item => item.id === binding.id)?.reattachSessionIds, [sessionId]);
  assert.ok(workflows.reattach(binding.id, sessionId).ok);
});

test("a task linked after binding owns this conversation until completion", async t => {
  const registry = new Registry();
  const sessionId = "linked-later";
  registry.applyDiscovery([discovered({ syntheticId: sessionId, tty: "ttys88" })]);
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  workflows.start();
  t.after(() => workflows.stop());
  const created = workflows.createBinding({ workflowVersionId: "builtin-workflow:bug-fix-review@4",
    sessionId, triggerMode: "manual", deliveryMode: "preview" });
  assert.ok(created.ok);
  const binding = created.value;
  const task = mkTask({ id: "first-linked", sessionId, worktreePath: "/repo", status: "running",
    workUnitId: "wu_01J00000000000000000000003" });
  registry.upsertTask(task);
  const current = () => workflows.store.getBinding(binding.id)!;
  assert.equal(workflows.store.bindingOwnerRefusal(current(), sessionId, binding.noteKey), null);
  assert.equal(current().ownerTaskId, task.id);
  assert.equal(current().ownerWorkUnitId, task.workUnitId);
  assert.ok(workflows.reattach(binding.id, sessionId).ok);
  registry.upsertTask({ ...task, id: "later-replacement", workUnitId: "wu_01J00000000000000000000004" });
  assert.equal(current().ownerTaskId, task.id);
  assert.ok(workflows.store.bindingOwnerRefusal(current(), sessionId, binding.noteKey));
  assert.equal(workflows.reattach(binding.id, sessionId).ok, false);
  registry.upsertTask({ ...task, status: "done", completedAt: Date.now(), sessionId: null });
  assert.equal(current().state, "archived");
});

for (const finished of [true, false]) {
  test(`a reused slot cannot inherit a ${finished ? "completed" : "detached"} task's review`, async t => {
    const registry = new Registry();
    const prefix = finished ? "done-slot" : "open-slot";
    const source = prefix + "-original", target = prefix + "-replacement";
    registry.applyDiscovery([discovered({ syntheticId: source, tty: "ttys29" })]);
    const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
    workflows.start();
    t.after(() => workflows.stop());
    const app = buildApp({ registry, workflows, reviews: new ReviewManager(registry),
      tasks: new TaskManager(registry), queues: new QueueManager(registry) });
    const task = mkTask({ id: prefix, sessionId: source, worktreePath: "/repo", status: "running",
      workUnitId: "wu_01J00000000000000000000001" });
    registry.upsertTask(task);
    const bound = workflows.createBinding({ workflowVersionId: "builtin-workflow:bug-fix-review@4",
      sessionId: source, triggerMode: "manual", deliveryMode: "preview" });
    assert.ok(bound.ok);
    const binding = bound.value;
    const store = workflows.store;
    const trigger = { triggerSource: "manual" as const, triggerKey: prefix, now: Date.now() };
    store.createInitialSubmission({ id: prefix, binding, intent: { ...FIXTURE_RUN_INTENT, sourceNoteKey: binding.noteKey }, ...trigger },
      { id: prefix, context: {}, evidence: {}, ...trigger });
    store.updateSubmissionCapture(prefix, { context: {}, evidence: {}, fingerprint: prefix, status: "running" });
    store.setRunState(prefix, "waiting_for_action", "session_action", {});
    if (finished) registry.upsertTask({ ...task, sessionId: null, status: "done", completedAt: Date.now() });
    registry.emit("event", { type: "session_remove", id: source });
    registry.applyDiscovery([discovered({ syntheticId: target, tty: "ttys30" })]);
    registry.upsertTask({ ...task, id: prefix + "-other", sessionId: target, workUnitId: "wu_01J00000000000000000000002" });
    assert.equal(store.getRun(prefix)?.status, finished ? "cancelled" : "blocked");
    const response = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, { sessionId: target });
    assert.equal(response.status, 409);
    assert.match((await response.json() as { error: string }).error, /task|work unit/i);
    assert.equal(store.reattachBinding(binding.id, { ...binding, sessionId: target, noteKey: target }), null);
    assert.equal(store.listEvents(prefix).some(event => event.kind === "binding_reattached"), false);
    if (finished) return;
    const prior = store.listEvents(prefix).find(event => event.kind === "binding_orphaned");
    assert.equal(prior?.owner?.sessionId, source);
    registry.upsertTask({ ...task, sessionId: target });
    const recovered = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, { sessionId: target });
    assert.equal(recovered.status, 200, await recovered.clone().text());
    const event = store.listEvents(prefix).find(item => item.kind === "binding_reattached");
    assert.equal(event?.owner?.sessionId, target);
    assert.equal(store.getRun(prefix)?.currentPhase, "reattached_resubmit_required");
    registry.upsertTask({ ...task, status: "done", completedAt: Date.now(), sessionId: null });
    assert.equal(store.getRun(prefix)?.status, "cancelled");
  });
}

test("positive disappearance orphans, compatible reattach is explicit, and conversation changes pause", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: "session-old", tty: "ttys2" })]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  workflows.start();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });
  const created = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v",
    sessionId: "session-old",
  });
  assert.equal(created.status, 201);
  const binding = await created.json() as { id: string };

  registry.emit("event", { type: "session_remove", id: "session-old" });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "orphaned");
  assert.equal(workflows.store.getBinding(binding.id)?.sessionId, null);

  registry.applyDiscovery([
    discovered({ syntheticId: "session-old", tty: "ttys2" }),
    discovered({ syntheticId: "session-new", tty: "ttys3" }),
    discovered({ syntheticId: "wrong-checkout", tty: "ttys4", cwd: "/other", gitRoot: "/other", repoRoot: "/other" }),
  ]);
  shareWorkflowUnit(workflows.store, binding.id, noteKeyFor(registry.getSession("session-new")!));
  const incompatible = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, {
    sessionId: "wrong-checkout",
  });
  assert.equal(incompatible.status, 409);

  const reattached = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, {
    sessionId: "session-new",
  });
  assert.equal(reattached.status, 200);
  assert.equal((await reattached.json() as { state: string; sessionId: string }).state, "active");
  assert.equal(workflows.store.getBinding(binding.id)?.sessionId, "session-new");

  const session = registry.getSession("session-new")!;
  registry.emit("event", {
    type: "session_upsert",
    session: { ...session, agentSessionId: "conversation-after-clear" },
  });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "paused");
  await workflows.stop();
});

test("an orphaned binding cannot reattach until its workflow is restored", async () => {
  seedRuntimeVersion("archived-reattach", {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  });
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: "reattach-old", tty: "ttys14" })]);
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  workflows.start();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });

  const created = await request(app, "/api/workflow-bindings", {
    workflowVersionId: "v-archived-reattach",
    sessionId: "reattach-old",
  });
  assert.equal(created.status, 201);
  const binding = await created.json() as { id: string };
  registry.emit("event", { type: "session_remove", id: "reattach-old" });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "orphaned");

  const archived = await request(app, "/api/workflows/w-archived-reattach", {
    expectedDraftRevision: 1,
  }, "DELETE");
  assert.equal(archived.status, 200);
  const archivedBody = await archived.json() as { workflow: { draftRevision: number } };
  registry.applyDiscovery([discovered({ syntheticId: "reattach-new", tty: "ttys15" })]);

  shareWorkflowUnit(workflows.store, binding.id, noteKeyFor(registry.getSession("reattach-new")!));
  const refused = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, {
    sessionId: "reattach-new",
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error: "This workflow is archived and must be restored before it can be reattached",
    code: "workflow_conflict",
    current: null,
  });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "orphaned");
  assert.equal(workflows.store.getBinding(binding.id)?.sessionId, null);

  const restored = await request(app, "/api/workflows/w-archived-reattach/unarchive", {
    expectedDraftRevision: archivedBody.workflow.draftRevision,
  });
  assert.equal(restored.status, 200);
  const reattached = await request(app, `/api/workflow-bindings/${binding.id}/reattach`, {
    sessionId: "reattach-new",
  });
  assert.equal(reattached.status, 200);
  assert.equal((await reattached.json() as { state: string }).state, "active");
  await workflows.stop();
});

test("the first completed discovery orphans bindings whose sessions disappeared during downtime", async () => {
  const registry = new Registry();
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  const binding = workflows.store.insertBinding({
    id: "binding-missing-at-startup",
    workflowVersionId: "v",
    noteKey: "missing-conversation",
    sessionId: "missing-session",
    sessionAgent: "claude",
    sessionName: "gone",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 7,
    now: 1,
  });
  workflows.store.createInitialSubmission(
    { id: "run-missing-at-startup", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "startup:missing", now: 2 },
    {
      id: "submission-missing-at-startup",
      triggerSource: "manual",
      triggerKey: "startup:missing",
      context: {},
      evidence: {},
      now: 2,
    },
  );
  workflows.store.updateSubmissionCapture("submission-missing-at-startup", {
    context: {},
    evidence: {},
    fingerprint: "startup-fingerprint",
    status: "running",
  }, 3);
  workflows.store.setRunState(
    "run-missing-at-startup",
    "running",
    "persona_review",
    null,
    3,
  );
  workflows.start();
  assert.equal(workflows.store.getBinding("binding-missing-at-startup")?.state, "active");
  assert.equal(workflows.store.getRun("run-missing-at-startup")?.status, "running");

  registry.applyDiscovery([]);

  assert.equal(workflows.store.getBinding("binding-missing-at-startup")?.state, "orphaned");
  assert.equal(workflows.store.getBinding("binding-missing-at-startup")?.sessionId, null);
  assert.equal(workflows.store.getRun("run-missing-at-startup")?.status, "blocked");
  await workflows.stop();
});

test("a hibernated task's armed binding survives its session leaving and a restart's first discovery", async () => {
  // Resume brings the SAME session id and conversation back (@shared/hibernation.ts), so the
  // workflow armed on it must still be the one that judges the work - never orphaned.
  const conversation = "conv-hib";
  const onConversation = (registry: InstanceType<typeof Registry>, pane: string, agentSessionId = conversation) =>
    registry.applyHook({ agent: "claude", event: "PostToolUse", sessionId: agentSessionId, cwd: "/repo", transcriptPath: null, env: { tmuxPane: pane } });
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: "session-hib", tty: "ttys21", terminals: [mkMuxHandle({ paneId: "%hib" })] })]);
  onConversation(registry, "%hib");
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  workflows.start();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });
  // A binding the same session holds for ANOTHER conversation: Resume reopens only the
  // hibernated one, so this one is neither held while the task sleeps nor carried by Resume. (The
  // route arms one binding per conversation, so it is armed first and then moved to the other
  // conversation's key.)
  const second = await request(app, "/api/workflow-bindings", { workflowVersionId: "v", sessionId: "session-hib" });
  assert.equal(second.status, 201);
  const other = await second.json() as { id: string; sessionAgent: string; sessionName: string; sessionCwd: string | null; sessionRepoRoot: string | null };
  shareWorkflowUnit(workflows.store, other.id, "conv-other");
  workflows.store.reattachBinding(other.id, {
    noteKey: "conv-other",
    sessionId: "session-hib",
    sessionAgent: other.sessionAgent,
    sessionName: other.sessionName,
    sessionCwd: other.sessionCwd,
    sessionRepoRoot: other.sessionRepoRoot,
  });
  const created = await request(app, "/api/workflow-bindings", { workflowVersionId: "v", sessionId: "session-hib" });
  assert.equal(created.status, 201);
  const binding = await created.json() as { id: string; workflowVersionId: string; triggerMode: "manual"; deliveryMode: "preview"; maxRepairRounds: number };
  const noteKey = noteKeyFor(registry.getSession("session-hib")!);
  assert.equal(noteKey, conversation);
  // The conversation's binding for a SECONDARY repository, which reviews that repository's own
  // worktree rather than the session's (`ensureRepoBinding`).
  const secondary = workflows.store.insertBinding({
    id: "binding-secondary-repo",
    workflowVersionId: binding.workflowVersionId,
    noteKey,
    sessionId: "session-hib",
    sessionAgent: other.sessionAgent,
    sessionName: other.sessionName,
    sessionCwd: "/wt/repo-b",
    sessionRepoRoot: "/repo-b",
    repoRoot: "/repo-b",
    triggerMode: binding.triggerMode,
    deliveryMode: binding.deliveryMode,
    maxRepairRounds: binding.maxRepairRounds,
    now: Date.now(),
  });
  registry.upsertTask(mkTask({
    id: "hibernated-binding-task",
    status: "hibernated",
    hibernation: { sessionId: "session-hib", runtime: "terminal" as const, permissionMode: null, checkout: null, agentSessionId: conversation, noteKey, hibernatedAt: 1, blocker: null, failure: null },
  }));

  // A woken driver reports a different conversation before Resume refuses it: the hibernated
  // conversation's bindings are not paused for that, since they wait for their own conversation.
  registry.emit("event", { type: "session_upsert", session: { ...registry.getSession("session-hib")!, agentSessionId: "conv-elsewhere" } });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "active", "not paused as conversation_changed");
  assert.equal(workflows.store.getBinding(secondary.id)?.state, "active");

  registry.emit("event", { type: "session_remove", id: "session-hib" });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "active");
  assert.equal(workflows.store.getBinding(binding.id)?.sessionId, "session-hib");
  assert.equal(workflows.store.getBinding(secondary.id)?.state, "active");
  assert.equal(workflows.store.getBinding(other.id)?.state, "orphaned", "another conversation's binding is orphaned as usual");
  await workflows.stop();

  // A restart: the task reloads from SQLite and the first discovery finds no such session.
  const restarted = new Registry();
  const again = new WorkflowManager(restarted, new PersonaManager(restarted).store);
  again.start();
  restarted.applyDiscovery([]);
  assert.equal(again.store.getBinding(binding.id)?.state, "active");
  assert.equal(again.store.getBinding(binding.id)?.sessionId, "session-hib");

  // A terminal Resume reopens the conversation as a new process: the bindings follow it, into
  // the same checkout, and keep the conversation's key.
  restarted.applyDiscovery([
    discovered({ syntheticId: "session-resumed", tty: "ttys22", terminals: [mkMuxHandle({ paneId: "%resumed" })] }),
  ]);
  onConversation(restarted, "%resumed");
  assert.equal(restarted.getSession("session-resumed")?.agentSessionId, conversation);
  const movedIds = again.followResumedConversation("session-hib", noteKey, restarted.getSession("session-resumed")!);
  assert.deepEqual([...movedIds].sort(), [binding.id, secondary.id].sort(), "it answers what it moved, for announcing after commit");
  const moved = again.store.getBinding(binding.id);
  assert.equal(moved?.state, "active");
  assert.equal(moved?.sessionId, "session-resumed");
  assert.equal(moved?.noteKey, conversation, "it keeps the conversation's key");
  assert.equal(moved?.sessionCwd, "/repo");
  const movedSecondary = again.store.getBinding(secondary.id);
  assert.equal(movedSecondary?.sessionId, "session-resumed", "the secondary repository's binding follows the session");
  assert.equal(movedSecondary?.noteKey, conversation);
  assert.equal(movedSecondary?.sessionCwd, "/wt/repo-b", "and keeps reviewing its own worktree");
  assert.equal(movedSecondary?.sessionRepoRoot, "/repo-b");
  assert.equal(again.store.getBinding(other.id)?.state, "orphaned", "and Resume does not carry another conversation's");
  assert.notEqual(again.store.getBinding(other.id)?.sessionId, "session-resumed");
  await again.stop();
});

test("a Resume into another checkout than the workflow was armed in detaches the binding instead of leaving it active", async () => {
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: "session-armed", tty: "ttys31", terminals: [mkMuxHandle({ paneId: "%armed" })] })]);
  registry.applyHook({ agent: "claude", event: "PostToolUse", sessionId: "conv-armed", cwd: "/repo", transcriptPath: null, env: { tmuxPane: "%armed" } });
  const personas = new PersonaManager(registry);
  const workflows = new WorkflowManager(registry, personas.store);
  workflows.start();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });
  const created = await request(app, "/api/workflow-bindings", { workflowVersionId: "v", sessionId: "session-armed" });
  assert.equal(created.status, 201);
  const binding = await created.json() as { id: string };
  registry.upsertTask(mkTask({
    id: "hibernated-moved-checkout",
    status: "hibernated",
    hibernation: { sessionId: "session-armed", runtime: "terminal" as const, permissionMode: null, checkout: null, agentSessionId: "conv-armed", noteKey: "conv-armed", hibernatedAt: 1, blocker: null, failure: null },
  }));
  registry.emit("event", { type: "session_remove", id: "session-armed" });
  assert.equal(workflows.store.getBinding(binding.id)?.state, "active", "held while the task sleeps");

  // The conversation reopens in /other: the session had changed directory after the workflow
  // was armed in /repo.
  registry.applyDiscovery([discovered({ syntheticId: "session-moved", tty: "ttys32", cwd: "/other", gitRoot: "/other", repoRoot: "/other", terminals: [mkMuxHandle({ paneId: "%moved" })] })]);
  const changed = workflows.followResumedConversation("session-armed", "conv-armed", registry.getSession("session-moved")!);
  assert.deepEqual(changed, [binding.id]);
  const detached = workflows.store.getBinding(binding.id);
  assert.equal(detached?.state, "orphaned", "detached, so the workflow reads as needing reattachment");
  assert.equal(detached?.sessionId, null, "and no longer claims the stopped session");
  await workflows.stop();
});

async function startRepairRun(
  t: TestContext, label: string, maxRepairRounds: number, judgeRepairPolicy?: WorkflowJudgeRepairPolicy,
) {
  const registry = new Registry();
  registry.applyDiscovery([discovered({ syntheticId: `repair-${label}-session`, tty: "ttys5" })]);
  const personas = new PersonaManager(registry);
  const fake: LlmRunner = {
    id: "claude",
    label: "fake",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run(prompt) {
      if (prompt.includes("Review only after the first judge") || prompt.includes("Approve the final repair")) {
        return JSON.stringify({
          verdict: "pass", summary: "Reviewed and accepted", confidence: 1,
          approvalDetails: { reason: "Complete", evidence: [{ kind: "goal", quote: "Immutable goal" }] },
        });
      }
      return JSON.stringify({
        verdict: "fail",
        summary: "Needs changes",
        requestedChanges: [{
          basis: "substantive",
          title: "Fix it",
          rationale: "Not complete",
          evidence: [{ kind: "goal", quote: "Immutable goal" }],
        }],
        confidence: 1,
      });
    },
  };
  const workflows = new WorkflowManager(registry, personas.store, {
    engine: {
      runnerFor: () => fake,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
      retryBaseMs: 1,
    },
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Immutable goal", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "abc",
          diffFingerprint: "unchanged",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [" M file.ts"],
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
          headSha: "abc",
          transcriptPath: null,
          transcriptSize: 1,
          repositoryFingerprint: "repository",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
  });
  workflows.start();
  t.after(() => workflows.stop());
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    personas,
    workflows,
  });
  async function post<T>(path: string, data: object, status = 200): Promise<T> {
    const response = await request(app, path, data);
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<T>;
  }
  const first = await post<{ id: string }>("/api/personas", {
    name: `First judge ${label}`, guidanceMarkdown: "Review the evidence.",
    runner: "claude", model: "fake",
  }, 201);
  const second = await post<{ id: string }>("/api/personas", {
    name: `Second judge ${label}`, guidanceMarkdown: "Review only after the first judge",
    runner: "claude", model: "fake",
  }, 201);
  const { workflow } = await post<{ workflow: { id: string } }>("/api/workflows", {
    name: `Repair budget ${label}`,
    bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds, judgeRepairPolicy },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "persona", kind: "persona", personaId: first.id, position: { x: 100, y: 0 } },
        { id: "second", kind: "persona", personaId: second.id, position: { x: 200, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 300, y: 0 } },
      ],
      edges: [
        { id: "s-p", source: "session", sourcePort: "submitted", target: "persona", targetPort: "activate" },
        { id: "p-pass", source: "persona", sourcePort: "pass", target: "second", targetPort: "activate" },
        { id: "p-fail", source: "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "second-pass", source: "second", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "second-fail", source: "second", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  }, 201);
  const { version } = await post<{ version: { id: string } }>(
    `/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 },
  );
  const binding = await post<{ id: string }>("/api/workflow-bindings", {
    workflowVersionId: version.id, sessionId: `repair-${label}-session`,
  }, 201);
  const { run: { id: runId } } = await post<{ run: { id: string } }>(
    `/api/workflow-bindings/${binding.id}/submit`, { requestId: "initial" }, 202,
  );
  const waitFor = async (status: string): Promise<void> => {
    const started = Date.now();
    while (workflows.store.getRun(runId)?.status !== status) {
      if (Date.now() - started > 3_000) throw new Error(`timed out waiting for ${status}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  await waitFor("waiting_for_session");

  const base = `/api/workflow-runs/${runId}`;
  const resubmit = async (requestId: string, resubmitUnchanged = true) =>
    request(app, `${base}/resubmit`, { requestId, resubmitUnchanged });
  return { app, workflows, binding, runId, base, waitFor, resubmit, post };
}

test("resubmit fingerprints are durable, unchanged confirmation reuses its trigger, and Persona fails cannot use infrastructure retry", async t => {
  const { app, workflows, binding, runId, waitFor } = await startRepairRun(
    t, "workflow-cap", 1, { maxRounds: 3, exhaustion: "pause" },
  );
  const unchanged = await request(app, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "repair-1",
    resubmitUnchanged: false,
  });
  assert.equal(unchanged.status, 409);
  const refused = workflows.store.submissionByTrigger(`manual:${binding.id}:repair-1`);
  assert.equal(refused?.status, "failed");

  const repeatedRefusal = await request(app, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "repair-1",
    resubmitUnchanged: false,
  });
  assert.equal(repeatedRefusal.status, 409);

  const confirmed = await request(app, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "repair-1",
    resubmitUnchanged: true,
  });
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json() as { submission: { id: string } }).submission.id, refused?.id);
  await waitFor("waiting_for_session");
  assert.equal(workflows.store.getSubmission(refused!.id)?.status, "waiting_for_session");
  assert.equal(workflows.store.listSubmissions(runId).length, 2);
  assert.equal(workflows.store.listAttempts(refused!.id).filter((attempt) => attempt.nodeId === "persona").length, 1);

  const wrongRetry = await request(app, `/api/workflow-runs/${runId}/retry`, {
    requestId: "not-infra",
  });
  assert.equal(wrongRetry.status, 409);
  assert.equal((await wrongRetry.json() as { code: string }).code, "workflow_not_infrastructure_failure");

  const overLimit = await request(app, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "repair-2",
    resubmitUnchanged: true,
  });
  assert.equal(overLimit.status, 409);
  assert.equal((await overLimit.json() as { code: string }).code, "workflow_round_limit");
  assert.partialDeepStrictEqual(workflows.store.getRun(runId), {
    status: "blocked", currentPhase: "round_limit", maxRepairRounds: 1,
  });
  const submissions = workflows.store.listSubmissions(runId);
  assert.deepEqual(submissions.map(({ round }) => round).sort(), [1, 2]);
  for (const submission of submissions) {
    const attempts = workflows.store.listAttempts(submission.id);
    const judges = attempts.filter(attempt => attempt.nodeId === "persona");
    assert.equal(judges.length, 1);
    assert.partialDeepStrictEqual(judges[0], { verdict: { verdict: "fail" } });
    assert.ok(!attempts.some(attempt => attempt.nodeId === "second"));
  }
});

test("a published default judge budget skips after five failed repairs and runs the downstream judge", async t => {
  const { workflows, binding, runId, waitFor, resubmit } = await startRepairRun(t, "default", 15);
  assert.deepEqual(workflows.store.getBinding(binding.id)?.judgeRepairPolicy, { maxRounds: 5, exhaustion: "skip" });
  for (let repair = 1; repair <= 5; repair++) {
    const response = await resubmit(`default-repair-${repair}`);
    assert.equal(response.status, 200, await response.clone().text());
    await waitFor(repair === 5 ? "completed" : "waiting_for_session");
    const submission = workflows.store.latestSubmission(runId)!;
    assert.equal(submission.round, repair + 1);
    const attempts = workflows.store.listAttempts(submission.id);
    if (repair < 5) {
      assert.partialDeepStrictEqual(attempts.find(attempt => attempt.nodeId === "persona"), { verdict: { verdict: "fail" } });
      assert.ok(!attempts.some(attempt => attempt.nodeId === "second"));
    } else {
      assert.partialDeepStrictEqual(attempts.find(attempt => attempt.nodeId === "persona"), {
        output: { judgeRepairSkip: 5 }, state: "completed",
      });
      const downstream = attempts.filter(attempt => attempt.nodeId === "second");
      assert.equal(downstream.length, 1);
      assert.partialDeepStrictEqual(downstream[0], { verdict: { verdict: "pass" } });
    }
  }
});

test("a verdict earned on the judge's final allowed repair reaches the downstream judge", async t => {
  const policy = { maxRounds: 1, exhaustion: "pause" } as const;
  const { workflows, binding, runId, base, waitFor, resubmit, post } = await startRepairRun(t, "earned-pass", 5, policy);
  assert.deepEqual(workflows.store.getBinding(binding.id)?.judgeRepairPolicy, policy);
  const initial = workflows.store.latestSubmission(runId)!;
  assert.partialDeepStrictEqual(workflows.store.latestAttemptForNode(initial.id, "persona"), { verdict: { verdict: "fail" } });
  await post(`${base}/set-persona-directive`, {
    requestId: "approve-final", nodeId: "persona", feedback: "Approve the final repair",
  });
  const response = await resubmit("final-repair");
  assert.equal(response.status, 200, await response.clone().text());
  await waitFor("completed");
  const repair = workflows.store.latestSubmission(runId)!;
  assert.equal(repair.round, 2);
  const approved = workflows.store.latestAttemptForNode(repair.id, "persona")!;
  assert.partialDeepStrictEqual(approved, { state: "completed", runner: "claude", verdict: { verdict: "pass" } });
  assert.ok(!Object.hasOwn(approved.output as object ?? {}, "judgeRepairPause"));
  assert.ok(!Object.hasOwn(approved.output as object ?? {}, "judgeRepairSkip"));
  assert.deepEqual(workflows.store.listReceipts(repair.id).filter(receipt => receipt.sourceAttemptId === approved.id)
    .map(receipt => receipt.edgeId), ["p-pass"]);
  const downstream = workflows.store.listAttempts(repair.id).filter(attempt => attempt.nodeId === "second");
  assert.equal(downstream.length, 1);
  assert.partialDeepStrictEqual(downstream[0], { verdict: { verdict: "pass" } });
});

test("repeated persisted verdicts and recovered evidence segments spend each judge round once", async t => {
  const { workflows, runId, waitFor, resubmit } = await startRepairRun(
    t, "distinct-rounds", 5, { maxRounds: 2, exhaustion: "skip" },
  );
  const initial = workflows.store.latestSubmission(runId)!;
  const failed = workflows.store.latestAttemptForNode(initial.id, "persona")!;
  const segmentId = `${initial.id}-recovered`;
  const db = openDb();
  assert.equal(db.prepare(`
    INSERT INTO workflow_submissions (
      id, run_id, round, segment, parent_submission_id, refinement_reason, mode, trigger_source,
      trigger_key, evidence_group_key, evidence_fingerprint, context_json, evidence_json, status, created_at, updated_at
    )
    SELECT ?, run_id, round, segment + 1, id, 'evidence_recovery', mode, trigger_source,
      ?, evidence_group_key, evidence_fingerprint, context_json, evidence_json, status, created_at + 1, updated_at + 1
    FROM workflow_submissions WHERE id = ?
  `).run(segmentId, `evidence-recovery:${segmentId}`, initial.id).changes, 1);
  const copy = db.prepare(`
    INSERT INTO workflow_node_attempts (
      id, submission_id, node_id, attempt, state, persona_snapshot_json, runner_id, model_id,
      verdict_json, output_json, input_fingerprint, created_at, updated_at, started_at, finished_at
    )
    SELECT ?, ?, node_id, attempt + ?, state, persona_snapshot_json, runner_id, model_id,
      verdict_json, output_json, input_fingerprint, created_at, updated_at, started_at, finished_at
    FROM workflow_node_attempts WHERE id = ?
  `);
  assert.equal(copy.run(`${failed.id}-retry`, initial.id, 1, failed.id).changes, 1);
  assert.equal(copy.run(`${failed.id}-recovered`, segmentId, 0, failed.id).changes, 1);
  assert.equal(workflows.store.failedJudgeRoundsBefore(runId, "persona", 2), 1);

  for (const [index, status] of [[1, "waiting_for_session"], [2, "completed"]] as const) {
    const response = await resubmit(`counted-repair-${index}`);
    assert.equal(response.status, 200, await response.clone().text());
    await waitFor(status);
    const repair = workflows.store.latestSubmission(runId)!;
    assert.equal(repair.round, index + 1);
    const first = workflows.store.latestAttemptForNode(repair.id, "persona")!;
    const second = workflows.store.latestAttemptForNode(repair.id, "second");
    if (index === 1) {
      assert.partialDeepStrictEqual(first, { state: "completed", verdict: { verdict: "fail" }, runner: "claude" });
      assert.equal(second, null);
    } else {
      assert.partialDeepStrictEqual(first, { state: "completed", output: { judgeRepairSkip: 2, originalVerdict: { verdict: "fail" } } });
      assert.partialDeepStrictEqual(second, { state: "completed", verdict: { verdict: "pass" } });
    }
  }
});

test("Gemini (Antigravity) SDK sessions allow Foreman Complete dispatch, binding, and external policy checks", async () => {
  const graph: PublishedWorkflowGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [
      {
        id: "end",
        source: "session",
        sourcePort: "submitted",
        target: "end",
        targetPort: "terminal",
      },
    ],
  };
  seedRuntimeVersion("gemini-fc", graph);
  setForemanConfig({ enabled: true });
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled: true }).ok, true);
  const registry = new Registry();
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  workflows.start();
  try {
    // Gemini has hooks: null and runs SDK-only over Antigravity ACP; its driver emits turn_done.
    assert.equal(workflows.dispatchWorkflowBlock("w-gemini-fc", "gemini"), null);
    assert.equal(
      workflows.externalBindingIssue(
        { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 1 },
        "/repo",
        ["gemini"],
      ),
      null,
    );

    registry.registerSdkSession({
      id: "sdk:gemini-fc",
      agent: "gemini",
      name: "gemini-work",
      cwd: "/repo",
      gitBranch: "feature",
      gitRoot: "/repo",
      repoRoot: "/repo",
    });
    registry.applyDriverEvent("sdk:gemini-fc", {
      kind: "bound",
      agentSessionId: "agy-conv-fc",
      transcriptPath: null,
      modelId: "gemini-4-neon-high",
      pid: 4242,
    });

    registry.upsertTask(mkTask({
      id: "task-gemini-fc",
      agent: "gemini",
      status: "running",
      sessionId: "sdk:gemini-fc",
      workflowId: "w-gemini-fc",
    }));

    const binding = workflows.store.activeBindingForNote("agy-conv-fc");
    assert.ok(binding, "expected dispatched Gemini SDK task to arm its Foreman Complete workflow");
    assert.equal(binding.workflowVersionId, "v-gemini-fc");
    assert.equal(binding.triggerMode, "foreman_complete");

    // A terminal session on a hookless harness still cannot detect the Foreman Complete boundary.
    registry.applyDiscovery([
      discovered({
        syntheticId: "session-gemini-terminal",
        agent: "gemini",
        tty: "ttys-gemini",
      }),
    ]);
    const terminalBinding = workflows.createBinding({
      workflowVersionId: "v-gemini-fc",
      sessionId: "session-gemini-terminal",
      triggerMode: "foreman_complete",
    });
    assert.equal(terminalBinding.ok, false);
    if (!terminalBinding.ok) {
      assert.equal(terminalBinding.reason, "unsupported_mode");
      assert.match(terminalBinding.message, /Foreman Complete requires a work queue and completion boundary detection/);
    }

    assert.equal(workflows.archiveBinding(binding.id).ok, true);
  } finally {
    await workflows.stop();
    applyFeatureFlagIntent({ kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled: false });
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
    setForemanConfig({ enabled: false });
  }
});
