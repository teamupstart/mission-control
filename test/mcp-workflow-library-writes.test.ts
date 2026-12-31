// `workflow_library` direct writes end to end: a stdio MCP client, the real daemon routes, the
// Library's managers and SQLite. Phase 3 of docs/plans/mcp-workflow-authoring/: every direct write
// goes through the managers the Library uses, checks its revision token, and leaves exactly one
// `workflow_library_write` audit event and one telemetry action, applied or refused.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import { WORKFLOW_LIBRARY_ACTIONS, WORKFLOW_LIBRARY_WRITE_EVENT } from "../src/shared/workflow-library-mcp.ts";

const home = tempDir("mission-mcp-workflow-library-writes-");
process.env.MISSION_HOME = home;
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
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
const db = await import("../src/server/db.ts");
registerBuiltinTelemetry();
assert.equal(setTelemetryConfig({ enabled: true }).ok, true);
after(() => rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true }));
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

type Reply = { ok: boolean; code?: string; message?: string; issues?: Array<{ path: string; message: string }> } & Record<string, any>;
type Audit = { actor: string; operation: string; targetKind: string; targetId: string | null;
  revisionBefore: number | null; revisionAfter: number | null; outcome: string; code?: string };

async function fixture(t: TestContext) {
  const registry = new Registry();
  const releaseCredentials = maintainScoutSessionCredentials(registry);
  const caller = registry.registerSdkSession({ id: `sdk:library-writer-${randomUUID()}`,
    agent: "claude", name: "Library writer", cwd: home, agentSessionId: `native-${randomUUID()}` });
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const app = buildApp({ registry, workflows, personas, sessionActions, workflowCommands: new WorkflowCommandManager(registry, workflows.store),
    tasks: new TaskManager(registry), queues: new QueueManager(registry), reviews: new ReviewManager(registry) });
  const events: Array<{ type: string } & Record<string, any>> = [];
  const unsubscribe = registry.subscribe((event) => events.push(event as { type: string }));
  const server = serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  const client = new Client({ name: "workflow-library-writes-test", version: "1" });
  t.after(async () => {
    unsubscribe();
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await workflows.stop();
    releaseCredentials();
  });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: { ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(port),
      MISSION_SCOUT_SESSION_LOCATOR: sessionScoutCredentialLocator(caller.id) } as Record<string, string>,
    stderr: "pipe" }));
  async function library(operation: string, input?: Record<string, unknown>): Promise<Reply> {
    const result = await client.callTool({ name: "workflow_library", arguments: { operation, ...(input ? { input } : {}) } });
    const text = (result.content as Array<{ type: string; text: string }>).map((item) => item.text).join("\n");
    const body = JSON.parse(text) as Reply;
    assert.equal(Boolean(result.isError), !body.ok, text);
    return body;
  }
  /** The same call straight at the daemon route as the same signed session, for the HTTP status the tool's text drops. */
  async function route(operation: string, input: Record<string, unknown>, whileReading?: () => void): Promise<{ status: number; body: Reply }> {
    const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim();
    const text = JSON.stringify({ operation, input });
    // `whileReading` runs as the route reads the body: after its first checks, before its second.
    const half = Math.floor(text.length / 2);
    let pulls = 0;
    const body = whileReading
      ? new ReadableStream<Uint8Array>({ pull(controller) {
        // The second chunk is pulled only once the route reads the body, after its first checks.
        if (pulls++ === 0) return controller.enqueue(new TextEncoder().encode(text.slice(0, half)));
        whileReading();
        controller.enqueue(new TextEncoder().encode(text.slice(half)));
        controller.close();
      } })
      : text;
    const response = await app.request("/mcp/workflow-library", { method: "POST", body, ...(whileReading ? { duplex: "half" } : {}),
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", "x-harness-token": ensureToken(),
        // A declared length, as the MCP server's string body has: the body limit then leaves the read to the route.
        "content-length": String(Buffer.byteLength(text)),
        [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential } });
    return { status: response.status, body: await response.json() as Reply };
  }
  /** This caller's audit events, oldest first. */
  const audits = (): Audit[] => (db.openDb()
    .prepare("SELECT payload FROM session_events WHERE session_id = ? AND kind = ? ORDER BY id")
    .all(caller.id, WORKFLOW_LIBRARY_WRITE_EVENT) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as Audit);
  return { registry, caller, workflows, personas, sessionActions, library, route, audits, events };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Every `mission.action.result` the local telemetry profile journaled, oldest first. */
