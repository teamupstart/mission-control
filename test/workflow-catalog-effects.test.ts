// The workflow summary refresh moved from eleven `/api` route handlers into the catalogs' post-write
// effects (C6 in docs/plans/mcp-workflow-authoring/phased-plan.md). A Persona or Session Action
// write through its manager, with no route involved, now publishes its upserts and then one
// `workflow_upsert` per workflow; `announce` does the same for a write committed elsewhere; and the
// `/api` routes publish the same events in the same order as before. Phase 3 extends this to MCP.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-catalog-effects-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { connectCatalogEffects } = await import("../src/server/workflows/catalog-effects.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { CreateWorkflowSchema } = await import("../src/shared/protocol.ts");
const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

type Event = { type: string; persona?: { id: string }; action?: { id: string }; workflow?: { id: string } };

function fixture({ connected = true } = {}) {
  clearWorkflowTables(db);
  const registry = new Registry();
  const store = new WorkflowStore(db);
  const personas = new PersonaManager(registry, store);
  const sessionActions = new SessionActionManager(registry, store);
  const workflows = new WorkflowManager(registry, store);
  // The daemon's own wiring (`src/server/index.ts`).
  if (connected) connectCatalogEffects(workflows, personas, sessionActions);
  const created = workflows.create(CreateWorkflowSchema.parse({ name: "Custom" }));
  assert.ok(created.ok);
  const app = buildApp({ registry, reviews: null as never, tasks: null as never, queues: null as never,
    personas, sessionActions, workflows });
  const events: Event[] = [];
  registry.subscribe((event) => events.push(event as Event));
  const request = async (path: string, method: string, body: unknown) => {
    const response = await app.request(path, { method, body: JSON.stringify(body),
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" } });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const workflowCount = workflows.list(true).length;
  return { registry, store, personas, sessionActions, workflows, events, request, workflowCount };
}

/**
 * One write's events: its catalog's upserts first, then exactly one `workflow_upsert` per
 * workflow, built-ins included. Clears the buffer for the next write.
 */
function assertOneWrite(f: ReturnType<typeof fixture>, upsert: "persona_upsert" | "session_action_upsert", id: string): void {
  const types = f.events.map((event) => event.type);
  const firstWorkflow = types.indexOf("workflow_upsert");
  assert.ok(firstWorkflow > 0, `expected catalog upserts before the refresh, got ${types.join(", ")}`);
  assert.ok(types.slice(0, firstWorkflow).every((type) => type === upsert), types.join(", "));
  assert.deepEqual(types.slice(firstWorkflow), Array(f.workflowCount).fill("workflow_upsert"));
  const first = f.events[0]!;
  assert.equal(upsert === "persona_upsert" ? first.persona?.id : first.action?.id, id, "the written row is published first");
  assert.equal(new Set(f.events.slice(firstWorkflow).map((event) => event.workflow?.id)).size, f.workflowCount);
  f.events.length = 0;
}

test("Persona writes through the manager refresh every workflow summary after their upserts", () => {
  const f = fixture();
  const created = f.personas.create({ name: "Reader", description: "", guidanceMarkdown: "# Read", runner: null, model: null });
  assert.ok(created.ok);
  assertOneWrite(f, "persona_upsert", created.persona.id);
  const updated = f.personas.update(created.persona.id, { expectedRevision: 1, guidanceMarkdown: "# Read twice" });
  assert.ok(updated.ok);
  assertOneWrite(f, "persona_upsert", created.persona.id);
  const archived = f.personas.archive(created.persona.id, 2);
  assert.ok(archived.ok);
  assertOneWrite(f, "persona_upsert", created.persona.id);

  // A refusal writes nothing and refreshes nothing.
  assert.equal(f.personas.archive(created.persona.id, 99).ok, false);
  assert.equal(f.events.length, 0);
  // Re-projecting execution is not a write.
  f.personas.refreshExecution();
  assert.ok(f.events.every((event) => event.type === "persona_upsert"));
});

test("Session Action writes through the manager, reset included, refresh every workflow summary", () => {
  const f = fixture();
  const created = f.sessionActions.create({ name: "Wrap up", description: "", promptMarkdown: "Wrap up.",
    requiredSkillId: null, completion: { kind: "session_turn" } });
  assert.ok(created.ok);
  assertOneWrite(f, "session_action_upsert", created.action.id);
  const updated = f.sessionActions.update(created.action.id, { expectedRevision: 1, promptMarkdown: "Wrap up now." });
  assert.ok(updated.ok);
  assertOneWrite(f, "session_action_upsert", created.action.id);
  const archived = f.sessionActions.archive(created.action.id, 2);
  assert.ok(archived.ok);
  assertOneWrite(f, "session_action_upsert", created.action.id);

  const grill = f.sessionActions.get("builtin:grill")!;
  const edited = f.sessionActions.update(grill.id, { expectedRevision: grill.revision, promptMarkdown: "Ask everything." });
  assert.ok(edited.ok, JSON.stringify(edited));
  assertOneWrite(f, "session_action_upsert", grill.id);
  const reset = f.sessionActions.reset(grill.id, edited.action.revision);
  assert.ok(reset.ok, JSON.stringify(reset));
  assertOneWrite(f, "session_action_upsert", grill.id);
});

test("announce publishes a write committed elsewhere with the same post-write effects", () => {
  const f = fixture();
  const created = f.personas.create({ name: "Resident role", description: "", guidanceMarkdown: "# Role", runner: null, model: null });
  assert.ok(created.ok);
  f.events.length = 0;
  // The resident hook's path: write inside the caller's transaction, publish once it commits.
  const written = f.personas.writeGuidance(created.persona.id, 1, "# Role, revised");
  assert.ok(written.ok);
  assert.deepEqual(f.events, [], "writing publishes nothing");
  f.personas.announce(written.persona);
  assertOneWrite(f, "persona_upsert", created.persona.id);

  const action = f.sessionActions.create({ name: "Hand off", description: "", promptMarkdown: "Hand off.",
    requiredSkillId: null, completion: { kind: "session_turn" } });
  assert.ok(action.ok);
  f.events.length = 0;
  f.sessionActions.announce(action.action);
  assertOneWrite(f, "session_action_upsert", action.action.id);
});

test("without the daemon's wiring the managers publish only their own upserts", () => {
  const f = fixture({ connected: false });
  const created = f.personas.create({ name: "Loose", description: "", guidanceMarkdown: "# Read", runner: null, model: null });
  assert.ok(created.ok);
  assert.ok(f.events.length > 0);
  assert.ok(f.events.every((event) => event.type === "persona_upsert"));
});

test("/api Persona and Session Action writes publish the same events in the same order as before", async () => {
  const f = fixture();
  const created = await f.request("/api/personas", "POST", { name: "Api reader", guidanceMarkdown: "# Read" });
  assert.equal(created.status, 201);
  const personaId = String(created.body.id);
  assertOneWrite(f, "persona_upsert", personaId);
  assert.equal((await f.request(`/api/personas/${personaId}`, "PATCH", { expectedRevision: 1, description: "Reads." })).status, 200);
  assertOneWrite(f, "persona_upsert", personaId);
  assert.equal((await f.request(`/api/personas/${personaId}`, "DELETE", { expectedRevision: 2 })).status, 200);
  assertOneWrite(f, "persona_upsert", personaId);
  // A refused write is still refused without a refresh.
  assert.equal((await f.request(`/api/personas/${personaId}`, "DELETE", { expectedRevision: 2 })).status, 409);
  assert.deepEqual(f.events, []);

  const action = await f.request("/api/session-actions", "POST", { name: "Api wrap", promptMarkdown: "Wrap.",
    requiredSkillId: null, completion: { kind: "session_turn" } });
  assert.equal(action.status, 201, JSON.stringify(action.body));
  const actionId = String(action.body.id);
  assertOneWrite(f, "session_action_upsert", actionId);
  assert.equal((await f.request(`/api/session-actions/${actionId}`, "PATCH", { expectedRevision: 1, promptMarkdown: "Wrap now." })).status, 200);
  assertOneWrite(f, "session_action_upsert", actionId);
  assert.equal((await f.request(`/api/session-actions/${actionId}`, "DELETE", { expectedRevision: 2 })).status, 200);
  assertOneWrite(f, "session_action_upsert", actionId);
});
