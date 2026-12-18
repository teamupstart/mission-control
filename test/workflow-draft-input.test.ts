import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowDraftGraph } from "../src/shared/workflow.ts";
import { NEW_WORKFLOW_DRAFT, WorkflowEdgeSchema } from "../src/shared/protocol.ts";
import { compileStages, projectStages } from "../src/shared/workflow-stages.ts";
import {
  LibraryValidateInputSchema,
  WorkflowDraftInputSchema,
  compactStages,
  libraryEdgeId,
  resolveWorkflowDraftInput,
  splitDiagnostics,
} from "../src/shared/workflow-library-mcp.ts";

// C3 in docs/plans/mcp-workflow-authoring/phased-plan.md: the one path from a stage list or a
// position-less graph to the draft graph the builder holds.

const catalogs = {
  personas: [{ id: "p-risk", name: "Risk" }, { id: "p-style", name: "Style" }],
  sessionActions: [{ id: "a-pr", name: "Pull request" }],
};

/** A two-stage pipeline: Risk and test together, then Style alone. */
const twoStages: WorkflowDraftGraph = compileStages({
  sessionId: "session",
  endId: "end",
  endOutcome: "Complete",
  stages: [
    { kind: "evaluation", joinId: "join-1", members: [
      { nodeId: "risk", kind: "persona", personaId: "p-risk" },
      { nodeId: "tests", kind: "check", slot: "test" },
    ] },
    { kind: "evaluation", joinId: null, members: [{ nodeId: "style", kind: "persona", personaId: "p-style" }] },
  ],
}, NEW_WORKFLOW_DRAFT);

test("a stage list read back from a draft compiles to the identical graph", () => {
  const stages = compactStages(twoStages, catalogs);
  const unnamed = JSON.parse(JSON.stringify(stages, (key, value) => key === "name" ? undefined : value));
  assert.deepEqual(unnamed, [
    { members: [{ persona: "p-risk", nodeId: "risk" }, { check: "test", nodeId: "tests" }], joinId: "join-1" },
    { members: [{ persona: "p-style", nodeId: "style" }] },
  ]);
  const first = stages![0] as { members: Array<{ name: string }> };
  assert.equal(first.members[0]!.name, "Risk");
  assert.ok(first.members[1]!.name.length > 0, "a Command member is named too");
  const input = WorkflowDraftInputSchema.parse({ stages });
  const resolved = resolveWorkflowDraftInput(input, twoStages, catalogs);
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.graph, twoStages, "ids, routes and positions survive a round trip");
  assert.deepEqual(resolved.pipelineView, { available: true, blockers: [] });
});

test("node ids are preserved when named and reused for the same member when left out", () => {
  const resolved = resolveWorkflowDraftInput({
    stages: [
      { members: [{ check: "test" }, { persona: "p-risk" }, { persona: "p-new" }] },
      { action: "a-pr" },
    ],
  }, twoStages, catalogs);
  assert.ok(resolved.ok);
  const pipeline = projectStages(resolved.graph)!;
  const first = pipeline.stages[0]!;
  assert.equal(first.kind, "evaluation");
  if (first.kind !== "evaluation") return;
  assert.deepEqual(first.members.map((member) => member.nodeId?.length ? member.nodeId : null).slice(0, 2), ["tests", "risk"]);
  assert.ok(first.members[2]!.nodeId && !["tests", "risk", "style"].includes(first.members[2]!.nodeId), "a new member gets a new id");
  assert.equal(first.joinId, "join-1", "the stage keeps its join");
  assert.ok(!resolved.graph.nodes.some((node) => node.id === "style"), "a member left out is removed");
  const kept = new Set(twoStages.edges.map((edge) => edge.id));
  const reused = resolved.graph.edges.filter((edge) => kept.has(edge.id));
  assert.ok(reused.some((edge) => edge.source === "risk" && edge.target === "join-1"), "an unchanged route keeps its id");
  for (const node of resolved.graph.nodes) assert.ok(Number.isFinite(node.position.x) && Number.isFinite(node.position.y));
});