function actionResults(): Array<{ facts: Record<string, any>; actor: Record<string, any>; refs: Record<string, any> }> {
  return (db.openDb().prepare(`SELECT facts_json, actor_json, refs_json FROM telemetry_journal WHERE name = 'mission.action.result'
    AND EXISTS (SELECT 1 FROM json_each(profiles_json) WHERE value = 'local') ORDER BY seq`).all() as Array<Record<string, string>>)
    .map((row) => ({ facts: JSON.parse(row.facts_json!), actor: JSON.parse(row.actor_json!), refs: JSON.parse(row.refs_json!) }));
}

function seedPersona(f: Fixture, name = `Reviewer ${randomUUID().slice(0, 8)}`) {
  const created = f.personas.create({ name, description: "Reads diffs.", guidanceMarkdown: "# Review\nRead carefully.\n", runner: null, model: null });
  assert.ok(created.ok);
  return created.persona;
}

/** A fork from Session to two reviewers without a join: only Graph view can show it. */
function forkGraph(personaId: string) {
  return {
    nodes: [
      { id: "session", kind: "session" },
      { id: "reviewer", kind: "persona", personaId },
      { id: "linter", kind: "check", slot: "lint" },
      { id: "end", kind: "end", outcome: "Complete" },
    ],
    edges: [
      { source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
      { source: "session", sourcePort: "submitted", target: "linter", targetPort: "activate" },
      { source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      { source: "linter", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      { source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { source: "linter", sourcePort: "pass", target: "end", targetPort: "terminal" },
    ],
  };
}

test("duplicate a built-in, edit its stages and graph, validate and archive it: each write audited and counted once", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const actionsBefore = actionResults().length;

  const name = `No-mistakes copy ${randomUUID().slice(0, 6)}`;
  const copy = await f.library("duplicate_workflow", { sourceWorkflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, name });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  const id = copy.workflow.id as string;
  assert.equal(copy.workflow.builtin, false);
  assert.equal(copy.workflow.name, name);
  assert.equal(copy.sourceWorkflowId, NO_MISTAKES_REVIEW_WORKFLOW_ID);
  assert.equal(typeof copy.evidenceReadinessReset, "boolean");
  assert.equal(copy.workflow.evidenceReadinessPolicy, "off", "a copy starts with evidence preflight off");
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  assert.deepEqual(f.workflows.store.getWorkflow(id)!.draft, builtin.draft, "the copy is the builder's Duplicate");
  assert.ok(f.events.some((event) => event.type === "workflow_upsert" && event.workflow?.id === id), "the builder's catalog hears of it");

  // A stage list: one Persona and one Command, reviewed together. Positions come from the grid.
  const edited = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: copy.draftRevision,
    stages: [{ members: [{ persona: persona.id }, { check: "test" }] }], confirmReplaceGraph: true });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(edited.draftRevision, copy.draftRevision + 1);
  assert.equal(edited.pipelineView.available, true);
  assert.deepEqual(edited.stages.map((stage: { members: Array<Record<string, string>> }) =>
    stage.members.map((member) => member.persona ?? member.check)), [[persona.id, "test"]]);
  assert.equal(edited.validation.valid, true, JSON.stringify(edited.validation.errors));
  assert.ok(edited.validation.warnings.some((warning: { code: string }) => warning.code === "check_command_unconfigured"),
    "the result carries the same warnings validate does");
  const stored = f.workflows.store.getWorkflow(id)!;
  assert.ok(stored.draft.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y)));

  const validated = await f.library("validate", { workflowId: id, expectedDraftRevision: edited.draftRevision });
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.warnings, edited.validation.warnings);

  // A graph that only Graph view can show, sent without positions: they are filled in.
  const graph = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: edited.draftRevision, graph: forkGraph(persona.id) });
  assert.equal(graph.ok, true, JSON.stringify(graph));
  assert.equal(graph.pipelineView.available, false);
  assert.equal(graph.stages, null);
  const forked = f.workflows.store.getWorkflow(id)!;
  assert.deepEqual(forked.draft.nodes.map((node) => node.id).sort(), ["end", "linter", "reviewer", "session"]);
  assert.ok(forked.draft.nodes.every((node) => Number.isFinite(node.position.x)), "every position was filled");
  assert.ok(forked.draft.edges.every((edge) => edge.id.length > 0), "every route has an id");

  // Stages would flatten it: refused unless confirmed.
  const flatten = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: graph.draftRevision,
    stages: [{ members: [{ check: "lint" }] }] });
  assert.equal(flatten.code, "graph_only_draft");
  assert.ok(flatten.blockers.length > 0);
  assert.equal(f.workflows.store.getWorkflow(id)!.draftRevision, graph.draftRevision, "nothing was saved");
  const confirmed = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: graph.draftRevision,
    stages: [{ members: [{ check: "lint" }] }], confirmReplaceGraph: true });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.pipelineView.available, true);

  const archived = await f.library("archive_workflow", { workflowId: id, expectedDraftRevision: confirmed.draftRevision });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.equal(archived.workflow.archived, true);
  const restored = await f.library("restore_workflow", { workflowId: id, expectedDraftRevision: archived.draftRevision });
  assert.equal(restored.workflow.archived, false);
  const deleted = await f.library("delete_workflow", { workflowId: id, expectedDraftRevision: restored.draftRevision });
  assert.deepEqual(deleted, { ok: true, deletedWorkflowId: id });
  assert.equal(f.workflows.store.getWorkflow(id), null);
  assert.ok(f.events.some((event) => event.type === "workflow_remove" && event.id === id));

  // One audit event per write, the refused flatten included; reads leave none.
  const audits = f.audits();
  assert.deepEqual(audits.map((audit) => [audit.operation, audit.outcome, audit.code ?? null]), [
    ["duplicate_workflow", "applied", null],
    ["update_workflow", "applied", null],
    ["update_workflow", "applied", null],
    ["update_workflow", "refused", "graph_only_draft"],
    ["update_workflow", "applied", null],
    ["archive_workflow", "applied", null],
    ["restore_workflow", "applied", null],
    ["delete_workflow", "applied", null],
  ]);
  assert.ok(audits.every((audit) => audit.actor === `session:${f.caller.id}` && audit.targetKind === "workflow" && audit.targetId === id));
  assert.deepEqual(audits.slice(1, 3).map((audit) => [audit.revisionBefore, audit.revisionAfter]),
    [[copy.draftRevision, edited.draftRevision], [edited.draftRevision, graph.draftRevision]]);
  assert.deepEqual([audits[0]!.revisionBefore, audits[0]!.revisionAfter], [null, copy.draftRevision]);
  assert.deepEqual([audits[3]!.revisionBefore, audits[3]!.revisionAfter], [graph.draftRevision, null]);

  // One action per write, as an agent on the MCP surface, under the Library's action ids.
  const actions = actionResults().slice(actionsBefore);
  assert.deepEqual(actions.map((action) => [action.facts.action, action.facts.outcome]), [
    ["workflow.create", "applied"],
    ["workflow.edit", "applied"],
    ["workflow.edit", "applied"],
    ["workflow.edit", "refused"],
    ["workflow.edit", "applied"],
    ["workflow.archive", "applied"],
    ["workflow.unarchive", "applied"],
    ["workflow.delete", "applied"],
  ]);
  assert.ok(actions.every((action) => action.facts.surface === "mcp" && action.facts.feature === "workflow"));
  assert.ok(actions.every((action) => action.actor.kind === "agent" && action.actor.origin === "mcp"));
  assert.ok(actions.every((action) => action.refs.workflow_id === id));
});

