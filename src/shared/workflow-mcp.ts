/** Shared request contracts for the MCP client and its daemon-owned authorization boundary. */
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { z } from "zod";
import {
  CancelAndPublishSchema,
  CancelWorkflowRunSchema,
  GrantWorkflowRepairRoundsSchema,
  RecheckWorkflowInspectorSchema,
  OverrideWorkflowEvidenceReadinessSchema,
  ReattachWorkflowBindingSchema,
  RemoveWorkflowPersonaDirectiveSchema,
  ResubmitWorkflowSchema,
  ResolveWorkflowDeliverySchema,
  RestartFullWorkflowSchema,
  RetryWorkflowDeliverySchema,
  RetryWorkflowEvidenceReadinessSchema,
  RetryWorkflowRunSchema,
  SetWorkflowNodesDisabledSchema,
  SetWorkflowPersonaDirectiveSchema,
  SubmitWorkflowSchema,
  WorkflowRunActionSchema,
  WorkflowRunStatusSchema,
  ReadWorkflowCommandOutputSchema,
  WorkflowCommandArgvSchema,
} from "@shared/protocol.ts";
import { WORKFLOW_CHECK_SLOTS, WORKFLOW_COMMAND_INTERPRETERS, type WorkflowCheckSlot } from "@shared/workflow.ts";

const id = z.string().trim().min(1).max(500)
  .refine((value) => value !== "." && value !== "..", "An ID cannot be a dot path segment");

function runAction<A extends string, S extends z.ZodTypeAny>(action: A, parameters: S) {
  return z.object({ action: z.literal(action), runId: id, parameters }).strict();
}

function submissionAction<A extends string, S extends z.ZodTypeAny>(action: A, parameters: S) {
  return runAction(action, parameters).extend({ submissionId: id });
}

// Reuse the dashboard's body schemas, including its explicit acknowledgements and replay keys.
export const WorkflowActionRequestSchema = z.discriminatedUnion("action", [
  runAction("grant-rounds", GrantWorkflowRepairRoundsSchema.strict()),
  runAction("cancel-and-publish", CancelAndPublishSchema),
  runAction("cancel", CancelWorkflowRunSchema.strict()),
  runAction("retry", RetryWorkflowRunSchema.strict()),
  runAction("resubmit", ResubmitWorkflowSchema.strict()),
  runAction("restart-full", RestartFullWorkflowSchema.strict()),
  runAction("prepare-pr", WorkflowRunActionSchema.strict()),
  runAction("recheck-inspector", RecheckWorkflowInspectorSchema.strict()),
  runAction("set-nodes-disabled", SetWorkflowNodesDisabledSchema.strict()),
  runAction("set-persona-directive", SetWorkflowPersonaDirectiveSchema.strict()),
  runAction("remove-persona-directive", RemoveWorkflowPersonaDirectiveSchema.strict()),
  submissionAction("recover-evidence", RetryWorkflowEvidenceReadinessSchema),
  submissionAction("retry-evidence-readiness", RetryWorkflowEvidenceReadinessSchema),
  submissionAction("override-evidence-readiness", OverrideWorkflowEvidenceReadinessSchema),
  z.object({ action: z.literal("retry-delivery"), deliveryId: id, parameters: RetryWorkflowDeliverySchema.strict() }).strict(),
  z.object({ action: z.literal("resolve-delivery"), deliveryId: id, parameters: ResolveWorkflowDeliverySchema }).strict(),
  z.object({ action: z.literal("submit"), bindingId: id, parameters: SubmitWorkflowSchema.strict() }).strict(),
  z.object({ action: z.literal("reattach"), bindingId: id, parameters: ReattachWorkflowBindingSchema.strict() }).strict(),
  z.object({ action: z.literal("start-review"), sessionId: id, parameters: SubmitWorkflowSchema.strict() }).strict(),
]);

export const ListWorkflowRunsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().max(512).optional(),
  status: WorkflowRunStatusSchema.optional(),
  workflowId: z.string().min(1).max(200).optional(),
  session: z.string().min(1).max(200).optional(),
}).strict();

