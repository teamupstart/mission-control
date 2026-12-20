// What changes between two published versions of a workflow, in a few bounded lines: the publish
// card shows it against the current version, and `get_version` against the version before.
//
// Pure, and bounded whatever the graphs hold: at most `WORKFLOW_CHANGE_SUMMARY_MAX_LINES` lines,
// each name clipped, so a card's text cannot grow with the workflow. Both sides are published
// graphs, so a Persona or Action stage carries its frozen snapshot and a refreshed snapshot is
// visible as a changed source revision.
import type {
  PublishedWorkflowGraph,
  WorkflowBindingDefaults,
  WorkflowCompletionPolicy,
  WorkflowEvidenceReadinessPolicy,
  WorkflowResumptionPolicy,
} from "./workflow.ts";
import { compactStages, type CompactStage, type WorkflowDraftCatalogs } from "./workflow-library-mcp.ts";

/** One side of the comparison: a published graph and the settings frozen beside it. */
export interface WorkflowChangeSide {
  graph: PublishedWorkflowGraph;
  completionPolicy: WorkflowCompletionPolicy;
  resumptionPolicy: WorkflowResumptionPolicy;
  evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicy;
  bindingDefaults: WorkflowBindingDefaults;
}

export interface WorkflowChangeSummary {
  /** True when there is no earlier version to compare with. */
  firstVersion: boolean;
  /** Stage labels, such as "Stage 2 (Code quality judge, test)". Empty for a graph-only side. */
  stagesAdded: string[];
  stagesRemoved: string[];
  stagesReordered: boolean;
  /** Stages present on both sides whose members, or a member's settings, changed. */
  membersChanged: string[];
  /** True when either side is a graph only Graph view can show and its nodes or edges changed. */
  graphChanged: boolean;
  /** "completion policy", "resumption policy", "evidence preflight". */
  policiesChanged: string[];
  bindingDefaultsChanged: boolean;
  /** Persona and Action snapshots taken at a newer source revision, such as "Reviewer r3 → r4". */
  refreshedSnapshots: string[];
  /** Every change above as sentences, at most `WORKFLOW_CHANGE_SUMMARY_MAX_LINES`. */
  lines: string[];
  /** True when `lines` left some changes out, or a list named only the first few. */
  truncated: boolean;
}

export const WORKFLOW_CHANGE_SUMMARY_MAX_LINES = 12;
const NAME_MAX = 80;
const LIST_MAX = 6;