test("create_workflow from a stage list opens as a pipeline, and a retried create is a name conflict naming the first", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const name = `Authored ${randomUUID().slice(0, 6)}`;
  const input = { name, description: "Written through MCP.", stages: [{ members: [{ persona: persona.id }] }, { members: [{ check: "test" }] }] };
  const created = await f.library("create_workflow", input);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.draftRevision, 1);
  assert.equal(created.pipelineView.available, true);
  assert.equal(created.stages.length, 2);
  assert.equal(created.workflow.resumptionPolicy, "auto", "the same defaults as a Library create");
  const retried = await f.library("create_workflow", input);
  assert.equal(retried.code, "name_conflict");
  assert.equal(retried.current.id, created.workflow.id);
  assert.deepEqual(f.audits().map((audit) => [audit.outcome, audit.targetId]), [["applied", created.workflow.id], ["refused", null]]);

  const both = await f.library("create_workflow", { name: `${name} 2`, stages: [], graph: { nodes: [], edges: [] } });
  assert.equal(both.code, "invalid_input");
  // A malformed input is refused before dispatch, so it is not a write and leaves no audit event.
  const malformed = await f.library("create_workflow", { name: "", stages: "first" });
  assert.equal(malformed.code, "invalid_input");
  assert.deepEqual(malformed.issues!.map((issue) => issue.path).sort(), ["input.name", "input.stages"]);
  assert.equal(f.audits().length, 3);
  const nothing = await f.library("update_workflow", { workflowId: created.workflow.id, expectedDraftRevision: 1 });
  assert.equal(nothing.code, "invalid_input", "an update with nothing to change is refused");
});

