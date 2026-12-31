import { v2TwinOf } from "@shared/builtin-workflow.ts";
import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { CopyToV2Result } from "@shared/workflow-v2/copy.ts";
import {
  personaSnapshotIsOutdated, sessionActionSnapshotIsOutdated, WORKFLOW_LIMITS, workflowCommandName, workflowEngineOf, type Persona, type PublishedWorkflowGraph, type WorkflowDefinition,
  type WorkflowDraftGraph, type WorkflowDraftNode, type WorkflowVersion,
} from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { llmRunner } from "../llm/index.ts";
import type { WorkflowManager } from "../workflows/manager.ts";
import { resolveWorkflowNodeExecution } from "../workflows/persona-execution.ts";
import { opensFiles } from "../workflows-v2/members/ask-model.ts";

// Copy to V2: a V1 workflow of yours as a V2 one. The original stays as it is.

export type CopyToV2 =
  | { ok: true; value: CopyToV2Result }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string };

const refuse = (status: 403 | 404 | 409, code: string, error: string): CopyToV2 => ({ ok: false, status, code, error });

export function copyToV2(manager: WorkflowManager, id: string): CopyToV2 {
  if (!featureEnabled(WORKFLOWS_V2_FLAG_ID)) {
    return refuse(403, "workflow_engine_off", "Turn on Workflows V2 in Settings > Feature flags to copy a workflow to V2.");
  }
  const { store } = manager;
  const source = store.getWorkflow(id);
  if (!source) return refuse(404, "workflow_not_found", "no such workflow");
  if (workflowEngineOf(source) === "v2") return refuse(409, "workflow_already_v2", "This is a V2 workflow already.");
  if (source.builtin) {
    const twin = store.getWorkflow(v2TwinOf(id) ?? "");
    return twin
      ? { ok: true, value: { summary: store.summary(twin), builtin: true, leftOut: [], changed: [], unpublished: null } }
      : refuse(404, "workflow_not_found", "This built-in workflow has no V2 version.");
  }

  const version = source.currentVersionId ? store.getWorkflowVersionById(source.currentVersionId) : null;
  const edited = version !== null && version.sourceDraftRevision !== source.draftRevision;
  // What sessions get is the published version, so that is what the copy publishes. Edits you
  // haven't published yet follow as the copy's own draft.
  const first = edited ? { draft: draftOf(version.graph), bindingDefaults: version.bindingDefaults } : source;
  const created = create(manager, source, first);
  if (!created.ok) {
    return created.reason === "name_conflict"
      ? refuse(409, "workflow_name_conflict", "No free name was found for the copy. Rename one of its copies first.")
      : refuse(409, `workflow_${created.reason}`, `The copy couldn't be made (${created.reason.replaceAll("_", " ")}). Try again.`);
  }
  const { workflow } = created;

  let unpublished: string | null = null;
  let editsKept = true;
  if (version) {
    const published = manager.publish(workflow.id, workflow.draftRevision, undefined, undefined, { source: "library" });
    if (!published.ok) {
      const why = published.reason === "validation" ? published.diagnostics?.find((item) => item.severity === "error")?.message : null;
      unpublished = why ?? "It couldn't be published.";
    }
    if (edited) {
      editsKept = manager.update(workflow.id, {
        expectedDraftRevision: workflow.draftRevision, draft: withoutV1Settings(source.draft), bindingDefaults: source.bindingDefaults,
      }).ok;
    }
  }
  const nodes = [...source.draft.nodes, ...(edited ? first.draft.nodes : [])];
  return {
    ok: true,
    value: {
      summary: store.summary(store.getWorkflow(workflow.id)!), builtin: false, unpublished, changed: version ? changedSince(version.graph, store) : [],
      leftOut: [
        ...(editsKept ? [] : ["Your unpublished edits: they couldn't be saved to the copy. The V1 workflow still has them."]),
        ...leftOut(version ? [version, source] : [source], nodes, store.personaCatalog()),
      ],
    },
  };
}

