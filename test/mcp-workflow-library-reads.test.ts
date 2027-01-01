// `workflow_library` reads end to end: a stdio MCP client, the real daemon routes and SQLite.
// Phase 1 of docs/plans/mcp-workflow-authoring/: every read operation, the C2 refusals, and
// `PersonaManager.uses` (C4). Phase 2 adds the C5 warnings to `validate` and `get_workflow`.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";
import { LOCAL_INSPECTOR_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { NEW_WORKFLOW_DRAFT } from "../src/shared/protocol.ts";
import { DEFAULT_WORKFLOW_BINDING_DEFAULTS, WORKFLOW_BODY_MAX_BYTES, type WorkflowDraftGraph } from "../src/shared/workflow.ts";
import { compileStages } from "../src/shared/workflow-stages.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";

const home = tempDir("mission-mcp-workflow-library-");
process.env.MISSION_HOME = home;
// Reserve the fixture's port before importing runtime constants, so the daemon and its MCP
// children agree on it.
const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const reservedAddress = reservation.address();
assert.ok(reservedAddress && typeof reservedAddress !== "string");
const port = reservedAddress.port;
await new Promise<void>((resolve, reject) => reservation.close((err) => err ? reject(err) : resolve()));
process.env.MISSION_PORT = String(port);

const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowCommandManager } = await import("../src/server/workflows/commands.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { registerWorkflowLibraryMcpRoute } = await import("../src/server/workflows/library-mcp.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const db = await import("../src/server/db.ts");
after(() => rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true }));
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

type Reply = { ok: boolean; code?: string; message?: string; issues?: Array<{ path: string; message: string }> } & Record<string, any>;

async function fixture(t: TestContext, credentialLocator?: string) {
  const registry = new Registry();
  const releaseCredentials = maintainScoutSessionCredentials(registry);
  const caller = registry.registerSdkSession({ id: `sdk:library-caller-${randomUUID()}`,
    agent: "claude", name: "Library reader", cwd: home, agentSessionId: `native-${randomUUID()}` });
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const app = buildApp({ registry, workflows, personas, sessionActions, workflowCommands: new WorkflowCommandManager(registry, workflows.store),
    tasks: new TaskManager(registry), queues: new QueueManager(registry), reviews: new ReviewManager(registry) });
  const server = serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  const client = new Client({ name: "workflow-library-test", version: "1" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await workflows.stop();
    releaseCredentials();
  });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: { ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(port),
      MISSION_SCOUT_SESSION_LOCATOR: credentialLocator ?? sessionScoutCredentialLocator(caller.id) } as Record<string, string>,
    stderr: "pipe" }));
  /** One `workflow_library` call: the parsed reply and whether MCP marked it an error. */
  async function library(operation: string, input?: Record<string, unknown>): Promise<Reply & { isError: boolean }> {
    const result = await client.callTool({ name: "workflow_library", arguments: { operation, ...(input ? { input } : {}) } });
    const text = (result.content as Array<{ type: string; text: string }>).map((item) => item.text).join("\n");
    const body = JSON.parse(text) as Reply;
    assert.equal(Boolean(result.isError), !body.ok, text);
    return { ...body, isError: Boolean(result.isError) };
  }
  const credential = () => readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim();
  return { registry, caller, workflows, personas, sessionActions, app, library, credential };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A custom workflow with a two-member stage and a single stage, published once. */