test("store and manager refusals keep their names: built-in, archived, active binding, kind default, revision conflict", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const edit = await f.library("update_workflow", { workflowId: builtin.id, expectedDraftRevision: builtin.draftRevision, name: "Mine now" });
  assert.equal(edit.code, "builtin");
  assert.match(edit.hint ?? "", /duplicate_workflow/);
  assert.equal((await f.library("archive_workflow", { workflowId: builtin.id, expectedDraftRevision: builtin.draftRevision })).code, "builtin");

  const created = await f.library("create_workflow", { name: `Lifecycle ${randomUUID().slice(0, 6)}`, stages: [{ members: [{ check: "lint" }] }] });
  const id = created.workflow.id as string;
  const stale = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: created.draftRevision + 3, name: "Stale" });
  assert.equal(stale.code, "revision_conflict");
  assert.equal(stale.current.draftRevision, created.draftRevision, "current carries the live revision");

  // A kind default: the manager's rule, refused before the store's revision check.
  const previous = getWorkflowPolicy().kindWorkflowDefaults;
  patchWorkflowPolicy({ kindWorkflowDefaults: { ...previous, ship: id } });
  const defaulted = await f.library("archive_workflow", { workflowId: id, expectedDraftRevision: created.draftRevision });
  patchWorkflowPolicy({ kindWorkflowDefaults: previous });
  assert.equal(defaulted.code, "kind_default");
  assert.deepEqual(defaulted.current.kinds, ["ship"]);

  // Published and bound: delete is refused as published, archive as active_binding.
  const published = f.workflows.publish(id, created.draftRevision);
  assert.ok(published.ok);
  f.workflows.store.insertBinding({ id: `binding-${randomUUID()}`, workflowVersionId: published.version.id,
    noteKey: randomUUID(), sessionId: randomUUID(), sessionAgent: "claude", sessionName: "Bound", sessionCwd: "/repo",
    sessionRepoRoot: "/repo", repoRoot: "/repo", triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
  const current = f.workflows.store.getWorkflow(id)!;
  assert.equal((await f.library("delete_workflow", { workflowId: id, expectedDraftRevision: current.draftRevision })).code, "published");
  assert.equal((await f.library("archive_workflow", { workflowId: id, expectedDraftRevision: current.draftRevision })).code, "active_binding");

  // An archived workflow is refused before its draft is touched.
  const other = await f.library("create_workflow", { name: `Archived ${randomUUID().slice(0, 6)}` });
  const archived = await f.library("archive_workflow", { workflowId: other.workflow.id, expectedDraftRevision: other.draftRevision });
  const refused = await f.library("update_workflow", { workflowId: other.workflow.id, expectedDraftRevision: archived.draftRevision, name: "Again" });
  assert.equal(refused.code, "archived");
  assert.match(refused.hint ?? "", /restore_workflow/);

  assert.deepEqual(f.audits().filter((audit) => audit.outcome === "refused").map((audit) => audit.code),
    ["builtin", "builtin", "revision_conflict", "kind_default", "published", "active_binding", "archived"]);
});