function clip(text: string, max = NAME_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function memberIds(stage: CompactStage): string[] {
  return "action" in stage ? [stage.nodeId] : stage.members.map((member) => member.nodeId);
}

/**
 * What a stage runs, by member: its node ids and every setting a member carries (a Persona's
 * execution override and re-check rule, a check's slot, an action's id). Names are left out:
 * they come from the catalog, and a refreshed snapshot is reported on its own.
 */
function memberSettings(stage: CompactStage): string[] {
  if ("action" in stage) return [JSON.stringify([stage.nodeId, stage.action])];
  return stage.members.map(({ name: _name, ...member }) => JSON.stringify(Object.entries(member).sort(([a], [b]) => a.localeCompare(b)))).sort();
}

/**
 * A graph-only side's nodes and edges as they run: a node without its canvas position, with a
 * Persona or Action snapshot reduced to its source (a newer revision of it is reported as a
 * refreshed snapshot), and an edge by its endpoints and ports as well as its id.
 */
function graphShape(graph: PublishedWorkflowGraph): { nodes: string[]; edges: string[] } {
  const nodes = graph.nodes.map((node) => {
    const { position: _position, ...rest } = node as typeof node & { position?: unknown };
    const shaped: Record<string, unknown> = { ...rest };
    if (node.kind === "persona") shaped.persona = node.persona.sourcePersonaId;
    if (node.kind === "session_action") shaped.action = node.action.sourceSessionActionId;
    return JSON.stringify(Object.entries(shaped).sort(([a], [b]) => a.localeCompare(b)));
  }).sort();
  const edges = graph.edges.map((edge) => JSON.stringify([edge.id, edge.source, edge.sourcePort, edge.target, edge.targetPort])).sort();
  return { nodes, edges };
}

function stageLabel(stage: CompactStage, index: number): string {
  const names = "action" in stage ? [stage.name] : stage.members.map((member) => member.name);
  const shown = names.slice(0, 4).map((name) => clip(name, 40)).join(", ");
  return `Stage ${index + 1} (${shown}${names.length > 4 ? `, +${names.length - 4}` : ""})`;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A snapshot's source and revision by node id, for Personas and Actions. */
function snapshots(graph: PublishedWorkflowGraph): Map<string, { source: string; revision: number; name: string }> {
  const out = new Map<string, { source: string; revision: number; name: string }>();
  for (const node of graph.nodes) {
    if (node.kind === "persona") {
      out.set(node.id, { source: node.persona.sourcePersonaId, revision: node.persona.sourceRevision, name: node.persona.name });
    } else if (node.kind === "session_action") {
      out.set(node.id, { source: node.action.sourceSessionActionId, revision: node.action.sourceRevision, name: node.action.name });
    }
  }
  return out;
}

function listed(items: readonly string[]): string {
  const head = items.slice(0, LIST_MAX).join("; ");
  return items.length > LIST_MAX ? `${head}; and ${items.length - LIST_MAX} more` : head;
}

export function summarizeWorkflowChange(
  previous: WorkflowChangeSide | null,
  candidate: WorkflowChangeSide,
  catalogs: WorkflowDraftCatalogs,
): WorkflowChangeSummary {
  const summary: WorkflowChangeSummary = {
    firstVersion: previous === null,
    stagesAdded: [],
    stagesRemoved: [],
    stagesReordered: false,
    membersChanged: [],
    graphChanged: false,
    policiesChanged: [],
    bindingDefaultsChanged: false,
    refreshedSnapshots: [],
    lines: [],
    truncated: false,
  };
  const after = compactStages(candidate.graph, catalogs);
  if (!previous) {
    summary.lines = [after
      ? `First version: ${after.length} stage${after.length === 1 ? "" : "s"}.`
      : `First version: a graph of ${candidate.graph.nodes.length} nodes.`];
    return summary;
  }
  const before = compactStages(previous.graph, catalogs);
  if (before && after) {
    // A stage on both sides shares at least one member node; the first such match wins.
    const taken = new Set<number>();
    const matchOf = after.map((stage) => {
      const ids = new Set(memberIds(stage));
      const index = before.findIndex((old, i) => !taken.has(i) && memberIds(old).some((id) => ids.has(id)));
      if (index >= 0) taken.add(index);
      return index;
    });
    after.forEach((stage, index) => {
      const match = matchOf[index]!;
      if (match < 0) {
        summary.stagesAdded.push(stageLabel(stage, index));
        return;
      }
      const old = before[match]!;
      if (!same(memberSettings(old), memberSettings(stage))) summary.membersChanged.push(stageLabel(stage, index));
    });
    before.forEach((stage, index) => {
      if (!taken.has(index)) summary.stagesRemoved.push(stageLabel(stage, index));
    });
    const order = matchOf.filter((index) => index >= 0);
    summary.stagesReordered = order.some((value, i) => i > 0 && value < order[i - 1]!);
  } else {
    summary.graphChanged = !same(graphShape(previous.graph), graphShape(candidate.graph));
  }
  if (!same(previous.completionPolicy, candidate.completionPolicy)) summary.policiesChanged.push("completion policy");
  if (previous.resumptionPolicy !== candidate.resumptionPolicy) summary.policiesChanged.push("resumption policy");
  if (previous.evidenceReadinessPolicy !== candidate.evidenceReadinessPolicy) summary.policiesChanged.push("evidence preflight");
  summary.bindingDefaultsChanged = !same(previous.bindingDefaults, candidate.bindingDefaults);
  const old = snapshots(previous.graph);
  for (const [nodeId, snapshot] of snapshots(candidate.graph)) {
    const prior = old.get(nodeId);
    if (prior && prior.source === snapshot.source && prior.revision !== snapshot.revision) {
      summary.refreshedSnapshots.push(`${clip(snapshot.name, 40)} r${prior.revision} → r${snapshot.revision}`);
    }
  }

  const lines: string[] = [];
  if (summary.stagesAdded.length) lines.push(`Added: ${listed(summary.stagesAdded)}.`);
  if (summary.stagesRemoved.length) lines.push(`Removed: ${listed(summary.stagesRemoved)}.`);
  if (summary.membersChanged.length) lines.push(`Members changed: ${listed(summary.membersChanged)}.`);
  if (summary.stagesReordered) lines.push("Stages were reordered.");
  if (summary.graphChanged) lines.push("The graph's nodes or routes changed.");
  if (summary.policiesChanged.length) lines.push(`Changed: ${summary.policiesChanged.join(", ")}.`);
  if (summary.bindingDefaultsChanged) lines.push("Binding defaults changed.");
  if (summary.refreshedSnapshots.length) lines.push(`Refreshed snapshots: ${listed(summary.refreshedSnapshots)}.`);
  if (lines.length === 0) lines.push("No change to stages, policies or snapshots.");
  // Left out: lines past the limit, or names a list folded into "and N more".
  const folded = [summary.stagesAdded, summary.stagesRemoved, summary.membersChanged, summary.refreshedSnapshots]
    .some((items) => items.length > LIST_MAX);
  summary.truncated = lines.length > WORKFLOW_CHANGE_SUMMARY_MAX_LINES || folded;
  summary.lines = lines.slice(0, WORKFLOW_CHANGE_SUMMARY_MAX_LINES);
  return summary;
}