function seedWorkflow(f: Fixture, personaId: string, name = `Library ${randomUUID().slice(0, 8)}`) {
  const draft: WorkflowDraftGraph = compileStages({
    sessionId: "session", endId: "end", endOutcome: "Complete",
    stages: [
      { kind: "evaluation", joinId: "join", members: [
        { nodeId: "reviewer", kind: "persona", personaId },
        { nodeId: "tests", kind: "check", slot: "test" },
      ] },
      { kind: "evaluation", joinId: null, members: [{ nodeId: "lint", kind: "check", slot: "lint" }] },
    ],
  }, NEW_WORKFLOW_DRAFT);
  const created = f.workflows.create({ name, description: "A workflow read through MCP.", draft,
    completionPolicy: { kind: "none" }, bindingDefaults: DEFAULT_WORKFLOW_BINDING_DEFAULTS });
  assert.ok(created.ok);
  const published = f.workflows.publish(created.workflow.id, created.workflow.draftRevision);
  assert.ok(published.ok);
  f.workflows.store.insertBinding({ id: `binding-${randomUUID()}`, workflowVersionId: published.version.id,
    noteKey: randomUUID(), sessionId: randomUUID(), sessionAgent: "claude", sessionName: "Bound", sessionCwd: "/repo",
    sessionRepoRoot: "/repo", repoRoot: "/repo", triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
  return { workflow: published.workflow, version: published.version };
}

function seedPersona(f: Fixture, name = `Reader ${randomUUID().slice(0, 8)}`) {
  const created = f.personas.create({ name, description: "Reads diffs.", guidanceMarkdown: "# Review\nRead carefully.\n", runner: null, model: null });
  assert.ok(created.ok);
  return created.persona;
}

test("with the flag on, describe and every read work for a custom workflow and a built-in", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { workflow, version } = seedWorkflow(f, persona.id);

  const index = await f.library("describe");
  assert.deepEqual(index.operations.map((entry: { name: string }) => entry.name).slice(0, 3), ["describe", "list_workflows", "get_workflow"]);
  const described = await f.library("describe", { operation: "validate" });
  assert.equal(described.operation.gate, "read");
  assert.equal(described.operation.input.type, "object");

  const listed = await f.library("list_workflows", { query: workflow.name });
  assert.deepEqual(listed.workflows.map((entry: { id: string }) => entry.id), [workflow.id]);
  assert.equal(listed.workflows[0].publishedVersion, 1);
  assert.equal(listed.nextCursor, null);
  const first = await f.library("list_workflows", { limit: 1 });
  assert.equal(first.workflows.length, 1);
  assert.ok(first.nextCursor, "a full page offers the next one");
  const second = await f.library("list_workflows", { limit: 1, cursor: first.nextCursor });
  assert.notEqual(second.workflows[0].id, first.workflows[0].id, "the next page continues after the first");

  const read = await f.library("get_workflow", { workflowId: workflow.id });
  assert.equal(read.workflow.draftRevision, workflow.draftRevision);
  assert.equal(read.workflow.publishedVersion, 1);
  assert.deepEqual(read.draft.stages.map((stage: { members: Array<{ nodeId: string }> }) => stage.members.map((member) => member.nodeId)), [["reviewer", "tests"], ["lint"]]);
  assert.equal(read.draft.stages[0].members[0].name, persona.name);
  assert.deepEqual(read.draft.pipelineView, { available: true, blockers: [] });
  assert.equal(read.draft.graph, undefined, "compact reads carry no graph");
  assert.equal(read.validation.valid, true);
  assert.deepEqual(read.usage.bindingsByVersion, [{ version: 1, bindings: 1 }]);
  assert.deepEqual(read.versions.map((entry: { version: number; current: boolean }) => [entry.version, entry.current]), [[1, true]]);
  const full = await f.library("get_workflow", { workflowId: workflow.id, detail: "full" });
  assert.equal(full.draft.graph.nodes.length, workflow.draft.nodes.length);

  const frozen = await f.library("get_version", { workflowId: workflow.id, version: 1 });
  assert.equal(frozen.version.id, version.id);
  assert.equal(frozen.version.current, true);
  assert.deepEqual(frozen.snapshots.personas.map((entry: { sourcePersonaId: string; outdated: boolean }) => [entry.sourcePersonaId, entry.outdated]), [[persona.id, false]]);
  // Editing the Persona the version froze marks its snapshot outdated.
  assert.ok(f.personas.update(persona.id, { expectedRevision: persona.revision, guidanceMarkdown: "# Review\nRead twice.\n" }).ok);
  const stale = await f.library("get_version", { workflowId: workflow.id, version: 1 });
  assert.equal(stale.snapshots.personas[0].outdated, true);

  const builtin = await f.library("get_workflow", { workflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID });
  assert.equal(builtin.workflow.builtin, true);
  assert.ok(builtin.versionCount >= 1);
  const builtinVersion = await f.library("get_version", { workflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, version: builtin.versions[0].version });
  assert.equal(builtinVersion.version.current, true);
  assert.ok(builtinVersion.snapshots.personas.length > 0);
  assert.ok(builtinVersion.snapshots.personas.every((entry: { outdated: boolean }) => entry.outdated === false));

  const stored = await f.library("validate", { workflowId: workflow.id, expectedDraftRevision: workflow.draftRevision });
  assert.equal(stored.valid, true);
  assert.deepEqual(stored.errors, []);

  const personas = await f.library("list_personas", { query: persona.name });
  assert.deepEqual(personas.personas.map((entry: { id: string }) => entry.id), [persona.id]);
  const builtinPersona = await f.library("get_persona", { personaId: "builtin:code-quality-judge" });
  assert.equal(builtinPersona.persona.builtin, true);
  assert.equal(builtinPersona.persona.guidanceMarkdown, undefined);
  assert.ok(builtinPersona.persona.guidanceBytes > 0);
  const withGuidance = await f.library("get_persona", { personaId: persona.id, includeGuidance: true });
  assert.equal(withGuidance.persona.guidanceMarkdown, "# Review\nRead twice.\n");

  const actions = await f.library("list_session_actions", {});
  const grill = actions.sessionActions.find((entry: { id: string }) => entry.id === "builtin:grill");
  assert.ok(grill);
  assert.equal(grill.editable, true);
  assert.equal(grill.addableAsStage, false, "Grill never runs as a stage");
  const grillText = await f.library("get_session_action", { sessionActionId: "builtin:grill", includeInstruction: true });
  assert.ok(grillText.sessionAction.promptMarkdown.length > 0);
  const custom = f.sessionActions.create({ name: `Wrap ${randomUUID().slice(0, 8)}`, description: "", promptMarkdown: "Wrap up.",
    requiredSkillId: null, completion: { kind: "session_turn" } });
  assert.ok(custom.ok);
  const customRead = await f.library("get_session_action", { sessionActionId: custom.action.id });
  assert.equal(customRead.sessionAction.editable, true);
  assert.equal(customRead.sessionAction.addableAsStage, true);
  assert.equal(customRead.sessionAction.promptMarkdown, undefined);

  const commands = await f.library("list_commands");
  assert.deepEqual(commands.commands.map((entry: { slot: string }) => entry.slot),
    ["test", "lint", "typecheck", "build", "documentation", "coderabbit", "inspector"]);
  const test = commands.commands.find((entry: { slot: string }) => entry.slot === "test");
  assert.equal(test.interpreter, "exit_code");
  assert.equal(test.offered, true);
});

test("validate and get_workflow return the three warnings with their locators, and they never make a draft invalid", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  overrideFeatureFlag(t, LOCAL_INSPECTOR_FLAG_ID, false);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { workflow } = seedWorkflow(f, persona.id);
  // `lint` gets a default, so only the unconfigured `test` check warns.
  const commands = new WorkflowCommandManager(f.registry, f.workflows.store);
  const lint = commands.get("lint")!;
  assert.ok(commands.replace("lint", { expectedRevision: lint.revision, defaultCommand: ["npm", "run", "lint"],
    overrides: [], maxRuns: 1, timeoutMs: null, onUnavailable: "skip", onBudgetExhausted: "skip" }).ok);
  t.after(() => {
    const current = commands.get("lint")!;
    commands.replace("lint", { expectedRevision: current.revision, defaultCommand: null,
      overrides: [], maxRuns: 1, timeoutMs: null, onUnavailable: "skip", onBudgetExhausted: "skip" });
  });
  // Version 1 froze this Persona, so editing it makes the published snapshot outdated.
  assert.ok(f.personas.update(persona.id, { expectedRevision: persona.revision, guidanceMarkdown: "# Review\nRead twice.\n" }).ok);

  type Located = { code: string; severity: string; message: string; nodeId?: string; stage?: number; member?: number };
  const codes = (items: Located[]) => items.map((item) => [item.code, item.nodeId ?? null, item.stage ?? null, item.member ?? null]);

  const stored = await f.library("validate", { workflowId: workflow.id, expectedDraftRevision: workflow.draftRevision });
  assert.equal(stored.valid, true, "warnings never make a draft invalid");
  assert.deepEqual(stored.errors, []);
  assert.deepEqual(codes(stored.warnings), [
    ["check_command_unconfigured", "tests", 0, 1],
    ["published_snapshot_outdated", null, null, null],
  ]);
  assert.ok(stored.warnings.every((item: Located) => item.severity === "warning"));
  assert.match(stored.warnings[1].message, new RegExp(persona.name));

  const read = await f.library("get_workflow", { workflowId: workflow.id });
  assert.equal(read.validation.valid, true);
  assert.deepEqual(codes(read.validation.warnings), codes(stored.warnings));

  // A candidate naming a slot this build hides warns about that slot, not about its command.
  const candidate = await f.library("validate", { workflowId: workflow.id, candidate: { stages: [
    { members: [{ persona: persona.id, nodeId: "reviewer" }, { check: "inspector", nodeId: "local" }] },
  ] } });
  assert.equal(candidate.valid, true);
  assert.deepEqual(codes(candidate.warnings), [
    ["check_slot_not_offered", "local", 0, 1],
    ["published_snapshot_outdated", null, null, null],
  ]);
  // The store's own validation, which drives publish and the list counts, stays warning-free.
  assert.equal(f.workflows.store.validateDraft(f.workflows.store.getWorkflow(workflow.id)!).diagnostics
    .some((item) => item.severity === "warning"), false);
  const listed = await f.library("list_workflows", { query: workflow.name });
  assert.equal(listed.workflows[0].warningCount, 0);
});

