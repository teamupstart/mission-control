import type { WorkflowRetentionConfig, WorkflowRetentionMode } from "@shared/workflow.ts";
import type { WorkflowRetentionResult, WorkflowStore } from "./store.ts";

export const WORKFLOW_RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface WorkflowRetentionPolicy {
  mode: WorkflowRetentionMode;
  limits: WorkflowRetentionConfig;
}

export function resolveWorkflowRetention(
  { limits, mode }: WorkflowRetentionPolicy,
  now: number,
) {
  return {
    rawEvidenceBefore: now - limits.rawEvidenceDays * DAY_MS,
    completedRunsBefore: now - limits.completedRunDays * DAY_MS,
    maxCompletedRuns: limits.maxCompletedRuns,
    mode,
    now,
  };
}

/** Run a standalone sweep from configuration using the same policy resolution as the scheduler. */
export function runWorkflowRetention(
  store: WorkflowStore,
  policy: WorkflowRetentionPolicy,
  now: number,
): WorkflowRetentionResult {
  return store.runRetention(resolveWorkflowRetention(policy, now));
}
