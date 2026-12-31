// `workflow_library` carded writes end to end: a stdio MCP client, the real daemon routes, the
// Library's managers and SQLite. Phase 4 of docs/plans/mcp-workflow-authoring/: publishing, a
// built-in's round limits, an in-use Persona and Grill each raise an Inbox card, and only a
// person's answer on it applies the write, to the state the card showed.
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
import { WORKFLOW_MCP_AUTHORING_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import { WORKFLOW_LIBRARY_WRITE_EVENT } from "../src/shared/workflow-library-mcp.ts";
import { WORKFLOW_AUTHORING_APPLY, WORKFLOW_AUTHORING_DECISION, WORKFLOW_AUTHORING_DECLINE } from "../src/shared/workflow-authoring-cards.ts";

const home = tempDir("mission-mcp-workflow-library-cards-");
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
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowCommandManager } = await import("../src/server/workflows/commands.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { captureSettingsCatalogs, parseSettingsCatalogPayload } = await import("../src/server/settings-backups/catalogs.ts");
const db = await import("../src/server/db.ts");
after(() => rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true }));
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

type Reply = { ok: boolean; code?: string; message?: string } & Record<string, any>;
type Audit = { actor: string; operation: string; targetKind: string; targetId: string | null; proposalReviewId?: string;
  revisionBefore: number | null; revisionAfter: number | null; outcome: string; code?: string };