test("validate checks a candidate stage list and a graph with no positions, saving nothing", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { workflow } = seedWorkflow(f, persona.id);

  const stages = await f.library("validate", { workflowId: workflow.id, candidate: { stages: [
    { members: [{ persona: persona.id, nodeId: "reviewer" }, { check: "test" }] },
    { members: [{ persona: "missing-persona" }] },
  ] } });
  assert.equal(stages.valid, false);
  assert.deepEqual(stages.errors.map((error: { code: string; stage?: number; member?: number }) => [error.code, error.stage, error.member]), [["missing_persona", 1, 0]]);
  assert.equal(stages.stages[0].members[1].nodeId, "tests", "a member left without an id reuses the existing node");
  assert.equal(f.workflows.store.getWorkflow(workflow.id)!.draftRevision, workflow.draftRevision, "nothing was saved");

  const graph = await f.library("validate", { candidate: { graph: {
    nodes: [
      { id: "s", kind: "session" },
      { id: "a", kind: "persona", personaId: persona.id },
      { id: "b", kind: "check", slot: "lint" },
      { id: "e", kind: "end", outcome: "Complete" },
    ],
    edges: [
      // A fork from Session to two reviewers without a join: only Graph view can show it.
      { source: "s", sourcePort: "submitted", target: "a", targetPort: "activate" },
      { source: "s", sourcePort: "submitted", target: "b", targetPort: "activate" },
      { source: "a", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
      { source: "b", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
      { source: "a", sourcePort: "pass", target: "e", targetPort: "terminal" },
      { source: "b", sourcePort: "pass", target: "e", targetPort: "terminal" },
    ],
  } } });
  assert.equal(graph.errors.some((error: { code: string }) => error.code === "invalid_position"), false, "every position was filled");
  assert.equal(graph.pipelineView.available, false);
  assert.ok(graph.pipelineView.blockers.length > 0);
  assert.equal(graph.stages, null);

  const both = await f.library("validate", { candidate: { stages: [], graph: { nodes: [], edges: [] } } });
  assert.equal(both.code, "invalid_input");
  const conflict = await f.library("validate", { workflowId: workflow.id, expectedDraftRevision: workflow.draftRevision + 5 });
  assert.equal(conflict.code, "revision_conflict");
  assert.equal(conflict.current.draftRevision, workflow.draftRevision);
});

test("inUse counts residents and open or failed tasks, never finished ones", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const idle = seedPersona(f);
  const d = db.openDb();
  const now = Date.now();
  const resident = (id: string, name: string, personaId: string, archived: boolean) => {
    d.prepare(`INSERT INTO resident_profiles (id, name, normalized_name, revision, archived_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)`)
      .run(id, name, name.toLowerCase(), archived ? now : null, now, now);
    d.prepare(`INSERT INTO resident_profile_revisions (profile_id, revision, settings_json, created_at) VALUES (?, 1, ?, ?)`)
      .run(id, JSON.stringify({ persona: { personaId } }), now);
  };
  resident(`profile-${randomUUID()}`, "Night watch", persona.id, false);
  resident(`profile-${randomUUID()}`, "Retired watch", persona.id, true);
  for (const status of ["running", "failed", "backlog", "done", "cancelled"] as const) {
    db.upsertTask(mkTask({ id: `task-${status}-${randomUUID()}`, title: `A ${status} task`, status, personaId: persona.id }));
  }

  const read = await f.library("get_persona", { personaId: persona.id });
  assert.deepEqual(read.uses.residents.map((entry: { name: string }) => entry.name), ["Night watch"]);
  assert.deepEqual(read.uses.tasks.map((entry: { status: string }) => entry.status).sort(), ["backlog", "failed", "running"]);
  assert.deepEqual(read.persona.inUse, { residents: 1, tasks: 3 });
  assert.deepEqual(f.personas.uses(persona.id).tasks.length, 3);
  const listed = await f.library("list_personas", { query: idle.name });
  assert.deepEqual(listed.personas[0].inUse, { residents: 0, tasks: 0 });
});

