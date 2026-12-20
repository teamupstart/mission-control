// `summarizeWorkflowChange`: what changes between two published versions, in a few bounded lines.
// The versions are published through the real store, so the graphs are the ones a card compares.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";
import { CreateWorkflowSchema, UpdateWorkflowSchema } from "../src/shared/protocol.ts";
import { resolveWorkflowDraftInput, type LibraryStage } from "../src/shared/workflow-library-mcp.ts";
import { WORKFLOW_CHANGE_SUMMARY_MAX_LINES, summarizeWorkflowChange } from "../src/shared/workflow-change-summary.ts";

const home = tempDir("mission-workflow-change-summary-");
process.env.MISSION_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const db = await import("../src/server/db.ts");
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const registry = new Registry();
const workflows = new WorkflowManager(registry);
const personas = new PersonaManager(registry, workflows.store);
after(() => workflows.stop());
const catalogs = () => ({ personas: workflows.store.personaCatalog(), sessionActions: workflows.store.sessionActionCatalog() });

function persona(name: string) {
  const created = personas.create({ name: `${name} ${randomUUID().slice(0, 4)}`, description: "", guidanceMarkdown: "# Review\n", runner: null, model: null });
  assert.ok(created.ok);
  return created.persona;
}

/** A workflow published once per stage list, in order; returns its versions. */
function publishEach(...drafts: Array<{ stages: LibraryStage[]; resumptionPolicy?: "auto" | "manual"; before?: () => void }>) {
  let workflow = (() => {
    const created = workflows.create(CreateWorkflowSchema.parse({ name: `Summary ${randomUUID().slice(0, 6)}` }));
    assert.ok(created.ok);
    return created.workflow;
  })();
  return drafts.map((draft) => {
    draft.before?.();
    const resolved = resolveWorkflowDraftInput({ stages: draft.stages }, workflow.draft, catalogs());
    assert.ok(resolved.ok, JSON.stringify(resolved));
    const updated = workflows.update(workflow.id, UpdateWorkflowSchema.parse({ expectedDraftRevision: workflow.draftRevision, draft: resolved.graph,
      ...(draft.resumptionPolicy ? { resumptionPolicy: draft.resumptionPolicy } : {}) }));
    assert.ok(updated.ok, JSON.stringify(updated));
    workflow = updated.workflow;
    const published = workflows.publish(workflow.id, workflow.draftRevision);
    assert.ok(published.ok, JSON.stringify(published));
    return workflows.store.getWorkflowVersionById(published.version.id)!;
  });
}

test("a first version says how many stages it has", () => {
  const reviewer = persona("Reviewer");
  const [v1] = publishEach({ stages: [{ members: [{ persona: reviewer.id }, { check: "lint" }] }] });
  const summary = summarizeWorkflowChange(null, v1!, catalogs());
  assert.equal(summary.firstVersion, true);
  assert.deepEqual(summary.lines, ["First version: 1 stage."]);
});

test("stages added, removed and reordered, and a member change, are each named", () => {
  const reviewer = persona("Reviewer");
  const [v1, v2, v3] = publishEach(
    { stages: [{ members: [{ persona: reviewer.id }] }, { members: [{ check: "lint" }] }] },
    { stages: [{ members: [{ check: "lint" }] }, { members: [{ persona: reviewer.id }] }, { members: [{ check: "test" }] }] },
    { stages: [{ members: [{ check: "lint" }, { check: "typecheck" }] }] },
  );
  const reordered = summarizeWorkflowChange(v1!, v2!, catalogs());
  assert.equal(reordered.stagesReordered, true);
  assert.equal(reordered.stagesAdded.length, 1);
  assert.match(reordered.stagesAdded[0]!, /^Stage 3 \(/);
  assert.ok(reordered.lines.includes("Stages were reordered."));

  const trimmed = summarizeWorkflowChange(v2!, v3!, catalogs());
  assert.equal(trimmed.stagesRemoved.length, 2, "the reviewer's and the test stage are gone");
  assert.equal(trimmed.membersChanged.length, 1, "the lint stage gained a member");
  assert.ok(trimmed.lines.length <= WORKFLOW_CHANGE_SUMMARY_MAX_LINES);
});

test("a policy change is named, and an unchanged version says nothing changed", () => {
  const reviewer = persona("Reviewer");
  const stages: LibraryStage[] = [{ members: [{ persona: reviewer.id }] }];
  const [v1, v2] = publishEach({ stages, resumptionPolicy: "auto" }, { stages, resumptionPolicy: "manual" });
  assert.deepEqual(summarizeWorkflowChange(v1!, v2!, catalogs()).policiesChanged, ["resumption policy"]);
  assert.deepEqual(summarizeWorkflowChange(v2!, v2!, catalogs()).lines, ["No change to stages, policies or snapshots."]);
});

test("a refreshed Persona snapshot is named with its revisions", () => {
  const reviewer = persona("Reviewer");
  const stages: LibraryStage[] = [{ members: [{ persona: reviewer.id }] }];
  const [v1, v2] = publishEach({ stages }, {
    stages,
    before: () => assert.ok(personas.update(reviewer.id, { expectedRevision: reviewer.revision, guidanceMarkdown: "# Review twice\n" }).ok),
  });
  const summary = summarizeWorkflowChange(v1!, v2!, catalogs());
  assert.equal(summary.refreshedSnapshots.length, 1);
  assert.match(summary.refreshedSnapshots[0]!, /r1 → r2$/);
  assert.match(summary.lines.join("\n"), /Refreshed snapshots:/);
});
