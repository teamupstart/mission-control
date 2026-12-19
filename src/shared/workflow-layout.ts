// The one layout grid a workflow graph is placed on, shared by the builder's Auto-layout button
// and every daemon path that writes a graph without positions (`workflow_library`). Pure and
// browser-safe: no `node:` import and no React, so the daemon and the dashboard run the same code.
import { LAYOUT } from "./workflow-stages.ts";
import type { Point, WorkflowDraftGraph, WorkflowDraftNode, WorkflowEdge } from "./workflow.ts";

/** The grid cell `(column, row)` on the builder's layout grid. */
export function layoutPosition(column: number, row: number): Point {
  return { x: LAYOUT.originX + column * LAYOUT.columnStride, y: LAYOUT.originY + row * LAYOUT.rowStride };
}

/** Deterministic visual-only layout. Node and edge identities and semantics stay unchanged. */
export function autoLayoutWorkflow(graph: WorkflowDraftGraph): WorkflowDraftGraph {
  const layer = new Map<string, number>();
  const incoming = new Map(graph.nodes.map((node) => [node.id, 0]));
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  // A fail edge back to the one Session node is a repair loop, not a forward layout
  // dependency. Counting it made Kahn's walk revisit Session and place it after its
  // reviewers in every valid workflow.
  const layoutEdges = graph.edges.filter((edge) => byId.get(edge.target)?.kind !== "session");
  for (const edge of layoutEdges) {
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
  }
  const ready = graph.nodes.filter((node) => (incoming.get(node.id) ?? 0) === 0).map((node) => node.id);
  for (const node of graph.nodes) if (node.kind === "session" && !ready.includes(node.id)) ready.unshift(node.id);
  const outgoing = new Map<string, WorkflowEdge[]>();
  for (const edge of layoutEdges) {
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
  }
  while (ready.length > 0) {
    const id = ready.shift()!;
    const currentLayer = layer.get(id) ?? 0;
    layer.set(id, currentLayer);
    for (const edge of outgoing.get(id) ?? []) {
      layer.set(edge.target, Math.max(layer.get(edge.target) ?? 0, currentLayer + 1));
      incoming.set(edge.target, (incoming.get(edge.target) ?? 1) - 1);
      if (incoming.get(edge.target) === 0) ready.push(edge.target);
    }
  }
  const fallbackLayer = Math.max(0, ...layer.values()) + 1;
  const rows = new Map<number, number>();
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const column = layer.get(node.id) ?? fallbackLayer;
      const row = rows.get(column) ?? 0;
      rows.set(column, row + 1);
      return { ...node, position: layoutPosition(column, row) };
    }),
  };
}

/** A draft node that may not have been given a position yet. */
export type WorkflowLayoutNode = WorkflowDraftNode extends infer N
  ? N extends WorkflowDraftNode ? Omit<N, "position"> & { position?: Point } : never
  : never;

/** A graph whose nodes may lack positions: what a session sends, before the daemon places it. */
export interface WorkflowLayoutInput {
  nodes: readonly WorkflowLayoutNode[];
  edges: readonly WorkflowEdge[];
}

/**
 * Give every node a position, moving none that already has one.
 *
 * A node with a position keeps it. A node without one that exists in `previous` takes its old
 * position, so an edit that omits positions does not rearrange the builder's canvas. Every other
 * node takes the next free cell of the grid `autoLayoutWorkflow` uses, in the column its forward
 * layer suggests, so a new reviewer lands beside its neighbours and never on top of another node.
 */
export function layoutMissingPositions(
  graph: WorkflowLayoutInput,
  previous: Pick<WorkflowDraftGraph, "nodes"> | null,
): WorkflowDraftGraph {
  const before = new Map((previous?.nodes ?? []).map((node) => [node.id, node.position]));
  const placed = graph.nodes.map((node) => node.position ?? before.get(node.id) ?? null);
  // Positions an operator dragged are off the grid, so "free" means no node within one grid
  // stride in either direction, not merely an unused cell.
  const taken: Point[] = placed.filter((point): point is Point => point !== null);
  const overlaps = (point: Point) => taken.some((other) =>
    Math.abs(other.x - point.x) < LAYOUT.columnStride && Math.abs(other.y - point.y) < LAYOUT.rowStride);
  // The column each node would take under a full auto-layout, so a new node is placed near
  // the nodes it connects to rather than at the end of the canvas.
  const suggested = new Map(
    autoLayoutWorkflow({
      nodes: graph.nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } }) as WorkflowDraftNode),
      edges: [...graph.edges],
    }).nodes.map((node) => [node.id, Math.round((node.position.x - LAYOUT.originX) / LAYOUT.columnStride)]),
  );
  const nodes = graph.nodes.map((node, index) => {
    const known = placed[index];
    if (known) return { ...node, position: known } as WorkflowDraftNode;
    const column = suggested.get(node.id) ?? 0;
    let row = 0;
    while (overlaps(layoutPosition(column, row))) row += 1;
    const position = layoutPosition(column, row);
    taken.push(position);
    return { ...node, position } as WorkflowDraftNode;
  });
  return { nodes, edges: [...graph.edges] };
}