test("refusals: caller, flag, operation, input and missing ids each return their code", async (t) => {
  const setFlag = overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  const f = await fixture(t);
  const off = await f.library("describe");
  assert.equal(off.code, "flag_disabled");
  const offRead = await f.library("list_workflows", {});
  assert.equal(offRead.code, "flag_disabled", "every operation is refused while the flag is off");
  setFlag(true);

  const unknown = await f.library("publish_everything", {});
  assert.equal(unknown.code, "invalid_input");
  assert.deepEqual(unknown.issues!.map((issue) => issue.path), ["operation"]);
  const bad = await f.library("get_workflow", { workflowId: "", detail: "everything" });
  assert.equal(bad.code, "invalid_input");
  assert.deepEqual(bad.issues!.map((issue) => issue.path).sort(), ["input.detail", "input.workflowId"]);
  const nested = await f.library("validate", { candidate: { stages: [{ members: [{ persona: "p", nodeId: 7 }] }] } });
  assert.equal(nested.code, "invalid_input");
  assert.ok(nested.issues!.some((issue) => issue.path.startsWith("input.candidate.stages.0")), JSON.stringify(nested.issues));
  const cursor = await f.library("list_personas", { cursor: "not-a-cursor" });
  assert.equal(cursor.code, "invalid_input");
  assert.equal((await f.library("get_workflow", { workflowId: "no-such-workflow" })).code, "not_found");
  assert.equal((await f.library("get_version", { workflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, version: 9999 })).code, "not_found");
  assert.equal((await f.library("get_persona", { personaId: "no-such-persona" })).code, "not_found");
  assert.equal((await f.library("describe", { operation: "no_such_operation" })).code, "invalid_input");
});

