import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: HTTP is the only write boundary for browser Persona edits. Every mutation
// must pass the shared Zod schema, stale revisions must preserve both tabs' text, and archive must
// remain a durable readable row instead of turning Delete into historical data loss.

const home = tempDir("mission-personas-http-");
process.env.HARNESS_HOME = join(home, "state");
for (const prefix of ["MISSION_", "FLEET_", "HARNESS_"]) {
  delete process.env[`${prefix}WORKFLOW_PERSONA_MODEL`];
  delete process.env[`${prefix}LLM_RUNNER`];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");

const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  clearWorkflowTables(db);
  db.exec(`DELETE FROM app_config WHERE key = 'llm'`);
  const registry = new Registry();
  const personas = new PersonaManager(registry, new WorkflowStore(db));
  const app = buildApp({
    registry,
    reviews: null as never,
    tasks: null as never,
    queues: null as never,
    personas,
  });
  const request = (path: string, init?: RequestInit) =>
    app.request(path, { ...init, headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...init?.headers } });
  return { registry, request };
}

test("create uses parseBody, returns 201, preserves Markdown, and includes effective values", async () => {
  const { request } = fixture();
  const malformed = await request("/api/personas", { method: "POST", body: JSON.stringify({ name: "No guidance" }) });
  assert.equal(malformed.status, 400);

  const guidanceMarkdown = "# Review\r\n\r\nExact trailing space  \r\n";
  const response = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Quality", guidanceMarkdown }),
  });
  assert.equal(response.status, 201);
  const persona = (await response.json()) as {
    id: string;
    guidanceMarkdown: string;
    revision: number;
    execution: { runner: { id: string }; model: { id: string } };
  };
  assert.equal(persona.guidanceMarkdown, guidanceMarkdown);
  assert.equal(persona.revision, 1);
  assert.equal(persona.execution.runner.id, "claude");
  assert.equal(persona.execution.model.id, "claude-sonnet-5-5");

  const read = await request(`/api/personas/${persona.id}`);
  assert.equal(read.status, 200);
  assert.equal(((await read.json()) as { guidanceMarkdown: string }).guidanceMarkdown, guidanceMarkdown);
});

test("Persona defaults publish the shipped model for each runner", async () => {
  const { request } = fixture();
  const response = await request("/api/personas/defaults");
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).models, {
    claude: { id: "claude-sonnet-5-5", source: "default" },
    codex: { id: "gpt-6.2-sol", source: "default" },
    gemini: { id: "gemini-2.5-flash", source: "default" },
  });
});

test("Persona defaults expose the daemon-resolved environment model", async () => {
  const { request } = fixture();
  process.env.MISSION_WORKFLOW_PERSONA_MODEL = "model-from-daemon-env";
  try {
    const response = await request("/api/personas/defaults");
    assert.equal(response.status, 200);
    const defaults = (await response.json()) as {
      runner: { id: string };
      models: Record<string, { id: string; source: string }>;
    };
    assert.equal(defaults.runner.id, "claude");
    assert.deepEqual(defaults.models.claude, { id: "model-from-daemon-env", source: "env" });
    assert.deepEqual(defaults.models.codex, { id: "model-from-daemon-env", source: "env" });
  } finally {
    delete process.env.MISSION_WORKFLOW_PERSONA_MODEL;
  }
});

test("two tabs editing one revision get a stable 409 with the current row", async () => {
  const { request } = fixture();
  const created = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Quality", guidanceMarkdown: "# Original" }),
  });
  const persona = (await created.json()) as { id: string };
  const first = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, guidanceMarkdown: "# First tab" }),
  });
  assert.equal(first.status, 200);

  const stale = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, guidanceMarkdown: "# Second tab" }),
  });
  assert.equal(stale.status, 409);
  const conflict = (await stale.json()) as {
    code: string;
    current: { guidanceMarkdown: string; revision: number };
  };
  assert.equal(conflict.code, "persona_revision_conflict");
  assert.equal(conflict.current.guidanceMarkdown, "# First tab");
  assert.equal(conflict.current.revision, 2);
});

