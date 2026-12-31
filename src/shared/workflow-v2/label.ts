import { workflowEngineOf, type WorkflowEngine } from "../workflow.ts";
import { isWorkflowV2Id, type V2RunResult, type V2RunState } from "./lists.ts";

/** A workflow's name where only text fits: V1 and V2 may share one, so V2 says which it is. */
export function workflowDisplayName(workflow: { name: string; engine?: WorkflowEngine | null }): string {
  return workflowEngineOf(workflow) === "v2" ? `${workflow.name} (V2)` : workflow.name;
}

/** The same for a run or a binding, whose id says which engine it is. */
export function workflowNameOf(item: { id: string; workflowName: string }): string {
  return workflowDisplayName({ name: item.workflowName, engine: isWorkflowV2Id(item.id) ? "v2" : "v1" });
}

export const V2_RESULT_LABELS: Record<V2RunResult, string> = {
  passed: "Passed",
  passed_with_notes: "Passed with notes",
  accepted: "Accepted by you",
  not_reviewed: "Not reviewed",
};

/** V2's own words for where a run stands, as the session chip prints them. */
export function v2RunLabel(run: { state: V2RunState; result: V2RunResult | null; round: number }): string {
  switch (run.state) {
    case "working": return `Fixing round ${run.round}`;
    case "judging": return `Reviewing round ${run.round}`;
    case "step": return "Doing a step";
    case "asking": return "Asking you";
    case "finished": return run.result ? V2_RESULT_LABELS[run.result] : "Finished";
    case "stopped": return "Stopped";
  }
}