test("a stage list against a draft only Graph view can show is refused as graph_only_draft", () => {
  const forked: WorkflowDraftGraph = {
    ...twoStages,
    // A second route out of Session to End makes a fork no pipeline can express.
    edges: [...twoStages.edges, { id: "fork", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  };
  const refused = resolveWorkflowDraftInput({ stages: [] }, forked, catalogs);
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.code, "graph_only_draft");
  assert.ok(refused.blockers && refused.blockers.length > 0, "the refusal names why");
  const replaced = resolveWorkflowDraftInput({ stages: [], confirmReplaceGraph: true }, forked, catalogs);
  assert.ok(replaced.ok, "confirmReplaceGraph replaces the graph");
  assert.deepEqual(replaced.graph.nodes.map((node) => node.kind).sort(), ["end", "session"]);
});

test("both inputs, neither input, and a repeated node id are invalid_input", () => {
  const both = resolveWorkflowDraftInput({ stages: [], graph: { nodes: [], edges: [] } }, twoStages, catalogs);
  assert.deepEqual(both.ok ? null : both.code, "invalid_input");
  const neither = resolveWorkflowDraftInput({}, twoStages, catalogs);
  assert.deepEqual(neither.ok ? null : neither.code, "invalid_input");
  const repeated = resolveWorkflowDraftInput({ stages: [{ members: [{ persona: "p-risk", nodeId: "x" }] }, { action: "a-pr", nodeId: "x" }] }, twoStages, catalogs);
  assert.deepEqual(repeated.ok ? null : repeated.code, "invalid_input");
  const session = resolveWorkflowDraftInput({ stages: [{ members: [{ persona: "p-risk", nodeId: "session" }] }] }, twoStages, catalogs);
  assert.deepEqual(session.ok ? null : session.code, "invalid_input");
});

test("a graph gets its missing edge ids and positions filled", () => {
  const input = WorkflowDraftInputSchema.parse({
    graph: {
      nodes: [
        { id: "s", kind: "session" },
        { id: "r", kind: "persona", personaId: "p-risk" },
        { id: "e", kind: "end", outcome: "Complete" },
      ],
      edges: [
        { source: "s", sourcePort: "submitted", target: "r", targetPort: "activate" },
        { source: "r", sourcePort: "fail", target: "s", targetPort: "return_for_changes" },
        { id: "kept", source: "r", sourcePort: "pass", target: "e", targetPort: "terminal" },
      ],
    },
  });
  const resolved = resolveWorkflowDraftInput(input, NEW_WORKFLOW_DRAFT, catalogs);
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.graph.edges.map((edge) => edge.id), ["s~submitted~r~activate", "r~fail~s~return_for_changes", "kept"]);
  assert.ok(resolved.graph.nodes.every((node) => node.position && Number.isFinite(node.position.x)));
  assert.equal(resolved.pipelineView.available, true);
});

test("a filled edge id stays within the edge id limit and unique in the graph", () => {
  const long = (name: string) => name.padEnd(200, "x");
  const input = WorkflowDraftInputSchema.parse({
    graph: {
      nodes: [
        { id: long("s"), kind: "session" },
        { id: long("r"), kind: "persona", personaId: "p-risk" },
        { id: "e", kind: "end", outcome: "Complete" },
      ],
      edges: [
        { source: long("s"), sourcePort: "submitted", target: long("r"), targetPort: "activate" },
        { source: long("r"), sourcePort: "pass", target: "e", targetPort: "terminal" },
        { id: "r~pass~e~terminal", source: "r", sourcePort: "pass", target: "e", targetPort: "terminal" },
        { source: "r", sourcePort: "pass", target: "e", targetPort: "terminal" },
      ],
    },
  });
  const resolved = resolveWorkflowDraftInput(input, NEW_WORKFLOW_DRAFT, catalogs);
  assert.ok(resolved.ok);
  const ids = resolved.graph.edges.map((edge) => edge.id);
  assert.ok(ids.every((id) => id.length <= 200), JSON.stringify(ids.map((id) => id.length)));
  assert.equal(new Set(ids).size, ids.length, "every edge id is unique");
  assert.equal(ids[3], "r~pass~e~terminal~2", "a generated id never takes one another edge already holds");
  assert.equal(libraryEdgeId(input.graph!.edges[0]!), ids[0], "the long id is deterministic");
  for (const edge of resolved.graph.edges) assert.ok(WorkflowEdgeSchema.safeParse(edge).success);
});

test("a diagnostic on a stage member is located by stage and member", () => {
  const split = splitDiagnostics([
    { code: "missing_persona", severity: "error", message: "Missing", nodeId: "style" },
    { code: "unreachable_node", severity: "error", message: "Join", nodeId: "join-1" },
    { code: "missing_end", severity: "error", message: "No end" },
  ], twoStages);
  assert.equal(split.valid, false);
  assert.deepEqual(split.errors.map(({ stage, member }) => [stage, member]), [[1, 0], [0, undefined], [undefined, undefined]]);
  assert.deepEqual(split.warnings, []);
});

test("validate input needs a stored draft and its revision, or a candidate", () => {
  assert.equal(LibraryValidateInputSchema.safeParse({}).success, false);
  assert.equal(LibraryValidateInputSchema.safeParse({ workflowId: "w", expectedDraftRevision: 2 }).success, true);
  assert.equal(LibraryValidateInputSchema.safeParse({ workflowId: "w", candidate: { stages: [] } }).success, true);
  assert.equal(LibraryValidateInputSchema.safeParse({ candidate: { stages: [], graph: { nodes: [], edges: [] } } }).success, true,
    "both is refused by the resolver, with a message, not by the schema");
});
