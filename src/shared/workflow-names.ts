import {
  WORKFLOW_LIMITS, normalizeWorkflowName, workflowEngineOf, type WorkflowEngine, type WorkflowSummary,
} from "./workflow.ts";

// The next free name for a copy. Personas, Session Actions and workflows all compare names the
// same way, so one rule serves all three.

/** `base` plus `suffix`, numbered from 2 until it isn't in `taken`, which holds normalized names. */
export function nextFreeName(
  base: string,
  taken: ReadonlySet<string>,
  suffix = "",
  max: number = WORKFLOW_LIMITS.workflowName,
): string {
  for (let n = 1; ; n += 1) {
    const ending = `${suffix}${n === 1 ? "" : ` ${n}`}`;
    const candidate = `${base.trim().slice(0, max - ending.length).trimEnd()}${ending}`;
    if (!taken.has(normalizeWorkflowName(candidate))) return candidate;
  }
}

export function nextWorkflowName(
  base: string,
  summaries: readonly WorkflowSummary[],
  requiredSuffix = "",
  engine: WorkflowEngine = "v1",
): string {
  return nextFreeName(base, new Set(
    summaries
      .filter((workflow) => workflowEngineOf(workflow) === engine)
      .map((workflow) => normalizeWorkflowName(workflow.name)),
  ), requiredSuffix);
}

const IMPORTED = " (imported)";

/** The name an import gives something: its own, or "Name (imported)" and then "Name (imported) 2". */
export function importedName(name: string, taken: ReadonlySet<string>, max: number): string {
  return taken.has(normalizeWorkflowName(name))
    ? nextFreeName(name.replace(/ \(imported\)(?: \d+)?$/, "") || name, taken, IMPORTED, max)
    : name;
}
