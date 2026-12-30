import {
  workflowEngineOf, type WorkflowDiagnostic, type WorkflowDraftGraph, type WorkflowEngine,
} from "../workflow.ts";

// What V2 can't do yet, one line per door (docs/plans/workflows-v2/phased-plan.md, section 5.5).
//
// A closed door answers with its sentence and changes nothing. The phase that builds the feature
// sets its line to null. The daemon and the pickers both read this file.

export const V2_DOORS = {
  publishCommand: "V2 workflows can't run Commands yet. Remove the Command, or use a V1 workflow.",
  publishStep: "V2 workflows can't run Session Actions yet. Remove the step, or use a V1 workflow.",
  taskLaunch: "A task can't be given a V2 workflow yet. Bind it to the running session instead, or choose a V1 workflow.",
  localPlan: "Local plans can't use a V2 workflow yet. Choose a V1 workflow.",
  ensemble: "Ensembles can't use a V2 workflow yet. Choose a V1 workflow.",
  /** Read as "answer like a session without a workflow" while closed. Nothing is refused. */
  pullRequestWriting: "V2 doesn't write pull request text yet.",
  move: "A session with a V2 workflow can't continue in a terminal yet. Unbind the workflow first.",
  sleep: "A session with a V2 workflow can't be put to sleep yet.",
  claudeCodeDispatch: "V2 workflows can't be used from Claude Code or mctl yet.",
  dashboardLists: "V2 workflows aren't listed in the dashboard yet.",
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
