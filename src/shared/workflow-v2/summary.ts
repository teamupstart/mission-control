import type { WorkflowRunStatus } from "../workflow.ts";
import type { V2RunState } from "./lists.ts";

/** How V1's summary shape says each V2 state (plan section 9). */
export const V2_SUMMARY_STATUS: Record<V2RunState, WorkflowRunStatus> = {
  working: "waiting_for_action",
  step: "waiting_for_action",
  judging: "running",
  asking: "blocked",
  finished: "completed",
  stopped: "cancelled",
};