test("Personas: create and edit one nothing uses; card one in use; refuse a built-in, and repository access while its preview is off", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const setAccess = overrideFeatureFlag(t, PERSONA_REPOSITORY_ACCESS_FLAG_ID, false);
  const f = await fixture(t);
  const actionsBefore = actionResults().length;
  const name = `Migration reviewer ${randomUUID().slice(0, 6)}`;
  const created = await f.library("create_persona", { name, guidanceMarkdown: "# Review\nCheck migrations.\n" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.persona.id as string;
  assert.equal(created.persona.revision, 1);
  assert.equal(created.persona.repositoryAccess, "none");
  assert.ok(f.events.some((event) => event.type === "persona_upsert" && event.persona?.id === id));

  const edited = await f.library("update_persona", { personaId: id, expectedRevision: 1, description: "Checks schema migrations." });
  assert.equal(edited.persona.revision, 2);
  assert.equal(f.personas.get(id)!.description, "Checks schema migrations.");
  const stale = await f.library("update_persona", { personaId: id, expectedRevision: 1, description: "Late" });
  assert.equal(stale.code, "revision_conflict");
  assert.equal(stale.current.revision, 2);

  // Repository access is the preview's: refused while it is off, on create and on set.
  assert.equal((await f.library("create_persona", { name: `${name} 2`, guidanceMarkdown: "# Read", repositoryAccess: "read" })).code, "flag_disabled");
  assert.equal((await f.library("set_persona_repository_access", { personaId: id, expectedAccessRevision: 1, repositoryAccess: "read" })).code, "flag_disabled");
  setAccess(true);
  const access = await f.library("set_persona_repository_access", { personaId: id, expectedAccessRevision: edited.persona.repositoryAccessRevision, repositoryAccess: "read" });
  assert.equal(access.ok, true, JSON.stringify(access));
  assert.equal(access.persona.repositoryAccess, "read");

  // In use by an open task: every edit raises an Inbox card in place of the Phase 3 refusal, and
  // each newer request for the same Persona supersedes the open one. Nothing is written yet.
  db.upsertTask(mkTask({ id: `task-${randomUUID()}`, title: "Uses the reviewer", status: "running", personaId: id }));
  const inUse = await f.library("update_persona", { personaId: id, expectedRevision: access.persona.revision, guidanceMarkdown: "# Review\nChanged.\n" });
  assert.equal(inUse.status, "pending_approval", JSON.stringify(inUse));
  const archiveCard = await f.library("archive_persona", { personaId: id, expectedRevision: access.persona.revision });
  assert.deepEqual([archiveCard.status, archiveCard.superseded], ["pending_approval", inUse.reviewId]);
  const accessCard = await f.library("set_persona_repository_access", { personaId: id,
    expectedAccessRevision: access.persona.repositoryAccessRevision, repositoryAccess: "none" });
  assert.deepEqual([accessCard.status, accessCard.superseded], ["pending_approval", archiveCard.reviewId]);
  assert.equal(f.personas.get(id)!.revision, access.persona.revision, "nothing was written");

  const shipped = f.personas.list().find((persona) => persona.builtin)!;
  assert.equal((await f.library("update_persona", { personaId: shipped.id, expectedRevision: shipped.revision, description: "x" })).code, "builtin");

  // A Persona nothing uses archives.
  const spare = await f.library("create_persona", { name: `${name} spare`, guidanceMarkdown: "# Spare" });
  const archived = await f.library("archive_persona", { personaId: spare.persona.id, expectedRevision: 1 });
  assert.equal(archived.persona.archived, true);

  assert.deepEqual(f.audits().map((audit) => [audit.operation, audit.outcome, audit.code ?? null]), [
    ["create_persona", "applied", null],
    ["update_persona", "applied", null],
    ["update_persona", "refused", "revision_conflict"],
    ["create_persona", "refused", "flag_disabled"],
    ["set_persona_repository_access", "refused", "flag_disabled"],
    ["set_persona_repository_access", "applied", null],
    ["update_persona", "pending_approval", null],
    ["update_persona", "superseded", null],
    ["archive_persona", "pending_approval", null],
    ["archive_persona", "superseded", null],
    ["set_persona_repository_access", "pending_approval", null],
    ["update_persona", "refused", "builtin"],
    ["create_persona", "applied", null],
    ["archive_persona", "applied", null],
  ]);
  assert.deepEqual(f.audits()[5]!.revisionAfter, access.persona.repositoryAccessRevision, "an access change audits its own revision");
  const actions = actionResults().slice(actionsBefore);
  assert.equal(actions.length, 12, "one action per write or request");
  assert.ok(actions.every((action) => action.facts.feature === "persona" && action.facts.surface === "mcp"));
  assert.deepEqual([...new Set(actions.map((action) => action.facts.action))].sort(), ["persona.archive", "persona.create", "persona.edit"]);
});

test("custom Session Actions are created, edited and archived; a Grill edit raises a card; other built-in writes are refused", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const actionsBefore = actionResults().length;
  const created = await f.library("create_session_action", { name: `Changelog ${randomUUID().slice(0, 6)}`, promptMarkdown: "Add a changelog entry." });
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.sessionAction.id as string;
  assert.deepEqual(created.sessionAction.completion, { kind: "session_turn" });
  assert.equal(created.sessionAction.editable, true);
  const edited = await f.library("update_session_action", { sessionActionId: id, expectedRevision: 1, promptMarkdown: "Add a changelog entry and link the PR." });
  assert.equal(edited.sessionAction.revision, 2);
  assert.equal(f.sessionActions.get(id)!.promptMarkdown, "Add a changelog entry and link the PR.");
  const archived = await f.library("archive_session_action", { sessionActionId: id, expectedRevision: 2 });
  assert.equal(archived.sessionAction.archived, true);

  const grill = f.sessionActions.get("builtin:grill")!;
  assert.equal(grill.editable, true, "Grill is the Library's one editable built-in");
  const carded = await f.library("update_session_action", { sessionActionId: grill.id, expectedRevision: grill.revision, promptMarkdown: "Ask less." });
  assert.equal(carded.status, "pending_approval", JSON.stringify(carded));
  assert.equal(f.sessionActions.get(grill.id)!.promptMarkdown, grill.promptMarkdown, "Grill is unchanged until the operator approves");
  assert.equal((await f.library("archive_session_action", { sessionActionId: grill.id, expectedRevision: grill.revision })).code, "builtin");

  assert.deepEqual(f.audits().map((audit) => [audit.operation, audit.targetKind, audit.outcome]), [
    ["create_session_action", "session_action", "applied"],
    ["update_session_action", "session_action", "applied"],
    ["archive_session_action", "session_action", "applied"],
    ["update_session_action", "session_action", "pending_approval"],
    ["archive_session_action", "session_action", "refused"],
  ]);
  const actions = actionResults().slice(actionsBefore);
  assert.deepEqual(actions.map((action) => [action.facts.action, action.facts.outcome]), [
    ["library.action_create", "applied"],
    ["library.action_edit", "applied"],
    ["library.action_archive", "applied"],
    ["library.action_edit", "pending"],
    ["library.action_archive", "refused"],
  ]);
  assert.ok(actions.every((action) => action.facts.feature === "library" && action.facts.surface === "mcp" && action.actor.kind === "agent"));
});