test("a call with the machine token but no signed session is refused as caller_required, before the flag", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  const f = await fixture(t, "not-a-private-locator");
  const refused = await f.library("describe");
  assert.equal(refused.code, "caller_required");
  // Straight at the route: no token is 401, the token alone is caller_required.
  const noToken = await f.app.request("/mcp/workflow-library", { method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ operation: "describe" }) });
  assert.equal(noToken.status, 401);
  const tokenOnly = await f.app.request("/mcp/workflow-library", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ operation: "describe" }) });
  assert.equal(tokenOnly.status, 403);
  assert.equal(((await tokenOnly.json()) as Reply).code, "caller_required");
});

test("a result larger than the stdio budget is library_result_too_large, and an oversized request is invalid_input", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  // The daemon's budget is the client's stdio buffer; a small one proves the measurement.
  const small = new Hono();
  registerWorkflowLibraryMcpRoute(small, { registry: f.registry, workflows: () => f.workflows,
    personas: () => f.personas, sessionActions: () => f.sessionActions, resultMaxBytes: 4_000 });
  const call = (operation: string, input: Record<string, unknown>) => small.request("/mcp/workflow-library", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken(), [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: f.credential() },
    body: JSON.stringify({ operation, input }) });
  const large = await call("get_workflow", { workflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, detail: "full" });
  assert.equal(large.status, 413);
  const body = (await large.json()) as Reply;
  assert.equal(body.code, "library_result_too_large");
  assert.match(body.hint ?? "", /Narrow the request/);
  const smallRead = await call("describe", { operation: "list_commands" });
  assert.equal(smallRead.status, 200, "a result inside the budget is returned");

  // A request past the body bound is refused before it is read, as invalid_input rather than 413.
  const oversized = await small.request("/mcp/workflow-library", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken(), [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: f.credential() },
    body: JSON.stringify({ operation: "describe", input: { operation: "x".repeat(WORKFLOW_BODY_MAX_BYTES) } }) });
  assert.equal(oversized.status, 400);
  assert.equal(((await oversized.json()) as Reply).code, "invalid_input");
});

