import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowDraftGraph, WorkflowEdge } from "../src/shared/workflow.ts";
import { LAYOUT } from "../src/shared/workflow-stages.ts";
import { autoLayoutWorkflow, layoutMissingPositions, type WorkflowLayoutNode } from "../src/shared/workflow-layout.ts";
import { validateWorkflowGraph } from "../src/shared/workflow-graph.ts";

const at = { x: 0, y: 0 };
const edge = (source: string, sourcePort: WorkflowEdge["sourcePort"], target: string, targetPort: WorkflowEdge["targetPort"]): WorkflowEdge =>
  ({ id: `${source}~${sourcePort}~${target}~${targetPort}`, source, sourcePort, target, targetPort });

/** Session, a Persona and a Command in one stage with a join, End, and one stray node. */
const fixture: WorkflowDraftGraph = {
  nodes: [
    { id: "s", kind: "session", position: at },
    { id: "a", kind: "persona", personaId: "p", position: at },
    { id: "t", kind: "check", slot: "test", position: at },
    { id: "j", kind: "all_pass", position: at },
    { id: "e", kind: "end", outcome: "Complete", position: at },
    { id: "x", kind: "check", slot: "lint", position: at },
  ],
  edges: [
    edge("s", "submitted", "a", "activate"), edge("s", "submitted", "t", "activate"),
    edge("a", "pass", "j", "result"), edge("a", "fail", "j", "result"),
    edge("t", "pass", "j", "result"), edge("t", "fail", "j", "result"),
    edge("j", "fail", "s", "return_for_changes"), edge("j", "pass", "e", "terminal"),
  ],
};

test("autoLayoutWorkflow places the fixture exactly where the builder always has", () => {
  const laidOut = autoLayoutWorkflow(fixture);
  assert.deepEqual(Object.fromEntries(laidOut.nodes.map((node) => [node.id, node.position])), {
    s: { x: 60, y: 60 },
    a: { x: 340, y: 60 },
    t: { x: 340, y: 230 },
    j: { x: 620, y: 60 },
    e: { x: 900, y: 60 },
    x: { x: 60, y: 230 },
  });
  assert.deepEqual(laidOut.edges, fixture.edges, "routes are untouched");
  assert.deepEqual(LAYOUT, { originX: 60, originY: 60, columnStride: 280, rowStride: 170 });
});

test("layoutMissingPositions keeps every given position and every previous one", () => {
  const nodes: WorkflowLayoutNode[] = [
    { id: "s", kind: "session", position: { x: -500, y: 9 } },
    { id: "a", kind: "persona", personaId: "p" },
    { id: "e", kind: "end", outcome: "Done" },
  ];
  const previous = { nodes: [{ id: "a", kind: "persona" as const, personaId: "p", position: { x: 1234, y: 567 } }] };
  const graph = layoutMissingPositions({ nodes, edges: [edge("s", "submitted", "a", "activate"), edge("a", "pass", "e", "terminal")] }, previous);
  const byId = Object.fromEntries(graph.nodes.map((node) => [node.id, node.position]));
  assert.deepEqual(byId.s, { x: -500, y: 9 }, "a sent position is kept");
  assert.deepEqual(byId.a, { x: 1234, y: 567 }, "a node that existed keeps its old position");
  assert.deepEqual(byId.e, { x: 60 + 2 * 280, y: 60 }, "a new node takes the column its layer suggests");
});

test("layoutMissingPositions never puts a new node on top of another", () => {
  const nodes: WorkflowLayoutNode[] = [
    { id: "s", kind: "session", position: { x: 60, y: 60 } },
    // Dragged slightly off the grid cell a new node in column 1 would take first.
    { id: "old", kind: "persona", personaId: "p", position: { x: 350, y: 70 } },
    ...Array.from({ length: 12 }, (_, index): WorkflowLayoutNode => ({ id: `n${index}`, kind: "persona", personaId: `p${index}` })),
    { id: "e", kind: "end", outcome: "Done" },
  ];
  const edges = nodes.slice(1, -1).map((node) => edge("s", "submitted", node.id, "activate"));
  const graph = layoutMissingPositions({ nodes, edges }, null);
  const points = graph.nodes.map((node) => node.position);
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const overlap = Math.abs(points[i]!.x - points[j]!.x) < LAYOUT.columnStride
        && Math.abs(points[i]!.y - points[j]!.y) < LAYOUT.rowStride;
      assert.equal(overlap, false, `${graph.nodes[i]!.id} and ${graph.nodes[j]!.id} overlap`);
    }
  }
  const diagnostics = validateWorkflowGraph({ graph, personas: [], sessionActions: [], completionPolicy: { kind: "none" } }).diagnostics;
  assert.equal(diagnostics.some((item) => item.code === "invalid_position" || item.code === "coordinate_limit"), false);
});
