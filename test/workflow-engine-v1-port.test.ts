import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { after } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { defineWorkflowEnginePortTests } from "./helpers/workflow-engine-port.ts";

const home = tempDir("mission-workflow-engine-v1-port-");
process.env.MISSION_HOME = home;

const { closeDb, inTransaction, openDb } = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { V1WorkflowEngineAdapter } = await import("../src/server/workflow-engines/v1-adapter.ts");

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
    pid: 1000 + id.length,
    tty: `ttys-${id}`,
    terminals: [],
    startedAt: 1,
    agentSessionId,
  } as DiscoveredSession;
}

function seedPublishedV1Workflow(suffix: string): { workflowId: string; versionId: string } {
  const db = openDb();
  const workflowId = `w-port-${suffix}`;
  const versionId = `v-port-${suffix}`;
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
     ) VALUES (?, 'v1', NULL, ?, ?, '', ?, '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(workflowId, `Port Workflow ${suffix}`, `port workflow ${suffix}`, graph, defaults, versionId);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(versionId, workflowId, graph, defaults);
  return { workflowId, versionId };
}

defineWorkflowEnginePortTests("V1WorkflowEngineAdapter", () => {
  const suffix = randomUUID();
  const registry = new Registry();
  const store = new WorkflowStore();
  const manager = new WorkflowManager(registry, store);
  const port = new V1WorkflowEngineAdapter(manager);

  const primary = seedPublishedV1Workflow(`${suffix}-a`);
  const secondary = seedPublishedV1Workflow(`${suffix}-b`);

  const cwd = `/repo/port-${suffix}`;
  const sourceNative = `native-src-${suffix}`;
  registry.applyDiscovery([
    discovered(`s-src-${suffix}`, sourceNative, cwd),
    discovered(`s-xfer-${suffix}`, sourceNative, cwd),
    discovered(`s-wake-${suffix}`, sourceNative, cwd),
  ]);
  const session = registry.getSession(`s-src-${suffix}`)!;
  const transferTarget = registry.getSession(`s-xfer-${suffix}`)!;
  const wakeTarget = registry.getSession(`s-wake-${suffix}`)!;
  const noteKey = noteKeyFor(session);

  return {
    engine: "v1",
    port,
    workflowId: primary.workflowId,
    workflowVersionId: primary.versionId,
    otherWorkflowId: secondary.workflowId,
    session,
    noteKey,
    transferTarget,
    wakeTarget,
    bindingInput: (overrides) => ({
      sessionId: session.id,
      workflowVersionId: primary.versionId,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 3,
      ...overrides,
    }),
    seedOpenRun: (bindingId) => {
      const binding = store.getBinding(bindingId)!;
      const runId = `run-${randomUUID()}`;
      const submissionId = `sub-${randomUUID()}`;
      const now = Date.now();
      store.createInitialSubmission(
        {
          id: runId,
          binding,
          intent: FIXTURE_RUN_INTENT,
          triggerSource: "manual",
          triggerKey: `trigger-${runId}`,
          now,
        },
        {
          id: submissionId,
          triggerSource: "manual",
          triggerKey: `trigger-${runId}`,
          context: {},
          evidence: {},
          now,
        },
      );
      store.setSubmissionState(submissionId, "completed", now + 1);
      store.setRunState(runId, "blocked", "delivery_refused", null, now + 1);
      registry.initializeWorkflowRuns("v1", manager.runs());
      return runId;
    },
    inTransaction,
    cleanup: async () => {
      await port.stop();
    },
  };
});
