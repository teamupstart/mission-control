import type { WorkflowDraftGraph, WorkflowEdge, WorkflowSourcePort } from "../workflow.ts";
import type { V2MemberKind, V2ResultOutcome } from "./lists.ts";

/** The parts of a graph a walk reads. A draft and a published version both have them. */
export interface WalkGraph {
  nodes: ReadonlyArray<{ id: string; kind: WorkflowDraftGraph["nodes"][number]["kind"] }>;
  edges: readonly WorkflowEdge[];
}

export function memberKindOf(kind: WalkGraph["nodes"][number]["kind"]): V2MemberKind | null {
  switch (kind) {
    case "persona": return "judge";
    case "check": return "command";
    case "session_action": return "step";
    case "session":
    case "all_pass":
    case "end":
      return null;
  }
}

export interface WalkMember { nodeId: string; kind: V2MemberKind }

export interface Walk {
  /** Judges and Commands the round has reached that have no result row yet. */
  due: WalkMember[];
  /** Steps it has reached that haven't started. Only one is sent at a time, and never over a failure. */
  dueSteps: WalkMember[];
  /** Members that have started and have no result yet. */
  open: WalkMember[];
  /** Failures that send the work back to the session. */
  failed: string[];
  /** Failures the workflow itself routes somewhere else, so they don't send the work back. */
  setAside: string[];
  /** The round has reached an End. */
  ended: boolean;
}

/** What a member's row says so far. `open` has started and isn't done. */
export type WalkOutcome = V2ResultOutcome | "open";

/**
 * Read a workflow's graph against one round's results: what is due, what is running, and what
 * failed. A skipped member counts as passed. So does a failure `letThrough` accepts, which is how a
 * switched-off judge and accepted work go on.
 */
export function walkWorkflow(
  graph: WalkGraph,
  outcomes: ReadonlyMap<string, WalkOutcome>,
  letThrough: (nodeId: string) => boolean = () => false,
): Walk {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = edgesBy(graph.edges, "source");
  const incoming = edgesBy(graph.edges, "target");
  const fired = new Map<string, WorkflowSourcePort>();
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (id: string): void => {
    if (!nodes.has(id) || fired.has(id)) return;
    reached.add(id);
    const port = portOf(id);
    if (!port) return;
    fired.set(id, port);
    queue.push(id);
  };
  const portOf = (id: string): WorkflowSourcePort | null => {
    const node = nodes.get(id)!;
    if (node.kind === "session") return "submitted";
    if (node.kind === "end") return null;
    if (node.kind === "all_pass") {
      const sources = new Set((incoming.get(id) ?? []).map((edge) => edge.source));
      if ([...sources].some((source) => !fired.has(source))) return null;
      return [...sources].some((source) => fired.get(source) === "fail") ? "fail" : "pass";
    }
    const outcome = outcomes.get(id);
    if (!outcome || outcome === "open") return null;
    if (node.kind === "session_action") return "complete";
    return outcome === "failed" && !letThrough(id) ? "fail" : "pass";
  };

  const session = graph.nodes.find((node) => node.kind === "session");
  if (session) reach(session.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const edge of outgoing.get(id) ?? []) {
      // An edge back to the Session starts the next round, not more of this one.
      if (edge.sourcePort === fired.get(id) && nodes.get(edge.target)?.kind !== "session") reach(edge.target);
    }
  }

  const walk: Walk = { due: [], dueSteps: [], open: [], failed: [], setAside: [], ended: false };
  for (const node of graph.nodes) {
    if (!reached.has(node.id)) continue;
    if (node.kind === "end") walk.ended = true;
    const kind = memberKindOf(node.kind);
    if (!kind) continue;
    const outcome = outcomes.get(node.id);
    const member = { nodeId: node.id, kind };
    if (outcome === undefined) (kind === "step" ? walk.dueSteps : walk.due).push(member);
    else if (outcome === "open") walk.open.push(member);
    else if (outcome === "failed" && !letThrough(node.id)) {
      (returnsToSession(node.id, outgoing, nodes) ? walk.failed : walk.setAside).push(node.id);
    }
  }
  return walk;
}

/** Whether a failure of this node goes back to the Session, directly or through its group. */
function returnsToSession(
  id: string,
  outgoing: ReadonlyMap<string, WorkflowEdge[]>,
  nodes: ReadonlyMap<string, WalkGraph["nodes"][number]>,
): boolean {
  const seen = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of outgoing.get(current) ?? []) {
      if (edge.sourcePort !== "fail") continue;
      const kind = nodes.get(edge.target)?.kind;
      if (kind === "session") return true;
      if (kind === "all_pass") queue.push(edge.target);
    }
  }
  return false;
}

/** The steps after which a judge or a Command still looks at the work. */
export function stepsBeforeJudges(graph: WalkGraph): Set<string> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = edgesBy(graph.edges, "source");
  const judged = (id: string): boolean => {
    const seen = new Set<string>();
    const queue = [id];
    while (queue.length > 0) {
      for (const { target } of outgoing.get(queue.shift()!) ?? []) {
        const kind = nodes.get(target)?.kind;
        if (kind === "persona" || kind === "check") return true;
        if (!kind || kind === "session" || seen.has(target)) continue;
        seen.add(target);
        queue.push(target);
      }
    }
    return false;
  };
  return new Set(graph.nodes.filter((node) => node.kind === "session_action" && judged(node.id)).map((node) => node.id));
}

function edgesBy(edges: readonly WorkflowEdge[], end: "source" | "target"): Map<string, WorkflowEdge[]> {
  const grouped = new Map<string, WorkflowEdge[]>();
  for (const edge of edges) {
    const list = grouped.get(edge[end]);
    if (list) list.push(edge);
    else grouped.set(edge[end], [edge]);
  }
  return grouped;
}

/**
 * The workflow's members in the order a round meets them. Members that can run at the same time
 * share a stage. Routes back to the Session are left out, and nothing else in a valid graph loops.
 */
export function workflowStages(graph: WalkGraph): WalkMember[][] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const incoming = edgesBy(
    graph.edges.filter((edge) => nodes.has(edge.source) && nodes.get(edge.target)?.kind !== "session"),
    "target",
  );
  const depths = new Map<string, number>();
  const depthOf = (id: string, path: ReadonlySet<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (path.has(id)) return 0;
    const inside = new Set(path).add(id);
    const before = (incoming.get(id) ?? []).map((edge) => depthOf(edge.source, inside));
    const own = memberKindOf(nodes.get(id)!.kind) ? 1 : 0;
    const depth = Math.max(0, ...before) + own;
    depths.set(id, depth);
    return depth;
  };
  const stages: WalkMember[][] = [];
  for (const node of graph.nodes) {
    const kind = memberKindOf(node.kind);
    if (!kind) continue;
    const depth = depthOf(node.id, new Set()) - 1;
    (stages[depth] ??= []).push({ nodeId: node.id, kind });
  }
  return stages.filter((stage) => stage !== undefined);
}