export const GetWorkflowRunSchema = z.object({ runId: id }).strict();
export const ReadWorkflowCommandOutputMcpSchema = ReadWorkflowCommandOutputSchema;
export const WorkflowMcpActionSchema = z.object({ request: WorkflowActionRequestSchema }).strict();

/**
 * The argv-run slots a session may configure. CodeRabbit is excluded because its repository
 * rules are typed review tuning rather than an argv, and the Library owns that editor.
 */
export const CONFIGURABLE_WORKFLOW_COMMAND_SLOTS = WORKFLOW_CHECK_SLOTS
  .filter((slot) => WORKFLOW_COMMAND_INTERPRETERS[slot] === "exit_code") as
  [Exclude<WorkflowCheckSlot, "coderabbit">, ...Exclude<WorkflowCheckSlot, "coderabbit">[]];

/**
 * Set the Command one slot runs for the repository of the caller's own workflow run.
 *
 * Names a run rather than a repository path on purpose: the daemon derives the repository from
 * the run's binding, so a session can only configure the checkout it is being reviewed in and
 * can never write the machine-wide default.
 */
export const ConfigureWorkflowCommandSchema = z.object({
  runId: id,
  slot: z.enum(CONFIGURABLE_WORKFLOW_COMMAND_SLOTS),
  command: WorkflowCommandArgvSchema,
}).strict();
export type ConfigureWorkflowCommand = z.infer<typeof ConfigureWorkflowCommandSchema>;

/** Only known dashboard endpoints, never a caller-supplied URL or arbitrary method. */
export function workflowActionPath(request: z.infer<typeof WorkflowActionRequestSchema>): string {
  if ("submissionId" in request) {
    const suffix = {
      "recover-evidence": "evidence-recovery",
      "retry-evidence-readiness": "evidence-readiness/retry",
      "override-evidence-readiness": "evidence-readiness/override",
    }[request.action];
    return `/api/workflow-runs/${encodeURIComponent(request.runId)}/submissions/${encodeURIComponent(request.submissionId)}/${suffix}`;
  }
  if ("deliveryId" in request) {
    return `/api/workflow-deliveries/${encodeURIComponent(request.deliveryId)}/${request.action === "retry-delivery" ? "retry" : "resolve"}`;
  }
  if ("bindingId" in request) {
    return `/api/workflow-bindings/${encodeURIComponent(request.bindingId)}/${request.action}`;
  }
  if ("sessionId" in request) {
    return `/api/sessions/${encodeURIComponent(request.sessionId)}/workflow-review`;
  }
  return `/api/workflow-runs/${encodeURIComponent(request.runId)}/${request.action}`;
}

/**
 * The largest serialized tool result a workflow MCP tool returns: the client's stdio buffer, less
 * room for the JSON-RPC envelope and newline. A larger frame would overflow the client's buffer
 * and break the connection, so `get_workflow_run` and `workflow_library` answer with a short
 * refusal instead. Shared so the MCP client and the daemon route measure against one budget.
 */
export const WORKFLOW_MCP_RESULT_MAX_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE - 64 * 1024;

/**
 * The `get_workflow_run` result when the run detail is too large for MCP.
 *
 * Keeps the daemon's `recoveryChoices` when the oversized body carries them: they are small and
 * bounded, and a stopped run with a big detail must not lose the thing the operator is asked
 * about. A body that is not JSON, or has no choices, yields the plain fallback and never throws.
 */
export function workflowRunTooLargeResult(body: string): string {
  let recoveryChoices: unknown;
  let attentionMoves: unknown;
  try {
    const parsed = JSON.parse(body) as { recoveryChoices?: unknown; attentionMoves?: unknown } | null;
    recoveryChoices = parsed?.recoveryChoices;
    attentionMoves = parsed?.attentionMoves;
  } catch { /* not JSON: no choices to keep */ }
  return JSON.stringify({
    code: "workflow_run_detail_too_large",
    error: "Workflow run detail is too large for MCP. Open this run in the Mission Control dashboard to inspect its details and recovery actions.",
    ...(recoveryChoices ? { recoveryChoices } : {}),
    ...(attentionMoves ? { attentionMoves } : {}),
  });
}
