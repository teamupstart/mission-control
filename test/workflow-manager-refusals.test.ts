// The authoring rules that used to live only in `/api` route handlers now live in
// `src/server/workflows/authoring-rules.ts` and are called by the managers (C6 in
// docs/plans/mcp-workflow-authoring/phased-plan.md). This pins each check on its own, the reason
// each manager returns, and that every `/api` route still answers with the status and body it
// returned before the move. Phase 3 adds the library tool's half of the comparison: the same
// request refused through `workflow_library`, with the tool's own error code.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tempDir } from "./temp-root.mjs";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import { CreateWorkflowSchema } from "../src/shared/protocol.ts";

const home = tempDir("mission-workflow-refusals-");
process.env.MISSION_HOME = home;

const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { kindDefaultRule, repositoryAccessRule } = await import("../src/server/workflows/authoring-rules.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const db = openDb();
after(() => rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true }));
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const REPOSITORY_ACCESS_OFF = { error: "Persona repository access is turned off in Settings > Feature flags" };

function fixture(options: ConstructorParameters<typeof WorkflowManager>[2] = {}) {
  clearWorkflowTables(db);
  const registry = new Registry();
  const store = new WorkflowStore(db);
  const personas = new PersonaManager(registry, store);
  const workflows = new WorkflowManager(registry, store, options);
  const app = buildApp({ registry, reviews: null as never, tasks: null as never, queues: null as never, personas, workflows });
  const events: Array<{ type: string }> = [];
  registry.subscribe((event) => events.push(event as { type: string }));
  const request = async (path: string, method: string, body: unknown) => {
    const response = await app.request(path, { method, body: JSON.stringify(body),
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" } });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  /** One `workflow_library` call straight at its route, as a signed session (C2). */
  const library = async (t: TestContext, operation: string, input: Record<string, unknown>) => {
    const release = maintainScoutSessionCredentials(registry);
    t.after(release);
    const caller = registry.registerSdkSession({ id: `sdk:refusals-${randomUUID()}`, agent: "claude", name: "Refusals",
      cwd: home, agentSessionId: `native-${randomUUID()}` });
    const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim();
    const response = await app.request("/mcp/workflow-library", { method: "POST", body: JSON.stringify({ operation, input }),
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", "x-harness-token": ensureToken(),
        [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential } });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const draft = () => {
    const created = workflows.create(CreateWorkflowSchema.parse({ name: `Draft ${Math.random().toString(36).slice(2, 8)}` }));
    assert.ok(created.ok);
    return created.workflow;
  };
  return { registry, store, personas, workflows, request, library, events, draft };
}

/** Point the ship and bugfix dispatch defaults at `workflowId` for one test. */
function defaultFor(t: TestContext, workflowId: string): void {
  const previous = getWorkflowPolicy().kindWorkflowDefaults;
  patchWorkflowPolicy({ kindWorkflowDefaults: { ...previous, ship: workflowId, bugfix: workflowId } });
  t.after(() => { patchWorkflowPolicy({ kindWorkflowDefaults: previous }); });
}

test("kindDefaultRule refuses with the kinds that default to the workflow, and passes when none do", () => {
  assert.deepEqual(kindDefaultRule("w", () => ["ship", "bugfix"]), { reason: "kind_default", kinds: ["ship", "bugfix"] });
  assert.equal(kindDefaultRule("w", () => []), null);
});

test("repositoryAccessRule refuses only a repository-access write while the preview is off", (t) => {
  const setFlag = overrideFeatureFlag(t, PERSONA_REPOSITORY_ACCESS_FLAG_ID, false);
  const refused = { reason: "flag_disabled", flag: PERSONA_REPOSITORY_ACCESS_FLAG_ID };
  assert.deepEqual(repositoryAccessRule("create", "read"), refused);
  assert.equal(repositoryAccessRule("create", "none"), null);
  assert.equal(repositoryAccessRule("create", undefined), null);
  assert.deepEqual(repositoryAccessRule("set", "none"), refused, "the setting itself is the preview");
  assert.deepEqual(repositoryAccessRule("set", "read"), refused);
  setFlag(true);
  assert.equal(repositoryAccessRule("create", "read"), null);
  assert.equal(repositoryAccessRule("set", "none"), null);
});

test("WorkflowManager refuses archive and delete of a kind default before writing, and leaves built-ins to the store", () => {
  const f = fixture({ kindDefaults: (id) => (id === NO_MISTAKES_REVIEW_WORKFLOW_ID ? ["ship"] : id.startsWith("x") ? [] : ["ship", "bugfix"]) });
  const workflow = f.draft();
  f.events.length = 0;

  const archived = f.workflows.archive(workflow.id, workflow.draftRevision);
  assert.equal(archived.ok, false);
  assert.ok(!archived.ok && archived.reason === "kind_default");
  assert.deepEqual(archived.kinds, ["ship", "bugfix"]);
  assert.equal(archived.current.id, workflow.id);
  const removed = f.workflows.remove(workflow.id, workflow.draftRevision);
  assert.ok(!removed.ok && removed.reason === "kind_default");
  assert.deepEqual(removed.kinds, ["ship", "bugfix"]);
  // Checked before the revision: a stale revision still names the rule, as the route always did.
  const stale = f.workflows.archive(workflow.id, workflow.draftRevision + 3);
  assert.ok(!stale.ok && stale.reason === "kind_default");

  assert.equal(f.store.getWorkflow(workflow.id)?.archivedAt, null, "nothing was written");
  assert.deepEqual(f.events, [], "nothing was published");

  const builtin = f.workflows.archive(NO_MISTAKES_REVIEW_WORKFLOW_ID, 1);
  assert.ok(!builtin.ok && builtin.reason === "builtin");
  assert.ok(!f.workflows.remove("missing", 1).ok);
});

test("PersonaManager refuses a repository-access write while the preview is off, before reading the row", (t) => {
  const setFlag = overrideFeatureFlag(t, PERSONA_REPOSITORY_ACCESS_FLAG_ID, false);
  const f = fixture();
  const before = f.personas.list(true).length;
  const created = f.personas.create({ name: "Reader", description: "", guidanceMarkdown: "# Read", runner: null, model: null, repositoryAccess: "read" });
  assert.deepEqual(created, { ok: false, reason: "flag_disabled", flag: PERSONA_REPOSITORY_ACCESS_FLAG_ID, current: null });
  assert.equal(f.personas.list(true).length, before);

  const plain = f.personas.create({ name: "Plain", description: "", guidanceMarkdown: "# Read", runner: null, model: null });
  assert.ok(plain.ok);
  const set = f.personas.setRepositoryAccess(plain.persona.id, { expectedAccessRevision: 1, repositoryAccess: "read" });
  assert.deepEqual(set, { ok: false, reason: "flag_disabled", flag: PERSONA_REPOSITORY_ACCESS_FLAG_ID, current: null });
  assert.deepEqual(f.personas.setRepositoryAccess("missing", { expectedAccessRevision: 1, repositoryAccess: "read" }),
    { ok: false, reason: "flag_disabled", flag: PERSONA_REPOSITORY_ACCESS_FLAG_ID, current: null });

  setFlag(true);
  const allowed = f.personas.setRepositoryAccess(plain.persona.id, { expectedAccessRevision: plain.persona.repositoryAccessRevision ?? 1, repositoryAccess: "read" });
  assert.ok(allowed.ok, JSON.stringify(allowed));
  assert.equal(allowed.persona.repositoryAccess, "read");
});

test("/api archive and delete of a kind default return today's 409 and sentence", async (t) => {
  const f = fixture();
  const workflow = f.draft();
  defaultFor(t, workflow.id);
  const archived = await f.request(`/api/workflows/${workflow.id}`, "DELETE", { expectedDraftRevision: workflow.draftRevision });
  assert.deepEqual(archived, { status: 409, body: {
    error: "Used as the dispatch default for ship, bugfix. Choose another dispatch default before archiving this workflow",
  } });
  const deleted = await f.request(`/api/workflows/${workflow.id}/delete`, "POST", { expectedDraftRevision: workflow.draftRevision });
  assert.deepEqual(deleted, { status: 409, body: {
    error: "Used as the dispatch default for ship, bugfix. Choose another dispatch default before deleting this workflow",
  } });
  // A built-in is still refused as a built-in, whatever names it.
  defaultFor(t, NO_MISTAKES_REVIEW_WORKFLOW_ID);
  const builtin = await f.request(`/api/workflows/${NO_MISTAKES_REVIEW_WORKFLOW_ID}`, "DELETE", { expectedDraftRevision: 1 });
  assert.equal(builtin.status, 409);
  assert.equal(builtin.body.code, "workflow_builtin");
  // And a workflow no default names archives as before.
  const other = f.draft();
  const ok = await f.request(`/api/workflows/${other.id}`, "DELETE", { expectedDraftRevision: other.draftRevision });
  assert.equal(ok.status, 200);
});

test("/api Persona repository-access writes return today's 403 while the preview is off", async (t) => {
  const setFlag = overrideFeatureFlag(t, PERSONA_REPOSITORY_ACCESS_FLAG_ID, false);
  const f = fixture();
  const created = await f.request("/api/personas", "POST", { name: "Reader", guidanceMarkdown: "# Read", repositoryAccess: "read" });
  assert.deepEqual(created, { status: 403, body: REPOSITORY_ACCESS_OFF });
  const plain = await f.request("/api/personas", "POST", { name: "Plain", guidanceMarkdown: "# Read", repositoryAccess: "none" });
  assert.equal(plain.status, 201);
  const set = await f.request(`/api/personas/${String(plain.body.id)}/repository-access`, "PATCH", { expectedAccessRevision: 1, repositoryAccess: "none" });
  assert.deepEqual(set, { status: 403, body: REPOSITORY_ACCESS_OFF });
  // The flag was checked before the row is looked up, so a missing Persona is refused the same way.
  const missing = await f.request("/api/personas/missing/repository-access", "PATCH", { expectedAccessRevision: 1, repositoryAccess: "read" });
  assert.deepEqual(missing, { status: 403, body: REPOSITORY_ACCESS_OFF });

  setFlag(true);
  const nowMissing = await f.request("/api/personas/missing/repository-access", "PATCH", { expectedAccessRevision: 1, repositoryAccess: "read" });
  assert.equal(nowMissing.status, 404);
  assert.equal(nowMissing.body.code, "persona_not_found");
});

test("the library tool refuses the same kind-default and repository-access requests with its own codes", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const setAccess = overrideFeatureFlag(t, PERSONA_REPOSITORY_ACCESS_FLAG_ID, false);
  const f = fixture();
  const workflow = f.draft();
  defaultFor(t, workflow.id);
  const revision = { workflowId: workflow.id, expectedDraftRevision: workflow.draftRevision };
  for (const [path, method, operation] of [
    [`/api/workflows/${workflow.id}`, "DELETE", "archive_workflow"],
    [`/api/workflows/${workflow.id}/delete`, "POST", "delete_workflow"],
  ] as const) {
    const api = await f.request(path, method, { expectedDraftRevision: workflow.draftRevision });
    assert.equal(api.status, 409);
    assert.equal(api.body.code, undefined, "/api keeps today's body, which has no code");
    const mcp = await f.library(t, operation, revision);
    assert.equal(mcp.status, 409, operation);
    assert.equal(mcp.body.code, "kind_default", operation);
    assert.deepEqual((mcp.body.current as { kinds: string[] }).kinds, ["ship", "bugfix"]);
  }
  assert.ok(f.store.getWorkflow(workflow.id), "neither surface archived or deleted it");

  // Repository access while its preview is off: 403 through both, each in its own words.
  const apiCreate = await f.request("/api/personas", "POST", { name: "Reader", guidanceMarkdown: "# Read", repositoryAccess: "read" });
  assert.deepEqual(apiCreate, { status: 403, body: REPOSITORY_ACCESS_OFF });
  const mcpCreate = await f.library(t, "create_persona", { name: "Reader", guidanceMarkdown: "# Read", repositoryAccess: "read" });
  assert.equal(mcpCreate.status, 403);
  assert.equal(mcpCreate.body.code, "flag_disabled");
  const plain = f.personas.create({ name: "Plain", description: "", guidanceMarkdown: "# Read", runner: null, model: null, repositoryAccess: "none" });
  assert.ok(plain.ok);
  const access = { expectedAccessRevision: plain.persona.repositoryAccessRevision ?? 1, repositoryAccess: "read" };
  assert.deepEqual(await f.request(`/api/personas/${plain.persona.id}/repository-access`, "PATCH", access), { status: 403, body: REPOSITORY_ACCESS_OFF });
  const mcpSet = await f.library(t, "set_persona_repository_access", { personaId: plain.persona.id, ...access });
  assert.equal(mcpSet.status, 403);
  assert.equal(mcpSet.body.code, "flag_disabled");
  setAccess(true);
  const allowed = await f.library(t, "set_persona_repository_access", { personaId: plain.persona.id, ...access });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
});
