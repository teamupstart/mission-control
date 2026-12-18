import assert from "node:assert/strict";
import test from "node:test";
import {
  WORKFLOW_LIBRARY_GATES,
  WORKFLOW_LIBRARY_OPERATIONS,
  WORKFLOW_LIBRARY_TOOL_DESCRIPTION,
  WorkflowLibraryToolInputSchema,
  renderLibraryDescribe,
  workflowLibraryCallTags,
  workflowLibraryOperation,
} from "../src/shared/workflow-library-mcp.ts";

// C1 in docs/plans/mcp-workflow-authoring/phased-plan.md: the registry `describe` renders.

test("every operation has a schema, a gate, a summary, an example it accepts and a result shape", () => {
  const names = new Set<string>();
  for (const entry of WORKFLOW_LIBRARY_OPERATIONS) {
    assert.match(entry.name, /^[a-z_]{1,40}$/, `${entry.name} is a valid operation name`);
    assert.ok(!names.has(entry.name), `${entry.name} is listed once`);
    names.add(entry.name);
    assert.ok((WORKFLOW_LIBRARY_GATES as readonly string[]).includes(entry.gate), `${entry.name} has a gate`);
    assert.ok(entry.summary.length > 10 && entry.summary.length <= 200, `${entry.name} has a one-line summary`);
    assert.ok(entry.result.length > 0, `${entry.name} states its result`);
    const parsed = entry.input.safeParse(entry.example);
    assert.ok(parsed.success, `${entry.name}'s example parses: ${parsed.success ? "" : parsed.error.message}`);
    // Every operation name the tool accepts passes the tool's own `operation` field.
    assert.equal(WorkflowLibraryToolInputSchema.safeParse({ operation: entry.name, input: entry.example }).success, true);
  }
});

test("phase 1 offers exactly the read operations, so its Copilot read tags are all of them", () => {
  assert.deepEqual(WORKFLOW_LIBRARY_OPERATIONS.map((entry) => entry.name), [
    "describe", "list_workflows", "get_workflow", "get_version", "validate",
    "list_personas", "get_persona", "list_session_actions", "get_session_action", "list_commands",
  ]);
  assert.ok(WORKFLOW_LIBRARY_OPERATIONS.every((entry) => entry.gate === "read"));
  assert.deepEqual(workflowLibraryCallTags("read"), WORKFLOW_LIBRARY_OPERATIONS.map((entry) => `workflow_library:${entry.name}`));
  assert.deepEqual(workflowLibraryCallTags("direct"), []);
});

test("describe renders the index and each operation deterministically from the enforced schema", () => {
  const index = renderLibraryDescribe();
  assert.deepEqual(index, renderLibraryDescribe());
  assert.ok(index && "operations" in index);
  assert.deepEqual(index.operations.map((entry) => entry.name), WORKFLOW_LIBRARY_OPERATIONS.map((entry) => entry.name));
  for (const entry of WORKFLOW_LIBRARY_OPERATIONS) {
    const one = renderLibraryDescribe(entry.name);
    assert.ok(one && "operation" in one);
    assert.equal(JSON.stringify(one), JSON.stringify(renderLibraryDescribe(entry.name)), `${entry.name} renders the same twice`);
    assert.equal(one.operation.gate, entry.gate);
    assert.deepEqual(one.operation.example, entry.example);
    assert.equal((one.operation.input as { type?: string }).type, "object", `${entry.name}'s input renders as a JSON object schema`);
  }
  const getWorkflow = renderLibraryDescribe("get_workflow");
  assert.ok(getWorkflow && "operation" in getWorkflow);
  const schema = getWorkflow.operation.input as { required?: string[]; properties: Record<string, unknown> };
  assert.deepEqual(schema.required, ["workflowId"]);
  assert.ok("detail" in schema.properties);
  assert.equal(renderLibraryDescribe("no_such_operation"), null);
  assert.equal(workflowLibraryOperation("no_such_operation"), null);
});

test("the tool's fixed input refuses a malformed operation name and an oversized input", () => {
  assert.equal(WorkflowLibraryToolInputSchema.safeParse({ operation: "Get-Workflow" }).success, false);
  assert.equal(WorkflowLibraryToolInputSchema.safeParse({ operation: "x".repeat(41) }).success, false);
  const wide = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, index]));
  assert.equal(WorkflowLibraryToolInputSchema.safeParse({ operation: "describe", input: wide }).success, false);
  assert.equal(WorkflowLibraryToolInputSchema.safeParse({ operation: "describe", extra: true }).success, false);
  assert.ok(Buffer.byteLength(WORKFLOW_LIBRARY_TOOL_DESCRIPTION) < 600, "the description stays under 600 bytes");
});

test("an operation's input is strict, so a misspelt field is refused rather than ignored", () => {
  const getWorkflow = workflowLibraryOperation("get_workflow")!;
  const refused = getWorkflow.input.safeParse({ workflowId: "w", detial: "full" });
  assert.equal(refused.success, false);
  const validate = workflowLibraryOperation("validate")!;
  const missing = validate.input.safeParse({ workflowId: "w" });
  assert.equal(missing.success, false);
  assert.deepEqual(missing.error?.issues.map((issue) => issue.path.join(".")), ["expectedDraftRevision"]);
  assert.equal(validate.input.safeParse({ candidate: { stages: [] } }).success, true);
});