/** Under the same name, which is free in V2 unless there is a copy already, or the next free one. */
function create(manager: WorkflowManager, source: WorkflowDefinition, from: Pick<WorkflowDefinition, "draft" | "bindingDefaults">) {
  for (let number = 1; ; number += 1) {
    const suffix = number === 1 ? "" : ` ${number}`;
    const made = manager.create({
      name: `${source.name.slice(0, WORKFLOW_LIMITS.workflowName - suffix.length).trimEnd()}${suffix}`,
      description: source.description, draft: withoutV1Settings(from.draft), bindingDefaults: from.bindingDefaults,
      completionPolicy: { kind: "none" }, evidenceReadinessPolicy: "off", engine: "v2", copiedFrom: source.id,
    });
    if (made.ok || made.reason !== "name_conflict" || number === 1_000) return made;
  }
}

/**
 * Whose text the copy has differently from the published V1 version. Publishing takes every Persona and
 * action as it is now, in V1 as in V2, so the copy does too, and says so.
 */
function changedSince(graph: PublishedWorkflowGraph, store: WorkflowManager["store"]): string[] {
  const names = graph.nodes.flatMap((node) => {
    if (node.kind === "persona") return personaSnapshotIsOutdated(node.persona, store.getPersona(node.persona.sourcePersonaId)) ? [node.persona.name] : [];
    if (node.kind !== "session_action") return [];
    return sessionActionSnapshotIsOutdated(node.action, store.getSessionAction(node.action.sourceSessionActionId)) ? [node.action.name] : [];
  });
  return [...new Set(names)];
}

/** A version's graph as a draft again: Personas and actions by id, so publishing takes them as they are now. */
function draftOf(graph: PublishedWorkflowGraph): WorkflowDraftGraph {
  return {
    edges: graph.edges,
    nodes: graph.nodes.map((node): WorkflowDraftNode => {
      if (node.kind === "persona") {
        const { persona, ...rest } = node;
        return { ...rest, personaId: persona.sourcePersonaId };
      }
      if (node.kind === "session_action") {
        return { id: node.id, kind: node.kind, sessionActionId: node.action.sourceSessionActionId, position: node.position };
      }
      return node;
    }),
  };
}

function withoutV1Settings(draft: WorkflowDraftGraph): WorkflowDraftGraph {
  return {
    edges: draft.edges,
    nodes: draft.nodes.map((node) => {
      if (node.kind !== "persona" && node.kind !== "check") return node;
      const { optionalForRecovery: _left, ...rest } = node;
      return rest;
    }),
  };
}

type Policies = Pick<WorkflowVersion, "completionPolicy" | "evidenceReadinessPolicy" | "resumptionPolicy">;

/**
 * The settings V2 doesn't have, and file access a Persona loses, in the words the Library uses. The copy
 * is made of the published version and the draft, so a setting of either is named.
 */
function leftOut(from: readonly Policies[], nodes: readonly WorkflowDraftNode[], personas: readonly Persona[]): string[] {
  const names = (of: readonly string[]) => [...new Set(of)].join(", ");
  const persona = (node: WorkflowDraftNode) => node.kind === "persona" ? personas.find((item) => item.id === node.personaId) : undefined;
  const optional = nodes.flatMap((node) => (node.kind === "persona" || node.kind === "check") && node.optionalForRecovery
    ? [node.kind === "check" ? workflowCommandName(node.slot) : persona(node)?.name ?? "A Persona that is gone"] : []);
  const blind = nodes.flatMap((node) => {
    const judge = persona(node);
    if (node.kind !== "persona" || judge?.repositoryAccess !== "read") return [];
    const { runner } = resolveWorkflowNodeExecution({ persona: judge, executionOverride: node.executionOverride });
    return opensFiles(llmRunner(runner.id)) ? [] : [judge.name];
  });
  return [
    ...(from.every((one) => one.completionPolicy.kind === "none") ? [] : ["Final gate: V2 has no gate after a workflow's last step."]),
    ...(from.every((one) => one.evidenceReadinessPolicy === "off") ? [] : ["Evidence preflight: a V2 session submits its evidence with its work, and the judges read what is there."]),
    ...(from.every((one) => one.resumptionPolicy === "auto") ? [] : ["Repair resumption was Manual: a V2 session submits its next round itself."]),
    ...(optional.length === 0 ? [] : [`Optional after execution error (${names(optional)}): in V2 you can switch off any member during a run.`]),
    ...(blind.length === 0 ? [] : [`Repository access (${names(blind)}): only Personas that run on Claude can open files in V2. The others judge from the changes they are given.`]),
  ];
}