async function fixture(t: TestContext) {
  const registry = new Registry();
  const releaseCredentials = maintainScoutSessionCredentials(registry);
  const caller = registry.registerSdkSession({ id: `sdk:library-carder-${randomUUID()}`,
    agent: "claude", name: "Library carder", cwd: home, agentSessionId: `native-${randomUUID()}` });
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const reviews = new ReviewManager(registry);
  const app = buildApp({ registry, workflows, personas, sessionActions, workflowCommands: new WorkflowCommandManager(registry, workflows.store),
    tasks: new TaskManager(registry), queues: new QueueManager(registry), reviews });
  const events: Array<{ type: string } & Record<string, any>> = [];
  const unsubscribe = registry.subscribe((event) => events.push(event as { type: string }));
  const server = serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  const client = new Client({ name: "workflow-library-cards-test", version: "1" });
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
  const headers = { host: `127.0.0.1:${port}`, "content-type": "application/json", "x-harness-token": ensureToken() };
  /** The library route as another signed session, for what one session may read of another's. */
  async function libraryAs(sessionId: string, operation: string, input: Record<string, unknown>): Promise<{ status: number; body: Reply }> {
    const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(sessionId)}`), "utf8").trim();
    const response = await app.request("/mcp/workflow-library", { method: "POST", body: JSON.stringify({ operation, input }),
      headers: { ...headers, [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential } });
    return { status: response.status, body: await response.json() as Reply };
  }
  /** Answer a card as the dashboard posts it: apply, decline, or a dismissal. */
  async function answer(reviewId: string, choice: "apply" | "decline" | "dismiss", by: "human" | "foreman" = "human") {
    const body = choice === "dismiss"
      ? { action: "dismiss", by }
      : { action: "answer", by, selections: [{ decisionId: WORKFLOW_AUTHORING_DECISION,
        selected: [choice === "apply" ? WORKFLOW_AUTHORING_APPLY : WORKFLOW_AUTHORING_DECLINE], other: null }] };
    // `human` is the dashboard's own same-origin fetch, with no agent marker; Foreman carries the
    // machine token, so the route lets it through to the card's own actor check.
    const callerHeaders: Record<string, string> = by === "human"
      ? { host: headers.host, "content-type": "application/json", "sec-fetch-site": "same-origin" }
      : { ...headers, "x-mission-operation-actor": "foreman" };
    const response = await app.request(`/api/reviews/${reviewId}/resolve`, { method: "POST", headers: callerHeaders, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  }
  /** Publish through the Library's own route, as the builder's Publish does. */
  async function libraryPublish(workflowId: string, expectedDraftRevision: number) {
    const response = await app.request(`/api/workflows/${workflowId}/publish`, { method: "POST", headers,
      body: JSON.stringify({ expectedDraftRevision }) });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { version: { id: string; version: number } };
  }
  const audits = (sessionId = caller.id): Audit[] => (db.openDb()
    .prepare("SELECT payload FROM session_events WHERE session_id = ? AND kind = ? ORDER BY id")
    .all(sessionId, WORKFLOW_LIBRARY_WRITE_EVENT) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as Audit);
  return { registry, caller, workflows, personas, sessionActions, reviews, library, libraryAs, answer, libraryPublish, audits, events };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function seedPersona(f: Fixture, name = `Reviewer ${randomUUID().slice(0, 8)}`) {
  const created = f.personas.create({ name, description: "Reads diffs.", guidanceMarkdown: "# Review\nRead carefully.\n", runner: null, model: null });
  assert.ok(created.ok);
  return created.persona;
}

/** A custom workflow of one stage, a Persona beside the lint Command, published as version 1 through the Library. */
async function publishedWorkflow(f: Fixture, personaId: string) {
  const created = await f.library("create_workflow", { name: `Carded ${randomUUID().slice(0, 6)}`,
    stages: [{ members: [{ persona: personaId }, { check: "lint" }] }] });
  assert.equal(created.ok, true, JSON.stringify(created));
  const v1 = await f.libraryPublish(created.workflow.id, created.draftRevision);
  return { id: created.workflow.id as string, draftRevision: created.draftRevision as number, v1: v1.version };
}

test("request_publish with rebindMyBinding: a human's answer publishes version 2 with attribution and moves the binding", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);

  // Duplicate a built-in, give it a stage list, publish version 1 through the Library and bind to it.
  const copy = await f.library("duplicate_workflow", { sourceWorkflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, name: `Loop ${randomUUID().slice(0, 6)}` });
  const id = copy.workflow.id as string;
  const first = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: copy.draftRevision,
    stages: [{ members: [{ persona: persona.id }, { check: "lint" }] }], confirmReplaceGraph: true });
  assert.equal(first.validation.valid, true, JSON.stringify(first.validation.errors));
  const v1 = (await f.libraryPublish(id, first.draftRevision)).version;
  const bound = f.workflows.createBinding({ workflowVersionId: v1.id, sessionId: f.caller.id, triggerMode: "manual", deliveryMode: "preview" });
  assert.ok(bound.ok, JSON.stringify(bound));

  // Edit with stages, validate, then ask to publish and move this session's binding.
  const second = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: first.draftRevision,
    stages: [{ members: [{ persona: persona.id }, { check: "lint" }] }, { members: [{ check: "test" }] }] });
  assert.equal((await f.library("validate", { workflowId: id, expectedDraftRevision: second.draftRevision })).valid, true);
  const requested = await f.library("request_publish", { workflowId: id, expectedDraftRevision: second.draftRevision, rebindMyBinding: true });
  assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
  const reviewId = requested.reviewId as string;

  // The card is the daemon's words, with the apply labelled by its version.
  const card = f.registry.getReview(reviewId)!;
  assert.equal(card.kind, "input");
  assert.equal(card.waitMode, "message");
  assert.equal(card.title, `Publish version 2 of ${copy.workflow.name}?`);
  assert.deepEqual(card.decisions![0]!.options.map((option) => option.label), ["Publish v2", "Don't publish"]);
  assert.match(card.body ?? "", /\*\*Rebind:\*\*/);
  assert.match(card.body ?? "", /What changes against version 1/);
  assert.equal(f.workflows.store.listWorkflowVersionMetadata(id).length, 1, "nothing is published before the answer");
  assert.equal((await f.library("get_proposal", { reviewId })).proposal.status, "pending");

  // Foreman may not approve it; the card stays open.
  const foreman = await f.answer(reviewId, "apply", "foreman");
  assert.equal(foreman.status, 403, foreman.text);
  assert.equal(f.registry.getReview(reviewId)!.status, "pending");

  const approved = await f.answer(reviewId, "apply");
  assert.equal(approved.status, 200, approved.text);
  const v2 = f.workflows.store.getWorkflowVersion(id, 2)!;
  assert.ok(v2, "version 2 exists");
  assert.deepEqual(v2.publishedBy, { source: "session", sessionId: f.caller.id, sessionName: "Library carder", reviewId, approvedBy: "human" });
  assert.deepEqual(f.workflows.store.getWorkflowVersion(id, 1)!.publishedBy, { source: "library" });
  const binding = f.workflows.store.activeBindingForNote(noteKeyFor(f.caller))!;
  assert.equal(binding.workflowVersionId, v2.id, "the requester's binding moved to version 2");
  assert.deepEqual([binding.triggerMode, binding.deliveryMode], ["manual", "preview"], "the binding keeps its modes");
  assert.ok(f.events.some((event) => event.type === "workflow_upsert" && event.workflow?.id === id), "the builder hears of the version");

  const outcome = (await f.library("get_proposal", { reviewId })).proposal;
  assert.deepEqual([outcome.status, outcome.version, outcome.rebind], ["applied", 2, { applied: true }]);
  const version = await f.library("get_version", { workflowId: id, version: 2 });
  assert.equal(version.version.publishedBy.source, "session");
  assert.equal(version.changeSummary.comparedWith, 1);
  assert.ok(version.changeSummary.lines.length > 0);
  const workflow = await f.library("get_workflow", { workflowId: id });
  assert.deepEqual(workflow.versions.map((entry: { version: number; publishedBy?: { source: string } }) => [entry.version, entry.publishedBy?.source]),
    [[2, "session"], [1, "library"]]);

  // The same draft again is already that version: nothing to ask.
  const again = await f.library("request_publish", { workflowId: id, expectedDraftRevision: second.draftRevision });
  assert.deepEqual([again.status, again.version], ["already_published", 2]);

  assert.deepEqual(f.audits().filter((audit) => audit.operation === "request_publish").map((audit) => [audit.outcome, audit.actor]), [
    ["pending_approval", `session:${f.caller.id}`],
    ["refused_actor", "foreman"],
    ["applied", "human"],
  ]);
});

test("republishing an unchanged draft after a frozen Persona changed asks for version N+1, then is already published", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { id, draftRevision, v1 } = await publishedWorkflow(f, persona.id);
  assert.equal(v1.version, 1);
  const edited = f.personas.update(persona.id, { expectedRevision: persona.revision, guidanceMarkdown: "# Review\nRead twice.\n" });
  assert.ok(edited.ok);

  const refresh = await f.library("request_publish", { workflowId: id, expectedDraftRevision: draftRevision });
  assert.equal(refresh.status, "pending_approval", "a new snapshot is a new version, not already published");
  assert.match(f.registry.getReview(refresh.reviewId)!.body ?? "", /r1 → r2/, "the card names the refreshed snapshot");
  assert.equal((await f.answer(refresh.reviewId, "apply")).status, 200);
  const v2 = f.workflows.store.getWorkflowVersion(id, 2)!;
  const frozen = v2.graph.nodes.find((node) => node.kind === "persona");
  assert.ok(frozen && frozen.kind === "persona");
  assert.equal(frozen.persona.sourceRevision, edited.persona.revision, "version 2 froze the new guidance");

  const again = await f.library("request_publish", { workflowId: id, expectedDraftRevision: draftRevision });
  assert.deepEqual([again.status, again.version], ["already_published", 2]);
});

test("a card whose target changed settles stale; decline, dismissal, supersede and validation refuse to write", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { id, draftRevision } = await publishedWorkflow(f, persona.id);
  const edit = (revision: number, checks: string[]) => f.library("update_workflow", { workflowId: id, expectedDraftRevision: revision,
    stages: [{ members: [{ persona: persona.id }, ...checks.map((check) => ({ check }))] }] });

  // The draft moves on after the request: the card applies nothing.
  const moved = await edit(draftRevision, ["test"]);
  const stale = await f.library("request_publish", { workflowId: id, expectedDraftRevision: moved.draftRevision });
  const later = await edit(moved.draftRevision, ["lint"]);
  assert.equal((await f.answer(stale.reviewId, "apply")).status, 200);
  const staleOutcome = (await f.library("get_proposal", { reviewId: stale.reviewId })).proposal;
  assert.equal(staleOutcome.status, "stale");
  assert.match(staleOutcome.message, /draft changed/);
  assert.equal(f.workflows.store.listWorkflowVersionMetadata(id).length, 1, "nothing was published");

  // Another publish lands first: version N is taken.
  const raced = await f.library("request_publish", { workflowId: id, expectedDraftRevision: later.draftRevision });
  await f.libraryPublish(id, later.draftRevision);
  assert.equal((await f.answer(raced.reviewId, "apply")).status, 200);
  assert.equal((await f.library("get_proposal", { reviewId: raced.reviewId })).proposal.status, "stale");
  assert.equal(f.workflows.store.listWorkflowVersionMetadata(id).length, 2, "only the Library's publish landed");

  // Decline and dismissal write nothing.
  const next = await edit(later.draftRevision, ["test"]);
  const declined = await f.library("request_publish", { workflowId: id, expectedDraftRevision: next.draftRevision });
  assert.equal((await f.answer(declined.reviewId, "decline")).status, 200);
  assert.equal((await f.library("get_proposal", { reviewId: declined.reviewId })).proposal.status, "declined");
  const dismissed = await f.library("request_publish", { workflowId: id, expectedDraftRevision: next.draftRevision });
  assert.equal((await f.answer(dismissed.reviewId, "dismiss")).status, 200);
  assert.equal((await f.library("get_proposal", { reviewId: dismissed.reviewId })).proposal.status, "declined");

  // A newer request for the same workflow supersedes the open card.
  const older = await f.library("request_publish", { workflowId: id, expectedDraftRevision: next.draftRevision });
  const newer = await edit(next.draftRevision, ["lint"]);
  const replacing = await f.library("request_publish", { workflowId: id, expectedDraftRevision: newer.draftRevision });
  assert.equal(replacing.superseded, older.reviewId);
  assert.equal(f.registry.getReview(older.reviewId)!.status, "superseded");
  assert.equal((await f.library("get_proposal", { reviewId: older.reviewId })).proposal.status, "superseded");
  // The identical request again returns the open card rather than replacing it.
  const repeated = await f.library("request_publish", { workflowId: id, expectedDraftRevision: newer.draftRevision });
  assert.deepEqual([repeated.reviewId, repeated.superseded], [replacing.reviewId, null]);
  assert.equal(f.workflows.store.listWorkflowVersionMetadata(id).length, 2);
  // No binding to move: refused as invalid input, and no card is raised.
  const unbound = await f.library("request_publish", { workflowId: id, expectedDraftRevision: newer.draftRevision, rebindMyBinding: true });
  assert.equal(unbound.code, "invalid_input");

  // A draft with errors raises no card.
  const broken = await f.library("update_workflow", { workflowId: id, expectedDraftRevision: newer.draftRevision,
    graph: { nodes: [{ id: "session", kind: "session" }], edges: [] }, confirmReplaceGraph: true });
  const invalid = await f.library("request_publish", { workflowId: id, expectedDraftRevision: broken.draftRevision });
  assert.equal(invalid.code, "validation");
  assert.ok(invalid.diagnostics.length > 0);
});

test("the round-limit card changes a built-in's limits on a human's answer, and goes stale if they change first", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const before = builtin.bindingDefaults.maxRepairRounds;
  const target = before === 1 ? 2 : 1;
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });

  const custom = await f.library("create_workflow", { name: `Custom ${randomUUID().slice(0, 6)}` });
  assert.equal((await f.library("request_round_limit", { workflowId: custom.workflow.id, maxRepairRounds: 2 })).code, "invalid_input");

  const requested = await f.library("request_round_limit", { workflowId: builtin.id, maxRepairRounds: target });
  assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
  const card = f.registry.getReview(requested.reviewId)!;
  assert.match(card.body ?? "", new RegExp(`Repair rounds: ${before} → ${target}`));
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, before, "unchanged until answered");
  assert.equal((await f.answer(requested.reviewId, "apply")).status, 200);
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, target);

  // Changed in the Library before the answer: the card shows what is no longer true.
  const stale = await f.library("request_round_limit", { workflowId: builtin.id, maxRepairRounds: null });
  assert.ok(f.workflows.setBuiltinRoundLimit(builtin.id, before === 3 ? 4 : 3).ok);
  assert.equal((await f.answer(stale.reviewId, "apply")).status, 200);
  assert.equal((await f.library("get_proposal", { reviewId: stale.reviewId })).proposal.status, "stale");
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, before === 3 ? 4 : 3);
});

// Longer than any clip a card once applied, so a card showing it whole shows every character.
const LONG_DESCRIPTION = `${"Reads each diff twice and checks its tests. ".repeat(10)}Ends here.`;

test("an edit to a Persona a task uses waits for the operator, then updates it and announces it", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  db.upsertTask(mkTask({ id: `task-${randomUUID()}`, title: "Uses the reviewer", status: "running", personaId: persona.id }));

  const oversized = await f.library("update_persona", { personaId: persona.id, expectedRevision: persona.revision,
    guidanceMarkdown: Array.from({ length: 60 }, (_, line) => `Step ${line}.`).join("\n") });
  assert.equal(oversized.code, "invalid_input", JSON.stringify(oversized));
  assert.match(oversized.message ?? "", /too large to show whole on an approval card/);

  const requested = await f.library("update_persona", { personaId: persona.id, expectedRevision: persona.revision,
    description: LONG_DESCRIPTION, guidanceMarkdown: "# Review\nRead twice.\n" });
  assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
  const card = f.registry.getReview(requested.reviewId)!;
  assert.match(card.body ?? "", /Task Uses the reviewer/);
  assert.ok((card.body ?? "").includes(`description: Reads diffs. → ${LONG_DESCRIPTION}`), "the card shows the whole new description");
  assert.match(card.body ?? "", /- Read carefully\.\n\+ Read twice\./);
  assert.equal(f.personas.get(persona.id)!.revision, persona.revision);

  const upserts = () => f.events.filter((event) => event.type === "persona_upsert" && event.persona?.id === persona.id).length;
  const announced = upserts();
  assert.equal((await f.answer(requested.reviewId, "apply")).status, 200);
  const updated = f.personas.get(persona.id)!;
  assert.deepEqual([updated.revision, updated.guidanceMarkdown], [persona.revision + 1, "# Review\nRead twice.\n"]);
  assert.ok(upserts() > announced, "the Persona's upsert follows the commit");
  const outcome = (await f.library("get_proposal", { reviewId: requested.reviewId })).proposal;
  assert.deepEqual([outcome.status, outcome.revisionAfter], ["applied", persona.revision + 1]);
  assert.deepEqual(f.audits().filter((audit) => audit.proposalReviewId === requested.reviewId).map((audit) => [audit.outcome, audit.actor]),
    [["pending_approval", `session:${f.caller.id}`], ["applied", "human"]]);
});

test("Grill's edit and reset each wait for the operator", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const grill = f.sessionActions.get("builtin:grill")!;
  const shipped = grill.promptMarkdown;

  const edit = await f.library("update_session_action", { sessionActionId: grill.id, expectedRevision: grill.revision,
    promptMarkdown: `${shipped}\nAsk one question at a time.` });
  assert.equal(edit.status, "pending_approval", JSON.stringify(edit));
  assert.match(f.registry.getReview(edit.reviewId)!.body ?? "", /\+ Ask one question at a time\./);
  assert.equal((await f.answer(edit.reviewId, "apply")).status, 200);
  const edited = f.sessionActions.get(grill.id)!;
  assert.equal(edited.promptMarkdown, `${shipped}\nAsk one question at a time.`);
  assert.equal(edited.customized, true);

  // A custom action has nothing to reset to.
  const custom = await f.library("create_session_action", { name: `Mine ${randomUUID().slice(0, 6)}`, promptMarkdown: "Do it." });
  assert.equal((await f.library("reset_session_action", { sessionActionId: custom.sessionAction.id, expectedRevision: 1 })).code, "invalid_input");

  const reset = await f.library("reset_session_action", { sessionActionId: grill.id, expectedRevision: edited.revision });
  assert.equal(reset.status, "pending_approval", JSON.stringify(reset));
  assert.match(f.registry.getReview(reset.reviewId)!.title, /Reset Grill/);
  assert.equal((await f.answer(reset.reviewId, "apply")).status, 200);
  const restored = f.sessionActions.get(grill.id)!;
  assert.equal(restored.promptMarkdown, shipped);
  assert.notEqual(restored.customized, true);
});

test("get_proposal reads only the caller's own requests", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const requested = await f.library("request_round_limit", { workflowId: builtin.id, maxRepairRounds: builtin.bindingDefaults.maxRepairRounds === 1 ? 2 : 1 });
  const other = f.registry.registerSdkSession({ id: `sdk:other-${randomUUID()}`, agent: "claude", name: "Other", cwd: home,
    agentSessionId: `native-${randomUUID()}` });
  const read = await f.libraryAs(other.id, "get_proposal", { reviewId: requested.reviewId });
  assert.deepEqual([read.status, read.body.code], [404, "not_found"]);
  assert.equal((await f.library("get_proposal", { reviewId: requested.reviewId })).proposal.status, "pending");
  assert.equal((await f.library("get_proposal", { reviewId: randomUUID() })).code, "not_found");
});

test("a version's attribution survives a settings backup round trip, and an export without it still restores", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const { id, v1 } = await publishedWorkflow(f, persona.id);
  const captured = captureSettingsCatalogs(f.workflows.store);
  const payload = (domain: string) => captured.find((entry) => entry.domain === domain)!.payload as Array<Record<string, any>>;
  const versions = parseSettingsCatalogPayload("workflow-versions", JSON.parse(JSON.stringify(payload("workflow-versions")))) as Array<Record<string, any>>;
  const exported = versions.find((version) => version.id === v1.id)!;
  assert.deepEqual(exported.publishedBy, { source: "library" });
  const older = versions.map(({ publishedBy: _publishedBy, ...version }) => version);
  parseSettingsCatalogPayload("workflow-versions", older);

  // Restoring either over the same database finds the versions unchanged: attribution is not
  // frozen content. Scoped to this workflow: another test in this file leaves a draft with errors.
  for (const workflowVersions of [versions, older]) {
    db.inTransaction(() => f.workflows.store.restoreSettingsCatalogsInTransaction({
      personas: payload("personas") as never,
      sessionActions: payload("session-actions") as never,
      workflowCommands: payload("workflow-commands") as never,
      workflows: payload("workflow-definitions").filter((workflow) => workflow.id === id) as never,
      workflowVersions: workflowVersions.filter((version) => version.workflowId === id) as never,
    }));
  }
  assert.deepEqual(f.workflows.store.getWorkflowVersion(id, 1)!.publishedBy, { source: "library" });
});

test("a V2 workflow's publish card says it is V2, and approving it publishes it", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const name = `Second ${randomUUID().slice(0, 6)}`;
  const created = await f.library("create_workflow", { name, engine: "v2", stages: [{ members: [{ persona: persona.id }] }] });
  assert.equal(created.ok, true, JSON.stringify(created));
  const at = { workflowId: created.workflow.id as string, expectedDraftRevision: created.draftRevision as number };
  const requested = await f.library("request_publish", at);
  assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
  assert.equal(f.registry.getReview(requested.reviewId)!.title, `Publish version 1 of ${name} (V2)?`);
  const approved = await f.answer(requested.reviewId, "apply");
  assert.equal(approved.status, 200, approved.text);
  assert.ok(f.workflows.store.getWorkflowVersion(at.workflowId, 1));
});

test("a V2 session's publish card says it is bound, and moving its binding is refused in V2's words", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  overrideFeatureFlag(t, WORKFLOWS_V2_FLAG_ID, true);
  const f = await fixture(t);
  const persona = seedPersona(f);
  const name = `Bound ${randomUUID().slice(0, 6)}`;
  const created = await f.library("create_workflow", { name, engine: "v2", stages: [{ members: [{ persona: persona.id }] }] });
  const workflowId = created.workflow.id as string;
  const published = f.workflows.publish(workflowId, created.draftRevision as number);
  assert.ok(published.ok);
  const edited = await f.library("update_workflow", { workflowId, expectedDraftRevision: created.draftRevision, bindingDefaults: { ...published.workflow.bindingDefaults, maxRepairRounds: 7 } });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const at = { workflowId, expectedDraftRevision: edited.draftRevision as number };
  const said = async (): Promise<string> => {
    const requested = await f.library("request_publish", at);
    assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
    return JSON.stringify(f.registry.getReview(requested.reviewId));
  };
  assert.match(await said(), /is not bound to this workflow/);

  // A V2 binding is known to the registry, not to V1's store. Paused is a V2 binding whose run is over.
  for (const state of ["active", "paused"] as const) {
    f.registry.upsertWorkflowBinding({ id: "v2-binding", workflowVersionId: published.version.id, workflowId, workflowName: name,
      workflowVersion: 1, noteKey: noteKeyFor(f.registry.getSession(f.caller.id)!), sessionId: f.caller.id, repoRoot: null,
      triggerMode: "manual", deliveryMode: "preview", state, updatedAt: 1 }, "v2");
    const card = await said();
    assert.match(card, /is bound to this workflow/, state);
    assert.match(card, /1 active binding stays on older versions/, state);
  }
  const moved = await f.library("request_publish", { ...at, rebindMyBinding: true });
  assert.deepEqual([moved.code, moved.message, moved.issues![0]!.path],
    ["invalid_input", "A V2 binding can't be moved to the new version from here yet.", "input.rebindMyBinding"]);
});