test("a built-in's round limit cannot be edited directly: only request_round_limit asks for it", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  // Phase 4's operations are offered: an empty input is refused against each one's own schema.
  for (const operation of ["request_publish", "request_round_limit", "reset_session_action", "get_proposal"]) {
    const refused = await f.library(operation, {});
    assert.equal(refused.code, "invalid_input", operation);
    assert.ok(refused.issues!.every((issue: { path: string }) => issue.path !== "operation"), operation);
  }
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const rounds = await f.library("update_workflow", {
    workflowId: builtin.id, expectedDraftRevision: builtin.draftRevision,
    bindingDefaults: { ...builtin.bindingDefaults, maxRepairRounds: 1 },
  });
  assert.equal(rounds.code, "builtin");
  assert.deepEqual(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults, builtin.bindingDefaults, "the round limit is unchanged");
  assert.deepEqual(f.audits().map((audit) => [audit.operation, audit.outcome, audit.code ?? null]),
    [["update_workflow", "refused", "builtin"]], "an operation the tool does not offer is not a write");
});

test("a write naming a target that does not exist is not_found (404), audited as refused against it, and counted once", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const actionsBefore = actionResults().length;
  const missing = (kind: string) => `missing-${kind}-${randomUUID()}`;
  const workflowId = missing("workflow");
  const sourceWorkflowId = missing("source");
  const personaId = missing("persona");
  const sessionActionId = missing("action");
  const workflowsBefore = f.workflows.store.listWorkflows(true).length;

  const calls: Array<[string, Record<string, unknown>, string]> = [
    ["update_workflow", { workflowId, expectedDraftRevision: 1, name: "Nowhere" }, workflowId],
    ["duplicate_workflow", { sourceWorkflowId, name: `Copy ${randomUUID().slice(0, 6)}` }, sourceWorkflowId],
    ["update_persona", { personaId, expectedRevision: 1, description: "Nowhere." }, personaId],
    ["update_session_action", { sessionActionId, expectedRevision: 1, promptMarkdown: "Nowhere." }, sessionActionId],
  ];
  for (const [operation, input, id] of calls) {
    const { status, body } = await f.route(operation, input);
    assert.equal(status, 404, operation);
    assert.equal(body.code, "not_found", operation);
    assert.ok(body.message?.includes(id), `${operation} names the id it could not find`);
  }

  // A duplicate's target is the copy it would have made, so a missing source audits no target id.
  assert.deepEqual(f.audits().map((audit) => [audit.operation, audit.targetKind, audit.targetId, audit.outcome, audit.code]), [
    ["update_workflow", "workflow", workflowId, "refused", "not_found"],
    ["duplicate_workflow", "workflow", null, "refused", "not_found"],
    ["update_persona", "persona", personaId, "refused", "not_found"],
    ["update_session_action", "session_action", sessionActionId, "refused", "not_found"],
  ]);
  assert.deepEqual(actionResults().slice(actionsBefore).map((action) => [action.facts.action, action.facts.outcome]), [
    ["workflow.edit", "refused"],
    ["workflow.create", "refused"],
    ["persona.edit", "refused"],
    ["library.action_edit", "refused"],
  ]);
  assert.equal(f.workflows.store.listWorkflows(true).length, workflowsBefore, "no workflow was written");
  assert.equal(f.personas.get(personaId), null);
  assert.equal(f.sessionActions.get(sessionActionId), null);
});

