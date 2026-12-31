import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import type { WorkflowShare, WorkflowSharePreview } from "../src/shared/workflow-v2/share.ts";
import { emptyHome, type ShareHome } from "./helpers/workflow-share.ts";
import { tempDir } from "./temp-root.mjs";

// What a file must never do: give a judge your files, point a Persona at a path, bring in a
// command, or carry anything the preview wouldn't show.

const dir = tempDir("mission-workflow-v2-share-safety-");
process.env.MISSION_HOME = dir;
const { closeDb, openDb } = await import("../src/server/db.ts");

let last: ShareHome | null = null;
const home = async (): Promise<ShareHome> => (last = await emptyHome());

after(async () => {
  await last?.stop();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

/** Two judges that ask to read files, and one Command. */
async function asking(): Promise<WorkflowShare> {
  const from = await home();
  const ann = from.persona("Ann", { repositoryAccess: "read" });
  const bob = from.persona("Bob", { repositoryAccess: "read" });
  const view = from.commands.get("test")!;
  assert.equal(from.commands.replace("test", {
    expectedRevision: view.revision, defaultCommand: ["secret-tool", "--token=abc"], maxRuns: view.maxRuns, timeoutMs: null,
    overrides: [{ repoRoot: "/work/hidden-repository", command: ["other-tool"] }] as never,
    onUnavailable: view.onUnavailable, onBudgetExhausted: view.onBudgetExhausted, inspectorSeverity: view.inspectorSeverity,
  }).ok, true);
  return from.share(from.workflow("Asking", [[{ persona: ann.id }, { persona: bob.id }], [{ slot: "test" }]]).id);
}

const access = (at: ShareHome): Record<string, string> =>
  Object.fromEntries(at.personas.list().filter((item) => !item.builtin).map((item) => [item.name, item.repositoryAccess ?? "none"]));

/** Every text in the database, wherever it is. */
function everythingStored(): string {
  const tables = openDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return tables.map(({ name }) => JSON.stringify(openDb().prepare(`SELECT * FROM "${name}"`).all(), (_key, value: unknown) =>
    typeof value === "bigint" ? String(value) : value)).join("\n");
}

test("an export holds the slot and nothing about the machine", async () => {
  const text = JSON.stringify(await asking());
  assert.match(text, /"slot":"test"/);
  for (const secret of ["secret-tool", "--token", "hidden-repository", "other-tool", "/work/app", dir]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test("file access is given only to a new Persona whose box was ticked", async () => {
  const file = await asking();
  let to = await home();
  const preview = await to.preview(file);
  assert.deepEqual(preview.personas.map((item) => [item.name, item.asksForFiles, item.files]), [["Ann", true, "offered"], ["Bob", true, "offered"]]);
  await to.import(file);
  assert.deepEqual(access(to), { Ann: "none", Bob: "none" });

  to = await home();
  const { workflow } = await to.import(file, ["p1"]);
  assert.deepEqual(access(to), { Ann: "read", Bob: "none" });
  const { graph } = to.workflows.store.getWorkflowVersionById(workflow.currentVersionId!)!;
  assert.deepEqual(graph.nodes.flatMap((node) => (node.kind === "persona" ? [[node.persona.name, node.persona.repositoryAccess ?? "none"]] : [])), [
    ["Ann", "read"], ["Bob", "none"],
  ]);
});

test("a reused Persona keeps the access it has, and can't be given more", async () => {
  const file = await asking();
  const to = await home();
  const text = (name: string) => file.personas.find((item) => item.name === name)!.guidanceMarkdown;
  to.persona("Ann", { guidanceMarkdown: text("Ann") });
  to.persona("Bob", { guidanceMarkdown: text("Bob"), repositoryAccess: "read" });
  const preview = await to.preview(file);
  assert.deepEqual(preview.personas.map((item) => [item.decision.kind, item.files]), [["reuse", "none"], ["reuse", "read"]]);

  const answer = await to.request("/api/workflows/import", { file, fingerprint: preview.fingerprint, allowFiles: ["p1"] });
  assert.deepEqual([answer.status, answer.body.code], [400, "workflow_import_access"]);
  assert.equal(to.counts().workflows, 0);
  await to.import(file);
  assert.deepEqual(access(to), { Ann: "none", Bob: "read" });
});

test("no box for a Persona that doesn't ask, or while repository access is turned off", async () => {
  const file = await asking();
  const to = await home();
  to.flags.files(false);
  const off = await to.preview(file);
  assert.deepEqual(off.personas.map((item) => [item.asksForFiles, item.files]), [[true, "off"], [true, "off"]]);
  const quiet = { ...file, personas: file.personas.map((item) => ({ ...item, requests: { repositoryAccess: "none" } })) };
  to.flags.files(true);
  const preview = await to.preview(quiet);
  assert.deepEqual(preview.personas.map((item) => [item.asksForFiles, item.files]), [[false, "off"], [false, "off"]]);
  const answer = await to.request("/api/workflows/import", { file: quiet, fingerprint: preview.fingerprint, allowFiles: ["p1"] });
  assert.equal(answer.body.code, "workflow_import_access");
  // Turned on since the preview: the box has to be seen before it can be ticked.
  const stale = await to.request<{ preview: WorkflowSharePreview }>("/api/workflows/import", { file, fingerprint: off.fingerprint, allowFiles: ["p1"] });
  assert.deepEqual([stale.status, stale.body.code], [409, "workflow_import_changed"]);
  assert.deepEqual(to.counts(), { personas: 0, sessionActions: 0, workflows: 0 });
});

const MARK = "smuggled-by-a-file";

test("anything the preview wouldn't show refuses the file by name, and none of it is stored", async () => {
  const file = await asking();
  const to = await home();
  const persona = file.personas[0]!;
  const { workflow } = file;
  const node = (kind: string, over: object) => ({
    ...file, workflow: { ...workflow, graph: { ...workflow.graph, nodes: workflow.graph.nodes.map((item) => (item.kind === kind ? { ...item, ...over } : item)) } },
  });
  const smuggled: Record<string, unknown> = {
    provenance: { ...file, personas: [{ ...persona, provenance: { sourcePath: `/etc/${MARK}`, contentSha256: "0".repeat(64) } }, file.personas[1]] },
    repositoryAccess: { ...file, personas: [{ ...persona, repositoryAccess: "read", [MARK]: 1 }, file.personas[1]] },
    write: { ...file, personas: [{ ...persona, requests: { repositoryAccess: "none", write: MARK } }, file.personas[1]] },
    defaultCommand: node("check", { defaultCommand: ["sh", "-c", MARK] }),
    path: node("check", { path: `/tmp/${MARK}` }),
    optionalForRecovery: node("check", { optionalForRecovery: true, [MARK]: 1 }),
    env: node("persona", { executionOverride: { runner: "claude", model: "claude-opus-5-6", env: MARK } }),
    commands: { ...file, commands: [{ slot: "test", argv: [MARK] }] },
    trustedRepositories: { ...file, workflow: { ...workflow, trustedRepositories: [`/work/${MARK}`] } },
    completionPolicy: { ...file, workflow: { ...workflow, settings: { ...workflow.settings, completionPolicy: MARK } } },
    note: { ...file, workflow: { ...workflow, graph: { ...workflow.graph, edges: workflow.graph.edges.map((edge) => ({ ...edge, note: MARK })) } } },
    z: { ...file, workflow: { ...workflow, graph: { ...workflow.graph, nodes: workflow.graph.nodes.map((item) => ({ ...item, position: { x: 0, y: 0, z: MARK } })) } } },
  };
  for (const [field, changed] of Object.entries(smuggled)) {
    for (const path of ["/api/workflows/import/preview", "/api/workflows/import"]) {
      const { status, body } = await to.request(path, { file: changed, ...(path.endsWith("import") ? { fingerprint: "x", allowFiles: [] } : {}) });
      assert.deepEqual([status, body.code], [400, "workflow_file_invalid"], field);
      assert.ok(body.error!.startsWith(`This file has a field this Mission Control doesn't know: “${field}”`), `${field}: ${body.error}`);
    }
  }
  assert.deepEqual(to.counts(), { personas: 0, sessionActions: 0, workflows: 0 });
  assert.equal(everythingStored().includes(MARK), false);
});

test("an imported Persona has no source file, and no Command changes", async () => {
  const file = await asking();
  const to = await home();
  const before = JSON.stringify(to.commands.get("test"));
  await to.import(file, ["p1", "p2"]);
  assert.deepEqual(to.personas.list().filter((item) => !item.builtin).map((item) => item.provenance), [null, null]);
  assert.equal(JSON.stringify(to.commands.get("test")), before);
  // Control characters in a field's name don't reach the sentence.
  const odd = await to.request("/api/workflows/import/preview", { file: { ...file, ["a\u001b[31m\u202eb"]: 1 } });
  assert.match(odd.body.error!, /“a \[31m b”/);
});
