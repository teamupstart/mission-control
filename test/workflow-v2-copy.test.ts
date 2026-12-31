import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { CopyToV2Result } from "../src/shared/workflow-v2/copy.ts";
import type { CreateWorkflow } from "../src/shared/protocol.ts";
import type { WorkflowDraftGraph, WorkflowDraftNode } from "../src/shared/workflow.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import { tempDir } from "./temp-root.mjs";

// **Copy to V2** in the Library: a V1 workflow of yours as a V2 one, with what V2 has no use for left
// out and named. Phase 8 of docs/plans/workflows-v2.

const home = tempDir("mission-workflow-v2-copy-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { registerWorkflowEngineRoutes } = await import("../src/server/workflow-engines/index.ts");
const { BUILTIN_WORKFLOWS_V2 } = await import("../src/server/workflows-v2/builtins.ts");
const { normalizePersonaName, WORKFLOW_LIMITS } = await import("../src/shared/workflow.ts");

const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });
const f = await createV2Fixture();
const { v1: manager } = await routed(f);
const { store } = manager;
const app = new Hono();
registerWorkflowEngineRoutes(app, () => manager);

after(async () => {
  await f.stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const copy = (id: string) => app.request(`/api/workflows/${encodeURIComponent(id)}/copy-to-v2`, { method: "POST" });
async function copied(id: string): Promise<CopyToV2Result> {
  const response = await copy(id);
  assert.equal(response.status, 201, await response.clone().text());
  return await response.json() as CopyToV2Result;
}

function persona(id: string, over: { runner?: "claude" | "codex"; repositoryAccess?: "read" } = {}): string {
  const made = store.insertPersona({
    id, name: id, normalizedName: normalizePersonaName(id), description: "", guidanceMarkdown: `Judge as ${id}.`,
    runner: null, model: null, ...over, createdAt: 1, updatedAt: 1,
  });
  assert.ok(made.ok);
  return id;
}

const position = { x: 0, y: 0 };
/** The session, these members one after another, and the end. */
function draft(...members: WorkflowDraftNode[]): WorkflowDraftGraph {
  const port = (node: WorkflowDraftNode) => node.kind === "session_action" ? "complete" as const : "pass" as const;
  const chain: WorkflowDraftNode[] = [{ id: "session", kind: "session", position }, ...members, { id: "end", kind: "end", outcome: "Done", position }];
  return {
    nodes: chain,
    edges: chain.slice(1).flatMap((node, at): WorkflowDraftGraph["edges"] => {
      const from = chain[at]!;
      return [
        {
          id: `${from.id}-${node.id}`, source: from.id, sourcePort: from.kind === "session" ? "submitted" : port(from),
          target: node.id, targetPort: node.kind === "end" ? "terminal" : "activate",
        },
        ...(node.kind === "persona" || node.kind === "check"
          ? [{ id: `${node.id}-back`, source: node.id, sourcePort: "fail" as const, target: "session", targetPort: "return_for_changes" as const }]
          : []),
      ];
    }),
  };
}
const judge = (id: string, over: Partial<Extract<WorkflowDraftNode, { kind: "persona" }>> = {}): WorkflowDraftNode =>
  ({ id, kind: "persona", personaId: id, position, ...over });

function v1Workflow(name: string, graph: WorkflowDraftGraph, over: Partial<CreateWorkflow> = {}, publish = true) {
  const made = manager.create({
    name, description: `About ${name}.`, draft: graph, completionPolicy: { kind: "none" }, evidenceReadinessPolicy: "off", resumptionPolicy: "auto",
    bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 4 }, ...over,
  });
  assert.ok(made.ok, JSON.stringify(made));
  if (publish) {
    const published = manager.publish(made.workflow.id, made.workflow.draftRevision);
    assert.ok(published.ok, JSON.stringify(published));
  }
  return store.getWorkflow(made.workflow.id)!;
}

persona("Ann");
persona("Ben");

test("a Persona edited since the original was published is in the copy as it is now, and named", async () => {
  const id = persona("Rewritten");
  const source = v1Workflow("Older words", draft(judge("Ann"), judge(id)));
  const { revision } = store.getPersona(id)!;
  assert.ok(store.updatePersonaCas(id, revision, { guidanceMarkdown: "Judge anew." }, 3).ok);
  const { summary, changed } = await copied(source.id);
  assert.deepEqual(changed, ["Rewritten"]);
  const words = (workflowId: string) => store.getWorkflowVersionById(store.getWorkflow(workflowId)!.currentVersionId!)!.graph.nodes
    .flatMap((node) => node.kind === "persona" ? [node.persona.guidanceMarkdown] : []);
  assert.deepEqual([words(source.id), words(summary.id)], [["Judge as Ann.", "Judge as Rewritten."], ["Judge as Ann.", "Judge anew."]]);
});

test("a published workflow gets a published V2 copy under the same name, and stays as it is", async () => {
  const source = v1Workflow("Parser review", draft(judge("Ann", { recheckAfterRepair: true })));
  const { summary, leftOut, changed, builtin, unpublished } = await copied(source.id);
  assert.deepEqual({ leftOut, changed, builtin, unpublished }, { leftOut: [], changed: [], builtin: false, unpublished: null });
  assert.deepEqual([summary.name, summary.engine], ["Parser review", "v2"]);
  const workflow = store.getWorkflow(summary.id)!;
  assert.equal(workflow.copiedFrom, source.id);
  assert.equal(workflow.description, source.description);
  assert.deepEqual(workflow.bindingDefaults, source.bindingDefaults);
  assert.deepEqual(workflow.draft, source.draft);
  const version = store.getWorkflowVersionById(workflow.currentVersionId!)!;
  assert.deepEqual(version.graph.nodes.flatMap((node) => node.kind === "persona" ? [[node.persona.name, node.recheckAfterRepair]] : []), [["Ann", true]]);
  assert.deepEqual(store.getWorkflow(source.id), source);
  // The copy runs: a session can be bound to it.
  assert.ok(f.bind({ workflowVersionId: version.id }).id);
});

test("a second copy takes the next free name, also when the name is as long as a name can be", async () => {
  const long = "L".repeat(WORKFLOW_LIMITS.workflowName);
  for (const [name, ...expected] of [["Again", "Again", "Again 2", "Again 3"], [long, long, `${long.slice(2)} 2`]]) {
    const { id } = v1Workflow(name!, draft(judge("Ann")));
    for (const next of expected) assert.equal((await copied(id)).summary.name, next);
  }
});

test("every setting V2 doesn't have is left out and named", async () => {
  persona("Reads on Codex", { runner: "codex", repositoryAccess: "read" });
  persona("Reads on Claude", { runner: "claude", repositoryAccess: "read" });
  const source = v1Workflow("Everything", draft(
    judge("Ann", { optionalForRecovery: true }), judge("Reads on Codex"), judge("Reads on Claude"),
    { id: "tests", kind: "check", slot: "test", position, optionalForRecovery: true },
  ), {
    completionPolicy: { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" },
    evidenceReadinessPolicy: "criterion_mapped_v1", resumptionPolicy: "manual",
  });
  const { summary, leftOut } = await copied(source.id);
  assert.deepEqual(leftOut.map((line) => line.split(":")[0]), [
    "Final gate", "Evidence preflight", "Repair resumption was Manual",
    "Optional after execution error (Ann, test)", "Repository access (Reads on Codex)",
  ]);
  const workflow = store.getWorkflow(summary.id)!;
  assert.deepEqual([workflow.completionPolicy, workflow.evidenceReadinessPolicy], [{ kind: "none" }, "off"]);
  assert.equal(JSON.stringify(workflow.draft).includes("optionalForRecovery"), false);
  // Everything else about its members is the same.
  assert.deepEqual(workflow.draft.nodes.map((node) => node.id), source.draft.nodes.map((node) => node.id));
});

test("a setting that only the published version or only the draft has is named too", async () => {
  const gate = { completionPolicy: { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" } } as const;
  const none = { completionPolicy: { kind: "none" } } as const;
  for (const [name, published, edited] of [["Gate dropped", gate, none], ["Gate added", none, gate]] as const) {
    const source = v1Workflow(name, draft(judge("Ann")), published);
    assert.ok(manager.update(source.id, { expectedDraftRevision: source.draftRevision, ...edited }).ok);
    assert.deepEqual((await copied(source.id)).leftOut.map((line) => line.split(":")[0]), ["Final gate"], name);
  }
});

test("a workflow you never published is copied as a draft", async () => {
  const source = v1Workflow("Not yet", draft(judge("Ann")), {}, false);
  const { summary, unpublished } = await copied(source.id);
  assert.equal(unpublished, null);
  assert.deepEqual([store.getWorkflow(summary.id)!.currentVersionId, summary.publishedVersion ?? null], [null, null]);
});

test("the copy publishes what sessions get today, and keeps the edits you haven't published as its draft", async () => {
  const source = v1Workflow("Being edited", draft(judge("Ann")));
  assert.ok(manager.update(source.id, { expectedDraftRevision: source.draftRevision, draft: draft(judge("Ann"), judge("Ben")) }).ok);
  const workflow = store.getWorkflow((await copied(source.id)).summary.id)!;
  const judges = (nodes: readonly { kind: string; id: string }[]) => nodes.filter((node) => node.kind === "persona").map((node) => node.id);
  assert.deepEqual(judges(store.getWorkflowVersionById(workflow.currentVersionId!)!.graph.nodes), ["Ann"]);
  assert.deepEqual(judges(workflow.draft.nodes), ["Ann", "Ben"]);
});

test("edits that can't be saved to the copy are named, not lost in silence", async (t) => {
  const source = v1Workflow("Edits stuck", draft(judge("Ann")));
  assert.ok(manager.update(source.id, { expectedDraftRevision: source.draftRevision, draft: draft(judge("Ann"), judge("Ben")) }).ok);
  t.mock.method(manager, "update", () => ({ ok: false, reason: "revision_conflict", current: null }));
  const { leftOut, summary } = await copied(source.id);
  assert.match(leftOut[0]!, /^Your unpublished edits: they couldn't be saved to the copy/);
  assert.ok(summary.publishedVersion);
});

test("a copy that can't be made says why, and blames the name only when it is the name", async (t) => {
  const { id } = v1Workflow("Can't be made", draft(judge("Ann")));
  let tries = 0;
  const failing = (reason: string) => t.mock.method(manager, "create", () => { tries += 1; return { ok: false, reason, current: null }; });
  const answer = async () => {
    const response = await copy(id);
    return [response.status, await response.json()] as [number, { code: string; error: string }];
  };
  const other = failing("revision_conflict");
  assert.deepEqual(await answer(), [409, {
    code: "workflow_revision_conflict", error: "The copy couldn't be made (revision conflict). Try again.",
  }]);
  assert.equal(tries, 1);
  other.mock.restore();
  failing("name_conflict");
  assert.equal((await answer())[1].code, "workflow_name_conflict");
  assert.equal(tries, 1_001, "it stops looking for a free name");
});

test("a copy that can't be published stays a draft and says why", async () => {
  const id = persona("Leaves");
  const source = v1Workflow("Broken since", draft(judge(id)));
  assert.ok(store.archivePersonaCas(id, 1, 2).ok);
  const { summary, unpublished } = await copied(source.id);
  assert.match(unpublished!, /\S/);
  assert.equal(store.getWorkflow(summary.id)!.currentVersionId, null);
});

test("a built-in answers with its V2 version and copies nothing", async () => {
  const before = manager.list(true).length;
  for (const { definition } of BUILTIN_WORKFLOWS_V2) {
    const response = await copy(definition.id.replace("builtin-workflow-v2:", "builtin-workflow:"));
    assert.equal(response.status, 200);
    const answer = await response.json() as CopyToV2Result;
    assert.deepEqual([answer.summary.id, answer.builtin, answer.leftOut], [definition.id, true, []]);
  }
  assert.equal(manager.list(true).length, before);
});

test("a V2 workflow, one that is gone and one while the preview is off are refused", async () => {
  const source = v1Workflow("Refused", draft(judge("Ann")));
  const refusal = async (id: string) => {
    const response = await copy(id);
    return [response.status, (await response.json() as { code: string }).code];
  };
  assert.deepEqual(await refusal(f.workflow.workflowId), [409, "workflow_already_v2"]);
  assert.deepEqual(await refusal("nothing"), [404, "workflow_not_found"]);
  preview(false);
  try {
    assert.deepEqual(await refusal(source.id), [403, "workflow_engine_off"]);
  } finally {
    preview(true);
  }
});