test("restore, effort, revision, name and resident refusals return their codes and statuses, and write nothing", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const actionsBefore = actionResults().length;

  // Restoring a workflow that is not archived.
  const created = await f.library("create_workflow", { name: `Live ${randomUUID().slice(0, 6)}`, stages: [{ members: [{ check: "lint" }] }] });
  const workflowId = created.workflow.id as string;
  const restore = await f.route("restore_workflow", { workflowId, expectedDraftRevision: created.draftRevision });
  assert.deepEqual([restore.status, restore.body.code], [409, "not_archived"]);
  const live = f.workflows.store.getWorkflow(workflowId)!;
  assert.deepEqual([live.draftRevision, live.archivedAt], [created.draftRevision, null]);

  // An effort the provider and model do not offer, on create and on update.
  const lunaName = `Luna ${randomUUID().slice(0, 6)}`;
  const lunaMax = await f.route("create_persona", { name: lunaName, guidanceMarkdown: "# R", runner: "codex", model: "gpt-5.6-luna", effort: "max" });
  assert.deepEqual([lunaMax.status, lunaMax.body.code], [400, "unsupported_effort"]);
  assert.equal(f.personas.list(true).some((persona) => persona.name === lunaName), false, "no Persona was created");
  const persona = seedPersona(f);
  const inheritedMax = await f.route("update_persona", { personaId: persona.id, expectedRevision: persona.revision, effort: "max" });
  assert.deepEqual([inheritedMax.status, inheritedMax.body.code], [400, "unsupported_effort"]);

  // Persona revision and name conflicts.
  const stalePersona = await f.route("update_persona", { personaId: persona.id, expectedRevision: persona.revision + 4, description: "Stale." });
  assert.deepEqual([stalePersona.status, stalePersona.body.code], [409, "revision_conflict"]);
  assert.equal(stalePersona.body.current.revision, persona.revision, "current carries the live revision");
  const samePersona = await f.route("create_persona", { name: persona.name, guidanceMarkdown: "# Again" });
  assert.deepEqual([samePersona.status, samePersona.body.code, samePersona.body.current.id], [409, "name_conflict", persona.id]);
  const unchanged = f.personas.get(persona.id)!;
  assert.deepEqual([unchanged.revision, unchanged.description, unchanged.effort], [persona.revision, persona.description, persona.effort]);

  // Session Action revision and name conflicts.
  const actionName = `Changelog ${randomUUID().slice(0, 6)}`;
  const action = await f.library("create_session_action", { name: actionName, promptMarkdown: "Add a changelog entry." });
  const actionId = action.sessionAction.id as string;
  const staleAction = await f.route("update_session_action", { sessionActionId: actionId, expectedRevision: 7, promptMarkdown: "Stale." });
  assert.deepEqual([staleAction.status, staleAction.body.code, staleAction.body.current.revision], [409, "revision_conflict", 1]);
  const sameAction = await f.route("create_session_action", { name: actionName, promptMarkdown: "Again." });
  assert.deepEqual([sameAction.status, sameAction.body.code, sameAction.body.current.id], [409, "name_conflict", actionId]);
  const storedAction = f.sessionActions.get(actionId)!;
  assert.deepEqual([storedAction.revision, storedAction.promptMarkdown], [1, "Add a changelog entry."]);
  assert.equal(f.sessionActions.list(true).filter((entry) => entry.name === actionName).length, 1, "no second Session Action");

  // A Persona a resident profile uses, with no open task.
  const residentPersona = seedPersona(f);
  const now = Date.now();
  const profileId = `profile-${randomUUID()}`;
  db.openDb().prepare(`INSERT INTO resident_profiles (id, name, normalized_name, revision, archived_at, created_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?, ?)`)
    .run(profileId, "Night watch", "night watch", now, now);
  db.openDb().prepare(`INSERT INTO resident_profile_revisions (profile_id, revision, settings_json, created_at) VALUES (?, 1, ?, ?)`)
    .run(profileId, JSON.stringify({ persona: { personaId: residentPersona.id } }), now);
  // Phase 4: raised as a card, which waits for the operator, rather than refused.
  const resident = await f.route("update_persona", { personaId: residentPersona.id, expectedRevision: residentPersona.revision, description: "Changed." });
  assert.deepEqual([resident.status, resident.body.status], [200, "pending_approval"]);
  assert.equal(f.personas.get(residentPersona.id)!.revision, residentPersona.revision, "the resident's Persona is unchanged");

  const refused = f.audits().filter((audit) => audit.outcome === "refused");
  assert.deepEqual(refused.map((audit) => [audit.operation, audit.code]), [
    ["restore_workflow", "not_archived"],
    ["create_persona", "unsupported_effort"],
    ["update_persona", "unsupported_effort"],
    ["update_persona", "revision_conflict"],
    ["create_persona", "name_conflict"],
    ["update_session_action", "revision_conflict"],
    ["create_session_action", "name_conflict"],
  ]);
  assert.deepEqual(actionResults().slice(actionsBefore).filter((entry) => entry.facts.outcome === "refused").map((entry) => entry.facts.action), [
    "workflow.unarchive", "persona.create", "persona.edit", "persona.edit", "persona.create",
    "library.action_edit", "library.action_create",
  ]);
});

test("a write is refused as flag_disabled when the preview is turned off while its body is read", async (t) => {
  const setFlag = overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const name = `Raced ${randomUUID().slice(0, 6)}`;
  const raced = await f.route("create_workflow", { name }, () => setFlag(false));
  assert.deepEqual([raced.status, raced.body.code], [403, "flag_disabled"]);
  assert.equal(f.workflows.store.listWorkflows(true).some((workflow) => workflow.name === name), false, "nothing was written");
  assert.deepEqual(f.audits(), [], "a call refused before it dispatches is not a write");
});

