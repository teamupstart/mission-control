import {
  workflowEngineOf, type WorkflowEngine, type WorkflowSummary,
} from "@shared/workflow.ts";
import { v2DoorClosed, type V2Door } from "@shared/workflow-v2/doors.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";

/** What a workflow is being picked for. V2 can't do all of them yet, so each names its doors. */
export type WorkflowPick = "bind" | "task" | "local_plan" | "ensemble";

const DOORS: Record<WorkflowPick, readonly V2Door[]> = {
  bind: [],
  task: ["taskLaunch"],
  local_plan: ["taskLaunch", "localPlan"],
  ensemble: ["ensemble"],
};

/** Whether V2 can already run a workflow picked for this. */
export function v2CanRun(pick: WorkflowPick): boolean {
  return DOORS[pick].every((door) => v2DoorClosed(door) === null);
}

type Pickable = Pick<WorkflowSummary, "id" | "name" | "engine" | "archivedAt" | "currentVersionId" | "publishedVersion">;

/**
 * The workflows a picker offers: published, not archived, and for V2 only while the `workflows-v2`
 * flag is on and V2 can run them there. A V2 workflow that is already chosen stays in
 * the list, so turning the flag off never hides what a form holds.
 */
export function pickableWorkflows<T extends Pickable>(
  workflows: readonly T[],
  { pick, v2On, chosenId = null }: { pick: WorkflowPick; v2On: boolean; chosenId?: string | null },
): T[] {
  const offerV2 = v2On && v2CanRun(pick);
  return workflows.filter((workflow) =>
    workflow.archivedAt === null
    && workflow.currentVersionId !== null
    // Null when the pointer names a version this build cannot resolve, so there is nothing to bind.
    && workflow.publishedVersion !== null
    && (workflowEngineOf(workflow) === "v1" || offerV2 || workflow.id === chosenId));
}

/**
 * Whether a launch with this workflow needs Foreman, who tells a V1 workflow that the work is
 * complete. A V2 session submits its own work.
 */
export function workflowNeedsForeman(workflows: readonly Pick<WorkflowSummary, "id" | "engine">[], workflowId: string | null): boolean {
  return workflowId !== null && workflowEngineOf(workflows.find((workflow) => workflow.id === workflowId)) === "v1";
}

/** One option's text. Most pickers are native selects, so the engine has to fit in it. */
export function workflowOptionLabel(workflow: Pick<Pickable, "name" | "engine" | "publishedVersion">): string {
  return `${workflowDisplayName(workflow)} · v${workflow.publishedVersion}`;
}

/** The word that says which engine runs a workflow. */
export const ENGINE_LABELS: Record<WorkflowEngine, string> = { v1: "V1", v2: "V2" };

/** The engine filter on the Library's workflows and on Runs. Null is All. */
export type EngineFilter = WorkflowEngine | null;

/**
 * Whether V1 and V2 are told apart on screen: while the flag is on, or once there is a V2 workflow
 * or run of your own. Otherwise there is only V1, and naming it would explain nothing.
 */
export function enginesShown(v2On: boolean, items: readonly { engine?: WorkflowEngine; builtin?: boolean }[]): boolean {
  return v2On || items.some((item) => workflowEngineOf(item) === "v2" && item.builtin !== true);
}
