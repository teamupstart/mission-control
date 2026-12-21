import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerEvent } from "../src/shared/types.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: a conversation's ARMED workflow is a different fact from its runs, and it
// is the fact every "is a review coming" surface reads. Under the `foreman_complete` trigger a
// binding exists for the whole working life of a session before any run does, so a fleet that
// only streamed runs reported every armed session as unarmed - which is exactly how an
// operator came to believe a dispatch had attached the wrong workflow.

const home = tempDir("mission-workflow-binding-sse-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID, builtinWorkflowVersionId } = await import(
  "../src/shared/builtin-workflow.ts"
);

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ],
  edges: [],
};
const DEFAULTS = JSON.stringify({
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 5,
});

function discovered(n: number): DiscoveredSession {
  return {
    syntheticId: `session-${n}`,
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: n,
    tty: `ttys${n}`,
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession;
}

function seedOperatorWorkflow(): void {
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('w', 'Review', 'review', '', ?, '{"kind":"none"}', ?, 1, 'v', NULL, 1, 1)`,
  ).run(JSON.stringify(GRAPH), DEFAULTS);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('v', 'w', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(GRAPH), DEFAULTS);
}

function insertBinding(store: InstanceType<typeof WorkflowStore>, workflowVersionId: string) {
  return store.insertBinding({
    id: "b",
    workflowVersionId,
    noteKey: "note",
    sessionId: "session",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "foreman_complete",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
}

test("an armed binding rides the snapshot with no run in existence", () => {
  clearWorkflowTables(db);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  insertBinding(store, "v");
  const registry = new Registry();
  new PersonaManager(registry, store);
  new WorkflowManager(registry, store);

  const summaries = registry.snapshot().workflowBindingSummaries;
  assert.equal(summaries.length, 1);
  assert.equal(registry.snapshot().workflowRunSummaries.length, 0, "no run exists yet");
  assert.equal(summaries[0]?.workflowName, "Review");
  assert.equal(summaries[0]?.workflowVersion, 1);
  assert.equal(summaries[0]?.workflowId, "w");
  assert.equal(summaries[0]?.sessionId, "session");
  assert.equal(summaries[0]?.state, "active");
  // Compact: the graph and the binding's captured session facts stay on HTTP.
  assert.equal("graph" in summaries[0]!, false);
  assert.equal("sessionCwd" in summaries[0]!, false);
});

test("an orphaned or paused binding stays on the stream, carrying its state", () => {
  // The documented rule for the session chip is that it names only an ACTIVE binding and falls
  // back to the offer otherwise, because an orphaned or paused row will not run at completion.
  // That rule is a CLIENT-side filter, which only works if the daemon keeps publishing these
  // rows: they are not archived, the bind dialog reattaches them, and a stream that dropped
  // them would take the repair path with it. Archived is the only state that leaves.
  clearWorkflowTables(db);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  insertBinding(store, "v");

  /** What a browser opening or reconnecting right now would receive. */
  const streamed = (): ReturnType<typeof store.listBindingSummaries> => {
    const registry = new Registry();
    new PersonaManager(registry, store);
    new WorkflowManager(registry, store);
    return registry.snapshot().workflowBindingSummaries;
  };

  store.orphanBinding("b", "session_disappeared");
  assert.equal(store.bindingSummary("b")?.state, "orphaned");
  assert.equal(store.bindingSummary("b")?.workflowName, "Review", "still names its workflow");
  assert.deepEqual(
    streamed().map((summary) => [summary.id, summary.state]),
    [["b", "orphaned"]],
    "an orphaned binding reaches the browser, which is what makes reattach reachable",
  );

  store.pauseBinding("b", "conversation_changed");
  assert.deepEqual(
    streamed().map((summary) => [summary.id, summary.state]),
    [["b", "paused"]],
    "a paused binding reaches the browser too",
  );

  // And the one state that does NOT, so this test cannot pass by never filtering anything.
  store.archiveBindingAndCancel("b", 400);
  assert.deepEqual(streamed(), [], "archived is the only state that leaves the stream");
});

test("a session reset takes its binding off the stream, not just its runs", () => {
  // What is at stake: reset deletes the note key's runs AND its bindings in one transaction,
  // but only the runs were retired from the registry. The binding row was gone while the
  // stream went on publishing it, so a reset session's chip kept naming a workflow that no
  // longer existed and could never run - a promise about a review, made out of a deleted row.
  clearWorkflowTables(db);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  insertBinding(store, "v");
  const registry = new Registry();
  new PersonaManager(registry, store);
  new WorkflowManager(registry, store);
  assert.equal(registry.snapshot().workflowBindingSummaries.length, 1, "armed before the reset");

  // The same entry point a session reset uses; the manager registers its cleanup here.
  registry.clearWorkflowState("note");

  assert.deepEqual(
    registry.snapshot().workflowBindingSummaries,
    [],
    "the stream stops naming a binding whose row was deleted",
  );
  assert.equal(store.getBinding("b"), null, "and the row really is gone");
});

test("a publish failure is not reported as a UNIQUE conflict", () => {
  // The insert's try/catch exists to translate one SQLite failure - the UNIQUE constraint on an
  // active note key - into a typed conflict. Publishing inside it meant any throw from the
  // stream was read through that lens: the caller would be told "this conversation already has
  // an active workflow binding" while the row was durably committed, and the retry that advice
  // invites would then hit the very conflict the response invented.
  clearWorkflowTables(db);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  const registry = new Registry();
  new PersonaManager(registry, store);
  const manager = new WorkflowManager(registry, store);
  registry.applyDiscovery([discovered(9)]);
  const liveSessionId = registry.snapshot().sessions.find((s) => s.state !== "exited")?.id;
  assert.ok(liveSessionId, "discovery produced a live session");

  // A stream that throws. The message deliberately contains UNIQUE, which is the exact way a
  // shared catch would misclassify it.
  registry.upsertWorkflowBinding = () => {
    throw new Error("stream exploded: UNIQUE something");
  };

  assert.throws(
    () => manager.createBinding({
      workflowVersionId: "v",
      sessionId: liveSessionId,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
    }),
    /stream exploded/,
    "the publish failure surfaces as itself rather than as a conflict result",
  );
  // And the row is really there, which is what made the old lie unsafe: it reported a failure
  // over a committed binding, and the retry it invited would have hit a real conflict.
  const committed = store.listBindings()
    .filter((binding) => binding.sessionId === liveSessionId && binding.state === "active");
  assert.deepEqual(
    committed.map((binding) => binding.workflowVersionId),
    ["v"],
    "the binding was committed even though the publish threw",
  );
});

test("a built-in binding names its workflow, which no SQL join can reach", () => {
  clearWorkflowTables(db);
  const store = new WorkflowStore(db);
  // The shipped review workflow has no `workflow_definitions` or `workflow_versions` row, so a
  // join-only resolution reports the workflow every dispatch arms as a deleted version. This
  // is the case that rendered as "builtin-" everywhere it was shown.
  insertBinding(store, builtinWorkflowVersionId("no-mistakes-review", 8));
  const registry = new Registry();
  new PersonaManager(registry, store);
  new WorkflowManager(registry, store);

  const summary = registry.snapshot().workflowBindingSummaries[0];
  assert.equal(summary?.workflowName, "No-Mistakes Review (High Rigor)");
  assert.equal(summary?.workflowVersion, 8);
  assert.equal(summary?.workflowId, NO_MISTAKES_REVIEW_WORKFLOW_ID);
  assert.notEqual(summary?.workflowName, "Missing workflow version");
});

test("archiving clears failed run attention without republishing a removed run", async t => {
  clearWorkflowTables(db);
  overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  const binding = insertBinding(store, "v");
  // A failure is terminal. Archive publishes the binding without also cancelling and
  // publishing the run, so only the binding change can clear the cached verdict.
  for (const id of ["removed", "retained"]) {
    const triggerKey = `manual:b:${id}`;
    store.createInitialSubmission(
      { id, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey, now: 2 },
      { id: `sub-${id}`, triggerSource: "manual", triggerKey, context: {}, evidence: {}, now: 2 },
    );
    store.setRunState(id, "failed", "failed_outcome", { outcome: "fail" }, 3);
  }
  const registry = new Registry();
  const session = mkSession({ id: "session", agentSessionId: "note", state: "idle" });
  t.mock.method(registry, "getSession", (id: string) => id === session.id ? session : undefined);
  new PersonaManager(registry, store);
  const manager = new WorkflowManager(registry, store);
  manager.start();
  try {
    assert.deepEqual(registry.workflowRunSummaries().map(run => run.attention?.need), ["failed", "failed"]);
    registry.removeWorkflowRun("removed");
    assert.ok(manager.archiveBinding(binding.id, 4).ok);
    assert.deepEqual(registry.workflowRunSummaries().map(run => [run.id, run.bindingState, run.attention]),
      [["retained", "archived", null]]);
  } finally {
    await manager.stop();
  }
});

test("binding summaries converge through snapshot, incremental SSE, and reconnect", () => {
  clearWorkflowTables(db);
  seedOperatorWorkflow();
  const store = new WorkflowStore(db);
  const registry = new Registry();
  new PersonaManager(registry, store);
  const manager = new WorkflowManager(registry, store);
  registry.applyDiscovery([discovered(3)]);
  // Read the id back rather than assuming it: discovery owns session identity, and a
  // hard-coded synthetic id silently becomes "not live" the moment correlation changes.
  const liveSessionId = registry.snapshot().sessions.find((s) => s.state !== "exited")?.id;
  assert.ok(liveSessionId, "discovery produced a live session");

  const events: ServerEvent[] = [];
  const unsubscribe = registry.subscribe((event) => events.push(event));
  // Publishing one binding must not re-read the whole table, the same property
  // `workflow-sse.test.ts` pins for runs: this fires on every arm, and a table scan per arm is
  // how a stream stops being compact.
  const listBindingSummaries = store.listBindingSummaries;
  store.listBindingSummaries = () => {
    throw new Error("incremental publication scanned the whole binding table");
  };
  let created;
  try {
    created = manager.createBinding({
      workflowVersionId: "v",
      sessionId: liveSessionId,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
    });
  } finally {
    store.listBindingSummaries = listBindingSummaries;
  }
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;

  const upserts = events.filter((event) => event.type === "workflow_binding_upsert");
  assert.equal(upserts.length, 1, "arming publishes exactly once");

  // Archiving RETIRES the binding from the stream rather than upserting a dead one: every
  // consumer asks "what is this armed with", and an archived binding is not an answer.
  manager.archiveBinding(created.value.id, 300);
  unsubscribe();
  assert.equal(
    events.some((event) => event.type === "workflow_binding_remove"),
    true,
    "archive removes rather than upserts",
  );
  assert.equal(registry.snapshot().workflowBindingSummaries.length, 0);

  // A browser reconnecting mid-stream must land on the same catalog the events built.
  const reconnect = new Registry();
  new PersonaManager(reconnect, store);
  new WorkflowManager(reconnect, store);
  assert.deepEqual(
    reconnect.snapshot().workflowBindingSummaries,
    registry.snapshot().workflowBindingSummaries,
  );
});