test("every write is refused as flag_disabled while the preview is off, and writes nothing", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  const f = await fixture(t);
  for (const operation of Object.keys(WORKFLOW_LIBRARY_ACTIONS)) {
    assert.equal((await f.library(operation, {})).code, "flag_disabled", operation);
  }
  assert.deepEqual(f.audits(), [], "a call refused before its input is read is not a write");
});

test("a write whose audit row cannot be written is rolled back whole: no change, no event, no action", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const actionsBefore = actionResults().length;
  // Fail exactly the audit insert, after the store write has run in the same transaction.
  db.openDb().exec(`CREATE TEMP TRIGGER fail_library_audit BEFORE INSERT ON session_events
    WHEN NEW.kind = '${WORKFLOW_LIBRARY_WRITE_EVENT}' BEGIN SELECT RAISE(ABORT, 'audit write failed'); END`);
  t.after(() => db.openDb().exec("DROP TRIGGER IF EXISTS fail_library_audit"));
  const eventsBefore = f.events.length;

  const edit = await f.route("update_persona", { personaId: persona.id, expectedRevision: persona.revision, description: "Never kept." });
  assert.deepEqual([edit.status, edit.body.code], [503, "unavailable"]);
  const stored = f.personas.get(persona.id)!;
  assert.deepEqual([stored.revision, stored.description], [persona.revision, persona.description], "the Persona write was rolled back");
  const name = `Never created ${randomUUID().slice(0, 6)}`;
  const create = await f.route("create_workflow", { name });
  assert.deepEqual([create.status, create.body.code], [503, "unavailable"]);
  assert.equal(f.workflows.store.listWorkflows(true).some((workflow) => workflow.name === name), false, "the workflow insert was rolled back");

  assert.deepEqual(f.events.slice(eventsBefore).filter((event) => event.type === "persona_upsert" || event.type === "workflow_upsert"), [],
    "no event announced a change the database did not keep");
  assert.equal(actionResults().length, actionsBefore, "no telemetry action was recorded");
  assert.deepEqual(f.audits(), []);
});

test("a workflow is made for one engine, and a V2 one takes no setting V2 doesn't have", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, false);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const name = `Engine ${randomUUID().slice(0, 6)}`;
  const input = { name, engine: "v2", stages: [{ members: [{ persona: persona.id }] }] };
  const off = await f.library("create_workflow", input);
  assert.deepEqual([off.code, off.message], ["flag_disabled", "Workflows V2 is turned off."]);

  overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, true);
  const created = await f.library("create_workflow", input);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.workflow.engine, "v2");
  assert.equal((await f.library("create_workflow", { name })).workflow.engine, "v1", "V1 stays the default, and may have the same name");

  const refused = [
    ["completionPolicy", { kind: "none" }, "A V2 workflow doesn't have a final gate, so leave out completionPolicy."],
    ["resumptionPolicy", "auto", "A V2 workflow doesn't have repair resumption, so leave out resumptionPolicy."],
    ["evidenceReadinessPolicy", "off", "A V2 workflow doesn't have an evidence preflight, so leave out evidenceReadinessPolicy."],
  ] as const;
  const at = { workflowId: created.workflow.id, expectedDraftRevision: created.draftRevision };
  for (const [field, value, message] of refused) {
    const edit = await f.library("update_workflow", { ...at, [field]: value });
    assert.deepEqual([edit.code, edit.message, edit.issues![0]!.path], ["invalid_input", message, `input.${field}`]);
    assert.equal((await f.library("create_workflow", { ...input, name: `${name} 2`, [field]: value })).message, message);
  }
  const { graph } = (await f.library("get_workflow", { workflowId: created.workflow.id, detail: "full" })).draft;
  const skipping = { ...graph, nodes: graph.nodes.map((node: { kind: string }) => node.kind === "persona" ? { ...node, optionalForRecovery: true } : node) };
  assert.match((await f.library("update_workflow", { ...at, graph: skipping })).message!, /optionalForRecovery/);

  const moved = await f.library("update_workflow", { ...at, engine: "v1", description: "Now V1?" });
  assert.equal(moved.message, "This is a V2 workflow for good. Make a new one with create_workflow and engine \"v1\".");
  const edited = await f.library("update_workflow", { ...at, engine: "v2", description: "Still V2." });
  assert.deepEqual([edited.workflow.engine, edited.workflow.description], ["v2", "Still V2."]);
  assert.equal((await f.library("update_workflow", { ...at, expectedDraftRevision: edited.draftRevision, engine: "v2" })).code, "invalid_input",
    "the engine alone is nothing to edit");
  const copy = await f.library("duplicate_workflow", { sourceWorkflowId: created.workflow.id, name: `${name} copy` });
  assert.equal(copy.workflow.engine, "v2", "a copy keeps the engine");
});
