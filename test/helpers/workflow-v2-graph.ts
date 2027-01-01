import type { SessionActionSnapshot, WorkflowCheckSlot, WorkflowEdge } from "../../src/shared/workflow.ts";
import type { WalkGraph } from "../../src/shared/workflow-v2/walk.ts";

type Kind = WalkGraph["nodes"][number]["kind"];
export type GraphMember = string | { id: string; kind: "persona" | "check" | "session_action"; slot?: WorkflowCheckSlot; action?: Partial<SessionActionSnapshot> };

/** A workflow as the Library builds it: a stage of several shares a group, and a stage that fails returns to the Session. */
export function stagedGraph(stages: GraphMember[][]): WalkGraph {
  const nodes: Array<{ id: string; kind: Kind; slot?: WorkflowCheckSlot }> = [{ id: "session", kind: "session" }];
  const edges: WorkflowEdge[] = [];
  const edge = (source: string, sourcePort: WorkflowEdge["sourcePort"], target: string, targetPort: WorkflowEdge["targetPort"]): void => {
    edges.push({ id: `${source}-${sourcePort}-${target}`, source, sourcePort, target, targetPort });
  };
  let from = "session";
  let port: WorkflowEdge["sourcePort"] = "submitted";
  for (const [index, stage] of stages.entries()) {
    const members = stage.map((item) => (typeof item === "string" ? { id: item, kind: "persona" as const } : item));
    nodes.push(...members);
    for (const { id } of members) edge(from, port, id, "activate");
    const [only] = members;
    if (only?.kind === "session_action") {
      from = only.id;
      port = "complete";
      continue;
    }
    if (only && members.length === 1) {
      edge(only.id, "fail", "session", "return_for_changes");
      from = only.id;
      port = "pass";
      continue;
    }
    const group = `group-${index}`;
    nodes.push({ id: group, kind: "all_pass" });
    for (const { id } of members) {
      edge(id, "pass", group, "result");
      edge(id, "fail", group, "result");
    }
    edge(group, "fail", "session", "return_for_changes");
    from = group;
    port = "pass";
  }
  nodes.push({ id: "end", kind: "end" });
  edge(from, port, "end", "terminal");
  return { nodes, edges };
}