test("normalized-name conflicts are 409 and malformed patches remain 400", async () => {
  const { request } = fixture();
  await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Code Quality", guidanceMarkdown: "# One" }),
  });
  const duplicate = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: " ＣODE   quality ", guidanceMarkdown: "# Two" }),
  });
  assert.equal(duplicate.status, 409);
  assert.equal(((await duplicate.json()) as { code: string }).code, "persona_name_conflict");

  const emptyPatch = await request("/api/personas/whatever", {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1 }),
  });
  assert.equal(emptyPatch.status, 400);
});

test("Persona create and update bodies are bounded before schema parsing", async () => {
  const { request } = fixture();
  const oversizedGuidance = "\u0000".repeat(110_000);
  const create = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Too large", guidanceMarkdown: oversizedGuidance }),
  });
  assert.equal(create.status, 413);

  const update = await request("/api/personas/missing", {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, guidanceMarkdown: oversizedGuidance }),
  });
  assert.equal(update.status, 413);
});

test("DELETE is parsed soft archive: hidden from active list, readable, and immutable", async () => {
  const { request } = fixture();
  const created = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Archive me", guidanceMarkdown: "# Durable" }),
  });
  const persona = (await created.json()) as { id: string };

  const unparsed = await request(`/api/personas/${persona.id}`, { method: "DELETE", body: "{}" });
  assert.equal(unparsed.status, 400);
  const archived = await request(`/api/personas/${persona.id}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision: 1 }),
  });
  assert.equal(archived.status, 200);
  assert.equal(typeof ((await archived.json()) as { archivedAt: number }).archivedAt, "number");

  // Every listing also carries the Personas this build ships, so "hidden" is asserted about
  // the operator's own rows rather than about an empty catalog.
  const authored = (list: Array<{ id: string; builtin: boolean }>) => list.filter((p) => !p.builtin);
  assert.deepEqual(
    authored((await (await request("/api/personas")).json()) as Array<{ id: string; builtin: boolean }>),
    [],
  );
  const all = authored(
    (await (await request("/api/personas?includeArchived=true")).json()) as Array<{ id: string; builtin: boolean }>,
  );
  assert.equal(all[0]?.id, persona.id);
  assert.equal((await request(`/api/personas/${persona.id}`)).status, 200);

  const edit = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 2, description: "No" }),
  });
  assert.equal(edit.status, 409);
  assert.equal(((await edit.json()) as { code: string }).code, "persona_archived");
});

// The built-ins are the one part of the catalog HTTP cannot write. The refusal has to arrive
// as a distinct code, because the browser's only alternative - "revision conflict" - reads as
// something a reload would clear, and no reload will ever make this write succeed.
test("built-in Personas are served, refuse edits and archives, and reserve their names", async () => {
  const { request } = fixture();
  const listed = (await (await request("/api/personas")).json()) as Array<{
    id: string;
    name: string;
    builtin: boolean;
    revision: number;
    execution: { model: { id: string } };
  }>;
  const builtin = listed.find((persona) => persona.builtin);
  assert.ok(builtin, "a fresh install serves the shipped Personas with no import");
  assert.equal(listed.filter((persona) => persona.builtin).length, BUILTIN_PERSONAS.length);
  // Served like any other Persona, including the resolved provider and model a run would use.
  assert.equal(builtin.execution.model.id, "claude-sonnet-5-5");
  assert.equal((await request(`/api/personas/${builtin.id}`)).status, 200);

  const edit = await request(`/api/personas/${builtin.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: builtin.revision, description: "Mine now" }),
  });
  assert.equal(edit.status, 409);
  const failure = (await edit.json()) as { code: string; error: string; current: { id: string } };
  assert.equal(failure.code, "persona_builtin");
  assert.match(failure.error, /Duplicate it/);
  assert.equal(failure.current.id, builtin.id);

  const archived = await request(`/api/personas/${builtin.id}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision: builtin.revision }),
  });
  assert.equal(archived.status, 409);
  assert.equal(((await archived.json()) as { code: string }).code, "persona_builtin");

  const taken = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: builtin.name, guidanceMarkdown: "# Mine" }),
  });
  assert.equal(taken.status, 409);
  assert.equal(((await taken.json()) as { code: string }).code, "persona_name_conflict");

  // Duplicate is the way through, and its copy is an ordinary Persona.
  const copy = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: `${builtin.name} copy`, guidanceMarkdown: "# Mine" }),
  });
  assert.equal(copy.status, 201);
  assert.equal(((await copy.json()) as { builtin: boolean }).builtin, false);
});

test("missing ids and invalid archive-list queries are explicit", async () => {
  const { request } = fixture();
  assert.equal((await request("/api/personas/missing")).status, 404);
  assert.equal(
    (await request("/api/personas/foreman")).status,
    404,
    "Foreman's fixed System profile is not a Persona API row",
  );
  const listed = (await (await request("/api/personas")).json()) as Array<{ id: string }>;
  assert.equal(listed.some((persona) => persona.id === "foreman"), false);
  assert.equal((await request("/api/personas?includeArchived=maybe")).status, 400);
});

test("changing the app provider refreshes effective Persona values in the SSE snapshot", async () => {
  const { registry, request } = fixture();
  await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Follows app", guidanceMarkdown: "# Review" }),
  });
  assert.equal(registry.snapshot().personas[0]?.execution.runner.id, "claude");

  const changed = await request("/api/llm/config", {
    method: "PUT",
    body: JSON.stringify({ runner: "codex" }),
  });
  assert.equal(changed.status, 200);
  const execution = registry.snapshot().personas[0]?.execution;
  assert.equal(execution?.runner.id, "codex");
  assert.equal(execution?.model.id, "gpt-6.2-sol");
});

test("an effort the merged provider and model cannot run is a 400 that leaves the row unchanged", async () => {
  const { request } = fixture();
  const created = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Effortful", guidanceMarkdown: "# E", runner: "claude", effort: "max" }),
  });
  assert.equal(created.status, 201);
  const persona = (await created.json()) as { id: string; revision: number; effort: string | null };
  assert.equal(persona.effort, "max");

  // Repointing at a model that lacks `max` without changing the effort: the request itself
  // names a combination that cannot run, so it is a 400 rather than the generic 409 refusal.
  const refused = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, runner: "codex", model: "gpt-5.6-luna" }),
  });
  assert.equal(refused.status, 400);
  const body = (await refused.json()) as { error: string; code: string };
  assert.equal(body.error, "reasoning effort is not supported by this provider and model");
  assert.equal(body.code, "persona_unsupported_effort");

  const stored = (await (await request(`/api/personas/${persona.id}`)).json()) as {
    revision: number;
    runner: string | null;
    model: string | null;
    effort: string | null;
  };
  assert.deepEqual(
    { revision: stored.revision, runner: stored.runner, model: stored.model, effort: stored.effort },
    { revision: 1, runner: "claude", model: null, effort: "max" },
  );

  const createRefused = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "Bad effort", guidanceMarkdown: "# B", runner: "codex", model: "gpt-5.6-luna", effort: "max" }),
  });
  assert.equal(createRefused.status, 400);
  assert.deepEqual(await createRefused.json(), {
    error: "reasoning effort is not supported by this provider and model",
    code: "persona_unsupported_effort",
    current: null,
  });
  const listed = (await (await request("/api/personas")).json()) as Array<{ name: string }>;
  assert.equal(listed.some((persona) => persona.name === "Bad effort"), false);
});

test("an effort-only patch on an unknown stored provider is checked as inherited and keeps the id", async () => {
  const { request } = fixture();
  const created = await request("/api/personas", {
    method: "POST",
    body: JSON.stringify({ name: "From a newer build", guidanceMarkdown: "# N" }),
  });
  assert.equal(created.status, 201);
  const persona = (await created.json()) as { id: string };
  db.prepare("UPDATE personas SET runner_id = ? WHERE id = ?").run("newer-runner", persona.id);

  const refused = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, effort: "max" }),
  });
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { code: string }).code, "persona_unsupported_effort");

  const accepted = await request(`/api/personas/${persona.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: 1, effort: "high" }),
  });
  assert.equal(accepted.status, 200);
  const stored = (await accepted.json()) as { runner: string | null; effort: string | null; revision: number };
  assert.deepEqual(
    { runner: stored.runner, effort: stored.effort, revision: stored.revision },
    { runner: "newer-runner", effort: "high", revision: 2 },
  );
});
