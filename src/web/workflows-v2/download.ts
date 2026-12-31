import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";

/** A file name that says which workflow and which run, on every system. */
export function runFileName(details: Pick<WorkflowV2RunDetails, "summary">): string {
  const name = details.summary.workflowName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workflow";
  return `${name}-run-${details.summary.id.slice(0, 11)}.json`;
}

/** Save a run's details as JSON, as they are on screen. */
export function downloadRun(details: WorkflowV2RunDetails): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(details, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = runFileName(details);
  link.click();
  // Some browsers read the address only after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
