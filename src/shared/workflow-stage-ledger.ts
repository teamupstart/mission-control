import { z } from "zod";

export const COMMAND_EXECUTION_ERROR_LABEL = "Command failed to run";

export const WorkflowLedgerEvidenceStateSchema = z.enum(["available", "unavailable", "loading", "empty", "corrupt", "stale"]);
const FailureSchema = z.object({
  reason: z.enum(["timeout", "execution_error", "command_failed", "judge_finding", "command_action_required", "cleanup_unresolved"]),
  attribution: z.enum(["recorded", "current_attempt"]),
  description: z.string(),
  timeoutMs: z.number().positive().nullable(),
  nextStep: z.string(),
  exitCode: z.number().int().nullable(),
  verdict: z.enum(["pass", "fail"]).nullable(),
  evidence: z.object({ state: WorkflowLedgerEvidenceStateSchema, excerpt: z.string().nullable(), truncated: z.boolean() }),
  artifacts: z.array(z.object({
    kind: z.enum(["stdout", "stderr", "findings"]),
    state: WorkflowLedgerEvidenceStateSchema,
    id: z.string().nullable(),
  })),
});

const MemberSchema = z.object({
  nodeId: z.string().nullable(),
  name: z.string(),
  slot: z.string().nullable(),
  workingDirectory: z.string().nullable(),
  status: z.string(),
  tone: z.enum(["running", "waiting", "passed", "failed", "stopped", "skipped"]),
  attempt: z.object({ id: z.string(), number: z.number() }).nullable(),
  carriedFrom: z.string().nullable(),
  sourceSubmissionId: z.string().nullable(),
  skipReason: z.string().nullable(),
  failure: FailureSchema.nullable(),
});

export const WorkflowStageLedgerSchema = z.object({
  stopKey: z.string(),
  revision: z.number(),
  phase: z.string(),
  cause: z.string(),
  repository: z.string().nullable(),
  progress: z.object({ completed: z.number(), current: z.number().nullable(), total: z.number() }).nullable(),
  stages: z.array(z.object({ name: z.string(), status: z.string(), members: z.array(MemberSchema) })),
  unplaced: z.array(MemberSchema),
  exclusions: z.array(z.string()),
  skipUnavailable: z.string().optional(),
});

export type WorkflowStageLedger = z.infer<typeof WorkflowStageLedgerSchema>;
export type WorkflowLedgerMember = z.infer<typeof MemberSchema>;
export type WorkflowLedgerFailure = z.infer<typeof FailureSchema>;
export type WorkflowLedgerEvidenceState = z.infer<typeof WorkflowLedgerEvidenceStateSchema>;

export const WORKFLOW_LEDGER_EVIDENCE_LABELS: Record<WorkflowLedgerEvidenceState, string> = {
  available: "Retained",
  unavailable: "Unavailable",
  loading: "Loading",
  empty: "Empty",
  corrupt: "Unreadable",
  stale: "No longer current",
};
