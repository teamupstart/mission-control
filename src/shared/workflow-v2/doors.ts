import {
  workflowEngineOf, type WorkflowDiagnostic, type WorkflowDraftGraph, type WorkflowEngine,
} from "../workflow.ts";

// What V2 can't do yet, one line per door (docs/plans/workflows-v2/phased-plan.md, section 5.5).
//
// A closed door answers with its sentence and changes nothing. The phase that builds the feature
// sets its line to null. The daemon and the pickers both read this file.

export const V2_DOORS = {
  publishCommand: null,
  publishStep: null,
  taskLaunch: null,
  localPlan: null,
  ensemble: null,
  pullRequestWriting: null,
  move: null,
  sleep: null,
  claudeCodeDispatch: null,
  dashboardLists: null,
} as const satisfies Record<string, string | null>;

export type V2Door = keyof typeof V2_DOORS;

/** The sentence a closed door answers with, or null when it is open. */
export function v2DoorClosed(door: V2Door): string | null {
  return V2_DOORS[door];
}

/** The nodes of a draft V2 can't run yet, as publish and the Library's checks report them. */
export function v2DraftDiagnostics(draft: WorkflowDraftGraph): WorkflowDiagnostic[] {
  return draft.nodes.flatMap((node): WorkflowDiagnostic[] => {
    const message = node.kind === "check" ? v2DoorClosed("publishCommand")
      : node.kind === "session_action" ? v2DoorClosed("publishStep")
      : null;
    return message ? [{ code: "engine_unsupported_node", severity: "error", message, nodeId: node.id }] : [];
  });
}

/** Whether the dashboard's lists show this workflow. */
export function workflowListed(workflow: { engine?: WorkflowEngine | null }): boolean {
  return workflowEngineOf(workflow) !== "v2" || v2DoorClosed("dashboardLists") === null;
}

/**
 * Whether a list offers this workflow. The V2 built-ins are there only while the `workflows-v2` flag
 * is on, or where one is already chosen. A V2 workflow of your own is always in the lists.
 */
export function workflowOffered(
  workflow: { id: string; engine?: WorkflowEngine | null; builtin?: boolean }, v2On: boolean, chosen: readonly (string | null | undefined)[] = [],
): boolean {
  return v2On || workflowEngineOf(workflow) !== "v2" || workflow.builtin !== true || chosen.includes(workflow.id);
}
