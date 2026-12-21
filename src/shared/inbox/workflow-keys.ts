// One dismissal per run. Snoozes also carry the stop, which can itself contain colons.
const separator = ":";
const prefix = "workflow-run" + separator;

export const workflowItemId = (runId: string) => prefix + runId;
export const workflowSnoozePrefix = (runId: string) => workflowItemId(runId) + separator;
export const workflowSnoozeId = (runId: string, stopKey: string) => workflowSnoozePrefix(runId) + stopKey;

export function isWorkflowItemId(id: string): boolean {
  return id.startsWith(prefix) && id.length > prefix.length && !id.includes(separator, prefix.length);
}

export function isWorkflowSnoozeId(id: string): boolean {
  const split = id.indexOf(separator, prefix.length);
  return split > prefix.length && split + separator.length < id.length && isWorkflowItemId(id.slice(0, split));
}