test("reads say which engine a workflow has, and a V2 one shows none of V1's settings", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const name = `Twin ${randomUUID().slice(0, 8)}`;
  const { workflow: v1 } = seedWorkflow(f, persona.id, name);
  const draft: WorkflowDraftGraph = compileStages({ sessionId: "session", endId: "end", endOutcome: "Complete",
    stages: [{ kind: "evaluation", joinId: null, members: [{ nodeId: "reviewer", kind: "persona", personaId: persona.id }] }] }, NEW_WORKFLOW_DRAFT);
  const created = f.workflows.create({ name, description: "", draft, completionPolicy: { kind: "none" },
    bindingDefaults: DEFAULT_WORKFLOW_BINDING_DEFAULTS, engine: "v2" });
  assert.ok(created.ok, "V1 and V2 may share a name");
  const published = f.workflows.publish(created.workflow.id, created.workflow.draftRevision);
  assert.ok(published.ok);
  const v2 = published.workflow;

  // Reads go on when the preview is off: a workflow you made stays yours.
  for (const on of [true, false]) {
    overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, on);
    const listed = await f.library("list_workflows", { query: name });
    assert.deepEqual(Object.fromEntries(listed.workflows.map((entry: { id: string; engine: string }) => [entry.id, entry.engine])),
      { [v1.id]: "v1", [v2.id]: "v2" });
    const read = await f.library("get_workflow", { workflowId: v2.id });
    assert.equal(read.workflow.engine, "v2");
    const version = await f.library("get_version", { workflowId: v2.id, version: 1 });
    assert.equal(version.version.engine, "v2");
    for (const setting of ["completionPolicy", "resumptionPolicy", "evidenceReadinessPolicy"]) {
      assert.equal(setting in read.workflow, false, setting);
      assert.equal(setting in version.version, false, setting);
    }
  }
  const old = await f.library("get_workflow", { workflowId: v1.id });
  assert.deepEqual([old.workflow.engine, old.workflow.completionPolicy.kind], ["v1", "none"]);

  // A binding of a V2 workflow is V2's, so it is counted from what the engine reports.
  f.registry.upsertWorkflowBinding({ id: "v2-binding", workflowVersionId: published.version.id, workflowId: v2.id, workflowName: name,
    workflowVersion: 1, noteKey: "n", sessionId: null, repoRoot: null, triggerMode: "manual", deliveryMode: "preview", state: "active", updatedAt: 1 }, "v2");
  assert.deepEqual((await f.library("get_workflow", { workflowId: v2.id })).usage.bindingsByVersion, [{ version: 1, bindings: 1 }]);
});

test("validate checks a V2 candidate by V2's rules", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const stages = [{ members: [{ persona: persona.id }] }];
  assert.equal((await f.library("validate", { candidate: { stages, engine: "v2" } })).valid, true);
  const gated = await f.library("validate", { candidate: { stages, engine: "v2", completionPolicy: { kind: "none" } } });
  assert.deepEqual([gated.code, gated.message, gated.issues![0]!.path],
    ["invalid_input", "A V2 workflow doesn't have a final gate, so leave out completionPolicy.", "input.candidate.completionPolicy"]);
  const { v2DraftDiagnostics } = await import("../src/shared/workflow-v2/doors.ts");
  const withCommand = compileStages({ sessionId: "session", endId: "end", endOutcome: "Complete",
    stages: [{ kind: "evaluation", joinId: null, members: [{ nodeId: "tests", kind: "check", slot: "test" }] }] }, NEW_WORKFLOW_DRAFT);
  const checked = await f.library("validate", { candidate: { stages: [{ members: [{ check: "test" }] }], engine: "v2" } });
  assert.equal(checked.valid, v2DraftDiagnostics(withCommand).length === 0, "a member V2 can't run yet is an error here, as it is in the builder");
});
