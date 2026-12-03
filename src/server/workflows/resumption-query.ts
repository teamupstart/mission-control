import { WORKFLOW_RESUMPTION_RULES, needsPreparationGate, type WorkflowResumptionRule } from "@shared/workflow-lifecycle.ts";

function matchesRule({ status, phase }: WorkflowResumptionRule): string {
  return phase ? `(status = '${status}' AND current_phase = '${phase}')` : `status = '${status}'`;
}

export const PREPARATION_GATE_SQL = WORKFLOW_RESUMPTION_RULES.filter(rule => needsPreparationGate(rule.action))
  .map(matchesRule).join(" OR ");

// Replace the preceding index on upgrade whenever its predicate or cursor order changes.
export const RESUMPTION_INDEX = {
  name: "idx_workflow_runs_resumption_v80",
  predicate: [...WORKFLOW_RESUMPTION_RULES.map(matchesRule), "resumption_failure_json IS NOT NULL"].join(" OR "),
} as const;
