import type { WorkflowRunActivity, WorkflowRunSummary } from "./workflow.ts";

// How much is running in workflows, over every run. Each engine says what its own runs have at work
// (`WorkflowRunSummary.activity`), and this only adds that up, so it reads no engine's tables.

const NOTHING: WorkflowRunActivity = { reviewers: 0, commands: 0, waiting: 0, preparing: false };

/** The summary field for what an engine counted: absent when there is nothing to say. */
export function activityField(over: Partial<WorkflowRunActivity>): Pick<WorkflowRunSummary, "activity"> {
  const activity = { ...NOTHING, ...over };
  return activity.preparing || activity.reviewers + activity.commands + activity.waiting > 0 ? { activity } : {};
}

export interface WorkflowActivityTotals {
  /** Runs with something running. This is the figure in the top bar. */
  runs: number;
  /** Those of them with a reviewer or a Command running, so not the ones that only prepare. */
  withMembers: number;
  reviewers: number;
  commands: number;
  /** Runs whose work is being copied or captured for review. */
  preparing: number;
  waiting: number;
}

/** Add up every run. One that only waits is not running, so it adds to `waiting` alone. */
export function workflowActivityTotals(runs: Iterable<Pick<WorkflowRunSummary, "activity">>): WorkflowActivityTotals {
  const totals: WorkflowActivityTotals = { runs: 0, withMembers: 0, reviewers: 0, commands: 0, preparing: 0, waiting: 0 };
  for (const { activity } of runs) {
    if (!activity) continue;
    totals.reviewers += activity.reviewers;
    totals.commands += activity.commands;
    totals.waiting += activity.waiting;
    if (activity.preparing) totals.preparing += 1;
    const members = activity.reviewers + activity.commands > 0;
    if (members) totals.withMembers += 1;
    if (activity.preparing || members) totals.runs += 1;
  }
  return totals;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The figure's tooltip: what is running, in how many runs, and what is held back. */
export function workflowActivityTip({ runs, withMembers, reviewers, commands, preparing, waiting }: WorkflowActivityTotals): string {
  const parts = [
    ...(reviewers > 0 ? [count(reviewers, "reviewer")] : []),
    ...(commands > 0 ? [count(commands, "Command")] : []),
  ];
  const running = parts.length > 0
    ? `${parts.join(" and ")} ${reviewers + commands === 1 ? "is" : "are"} running in ${count(withMembers, "workflow run")}.`
    : `${count(runs, "workflow run")} ${runs === 1 ? "is" : "are"} getting ready for review.`;
  return [
    running,
    ...(parts.length > 0 && preparing > 0 ? [`${count(preparing, "run")} ${preparing === 1 ? "is" : "are"} getting ready for review.`] : []),
    ...(waiting > 0 ? [`${waiting} more ${waiting === 1 ? "is" : "are"} waiting for a free slot or a retry.`] : []),
    "Open Runs",
  ].join(" ");
}
