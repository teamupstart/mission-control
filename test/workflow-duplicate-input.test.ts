// `workflowDuplicateInput` is the one definition of Duplicate. The builder's Duplicate button sends
// its body, and Phase 3's `duplicate_workflow` will too, so it must stay the exact body the
// builder composed before the helper existed, for a custom workflow and for a built-in.
import assert from "node:assert/strict";
import test from "node:test";
import { BUILTIN_WORKFLOWS } from "../src/server/workflows/builtin-workflows.ts";
import { NEW_WORKFLOW_DRAFT } from "../src/shared/protocol.ts";
import { DEFAULT_WORKFLOW_BINDING_DEFAULTS, workflowDuplicateInput } from "../src/shared/workflow.ts";
import type { WorkflowDefinition } from "../src/shared/workflow.ts";

/** The body `useWorkflowDraft.duplicate` sent before this change, written out by hand. */
function previousBuilderBody(current: WorkflowDefinition, name: string) {
  return {
    name,
    description: current.description,
    draft: current.draft,
    completionPolicy: current.completionPolicy,
    resumptionPolicy: current.resumptionPolicy,
    evidenceReadinessPolicy: "off",
    bindingDefaults: current.bindingDefaults,
  };
}

const custom: WorkflowDefinition = {
  id: "custom",
  name: "Custom review",
  normalizedName: "custom review",
  description: "Reviews diffs.",
  draft: NEW_WORKFLOW_DRAFT,
  completionPolicy: { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" },
  resumptionPolicy: "manual",
  evidenceReadinessPolicy: "criterion_mapped_v1",
  bindingDefaults: { ...DEFAULT_WORKFLOW_BINDING_DEFAULTS, maxRepairRounds: 4 },
  draftRevision: 7,
  currentVersionId: "version",
  archivedAt: null,
  createdAt: 1,
  updatedAt: 2,
  builtin: false,
};

test("a custom workflow duplicates to the body the builder sent, and reports the evidence reset", () => {
  const { input, evidenceReadinessReset } = workflowDuplicateInput(custom, "Custom review copy");
  assert.deepEqual(input, previousBuilderBody(custom, "Custom review copy"));
  assert.equal(JSON.stringify(input), JSON.stringify(previousBuilderBody(custom, "Custom review copy")),
    "same fields in the same order, so the request bytes are unchanged");
  assert.equal(evidenceReadinessReset, true);
});

test("a source already advisory reports no reset", () => {
  const { input, evidenceReadinessReset } = workflowDuplicateInput({ ...custom, evidenceReadinessPolicy: "off" }, "Copy");
  assert.equal(input.evidenceReadinessPolicy, "off");
  assert.equal(evidenceReadinessReset, false);
});

test("every built-in duplicates to the body the builder sent, keeping its resumption policy", () => {
  assert.ok(BUILTIN_WORKFLOWS.length > 0);
  for (const builtin of BUILTIN_WORKFLOWS) {
    const definition = builtin.definition;
    const { input, evidenceReadinessReset } = workflowDuplicateInput(definition, `${definition.name} copy`);
    assert.equal(JSON.stringify(input), JSON.stringify(previousBuilderBody(definition, `${definition.name} copy`)), definition.id);
    assert.equal(input.resumptionPolicy, definition.resumptionPolicy);
    assert.equal(evidenceReadinessReset, definition.evidenceReadinessPolicy !== "off");
  }
});

test("a copy of a V2 workflow is asked for on V2, and a V1 one names no engine", () => {
  assert.equal(workflowDuplicateInput({ ...custom, engine: "v2" }, "Copy").input.engine, "v2");
  assert.equal("engine" in workflowDuplicateInput({ ...custom, engine: "v1" }, "Copy").input, false);
});
