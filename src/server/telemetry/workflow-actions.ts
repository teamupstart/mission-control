import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { WorkflowStore } from "../workflows/store.ts";
import { workflowRunResumesItself } from "@shared/workflow.ts";
import type { WorkflowRun } from "@shared/workflow.ts";
import { WORKFLOW_ACTION_ROUTES, matchWorkflowAction, type WorkflowAction } from "@shared/workflow-actions.ts";
import type { PrimaryAction } from "@shared/telemetry-sources/primary-actions.ts";
import { resolveOperationContext, type TelemetryOperationContext } from "@shared/telemetry-ingress.ts";
import { ACTION_RESULT_EVENT, type ACTION_INTENTS, type ACTION_CAUSES } from "@shared/telemetry-sources/actions.ts";
import { captureTelemetry } from "./capture.ts";
import { observeWorkflowWrite, workflowWait } from "./workflows.ts";
import { openDb } from "../db.ts";
import { findSourceIdentity } from "./store.ts";
import { markUnknownGapPending } from "./retention.ts";
import { recordPrimaryAction } from "./experience.ts";

export function workflowActionCause(action: WorkflowAction, run: WorkflowRun | null, automaticResumption: boolean | null = null): {
  intent: typeof ACTION_INTENTS[number]; cause: typeof ACTION_CAUSES[number];
} {
  if (action === "workflow.cancel") return { intent: "termination", cause: "none" };
  if (!run) return { intent: "optional_steering", cause: "none" };
  const wait = workflowWait(run);
  const cause = wait === "human" ? "human_gate" : wait === "agent" ? "agent_wait" : wait === "external" ? "external_wait"
    : run.status === "blocked" ? "blocked" : wait === "unknown" ? "unknown" : "none";
  if (["workflow.directive", "workflow.remove_directive"].includes(action)
    || (action === "workflow.recheck" && run.status !== "blocked")) return { intent: "optional_steering", cause };
  if (action === "workflow.resubmit" && wait === "agent") return {
    intent: automaticResumption === null ? "unknown" : automaticResumption ? "recovery" : "required_decision", cause,
  };
  const recovery = cause !== "none" && cause !== "unknown";
  return { intent: recovery ? "recovery" : cause === "unknown" ? "unknown" : "optional_steering", cause };
}
export function recordWorkflowAction(input: {
  action: WorkflowAction; context: TelemetryOperationContext; operationId: string;
  outcome: "applied" | "refused" | "failed" | "pending"; startedAt: number; now: number;
  before: WorkflowRun | null; automaticResumption?: boolean | null; refs?: Record<string, string>;
}): void {
  // Revision 1 is the first unsuccessful result; revision 2 is successful completion.
  // Success supersedes that provisional outcome without counting a second logical action.
  // Durable identities outlive journal payloads and consent windows, so retries after either
  // restart or payload pruning cannot recount an operation or an applied intervention.
  try {
    const db = openDb();
    observeWorkflowWrite(db, (scope) => {
      const source = { kind: "mission.workflow.action", id: `${scope.profile}:${input.action}:${input.operationId}` };
      if (findSourceIdentity(db, { ...source, revision: 2 })) return;
      const provisional = findSourceIdentity(db, { ...source, revision: 1 });
      if (provisional && input.outcome !== "applied") return;
      const result = captureTelemetry({ event: ACTION_RESULT_EVENT, profiles: [scope.profile],
        source: { ...source, revision: input.outcome === "applied" ? 2 : 1 },
        actor: input.context.actor, refs: { ...input.refs, operation_id: input.operationId, ...(input.before ? { run_id: input.before.id } : {}) },
        facts: { feature: input.action.startsWith("persona.") ? "persona" : "workflow", action: input.action,
          outcome: input.outcome, observation: provisional ? "applied_update" : "initial", duration_ms: Math.max(0, input.now - input.startedAt),
          surface: input.context.surface, coverage: "owner_result", ...workflowActionCause(input.action, input.before, input.automaticResumption) }, now: input.now });
      if (result.kind === "refused") throw new Error("workflow action capture refused");
    });
  } catch { markUnknownGapPending(); }
}
const WORKFLOW_ACTION_IDS: ReadonlySet<string> = new Set(WORKFLOW_ACTION_ROUTES.map((route) => route[2]));

/**
 * One `workflow_library` write's action (C9 in `docs/plans/mcp-workflow-authoring/phased-plan.md`),
 * recorded by the library route itself because its one route carries every operation. The actor
 * is the daemon's own finding: the route verified the signed session credential before running
 * the write, so an agent on the MCP surface is known, not declared.
 *
 * A `workflow.*` or `persona.*` action goes through `recordWorkflowAction`, as the Library's route
 * of the same action does; a `library.action_*` one through `recordPrimaryAction`, as the
 * `/api/session-actions` routes' do. Observation never fails the write.
 */
export function recordWorkflowLibraryAction(input: {
  action: WorkflowAction | PrimaryAction;
  /**
   * `pending` for a carded request (Phase 4), keyed by its card's review id; the card's apply
   * records `applied` under the same id, which settles that one action rather than adding one.
   */
  outcome: "applied" | "refused" | "pending";
  operationId: string;
  startedAt: number;
  refs?: Record<string, string>;
}): void {
  const context: TelemetryOperationContext = {
    operationId: input.operationId,
    surface: "mcp",
    actor: { kind: "agent", origin: "mcp", basis: "owner" },
  };
  try {
    if (WORKFLOW_ACTION_IDS.has(input.action)) {
      recordWorkflowAction({ action: input.action as WorkflowAction, context, operationId: input.operationId,
        outcome: input.outcome, startedAt: input.startedAt, now: Date.now(), before: null, refs: input.refs });
      return;
    }
    recordPrimaryAction({ action: input.action as PrimaryAction, feature: "library", context,
      operationId: input.operationId, startedAt: input.startedAt, outcome: input.outcome });
  } catch { markUnknownGapPending(); }
}

/** Observe the route's authoritative result, without changing request, response or permissions. */
export function workflowActionTelemetry(store: () => WorkflowStore | null): MiddlewareHandler {
  return async (c, next) => {
    const match = matchWorkflowAction(c.req.method, c.req.path);
    if (!match) return next();
    const startedAt = Date.now();
    let before: WorkflowRun | null = null;
    let automaticResumption: boolean | null = null;
    const refs: Record<string, string> = {};
    try {
      const owner = store();
      if (match.subject) {
        if (match.owner === "workflow-runs") before = owner?.getRun(match.subject) ?? null;
        if (match.owner === "workflow-deliveries") {
          refs.delivery_id = match.subject;
          const delivery = owner?.getDelivery(match.subject);
          if (delivery) before = owner?.getRun(delivery.runId) ?? null;
        }
        if (match.owner === "workflow-bindings") {
          refs.binding_id = match.subject;
          before = owner?.activeRunForBinding(match.subject) ?? null;
        }
        if (match.owner === "workflows") refs.workflow_id = match.subject;
        if (match.owner === "personas") refs.persona_id = match.subject;
      }
      if (before && owner) {
        const binding = owner.getBinding(before.bindingId);
        const version = owner.getWorkflowVersionById(before.workflowVersionId);
        if (binding && version) automaticResumption = workflowRunResumesItself({
          deliveryMode: binding.deliveryMode, resumptionPolicy: version.resumptionPolicy,
        });
      }
    } catch { /* Observation cannot fail an operation. */ }
    const context = resolveOperationContext(c.req.raw.headers);
    let operationId = context.operationId;
    operationId ??= randomUUID();
    try { await next(); } finally {
      // The owner's request id survives browser retries even when each request carries a new
      // app context. Read only this bounded field, never retain the body or any rationale.
      try {
        if (c.req.header("content-type")?.includes("application/json")) {
          // oxlint-disable-next-line repository/parse-request-body -- Middleware reads a request ID after the route responds.
          const body: unknown = await c.req.json();
          if (body && typeof body === "object" && "requestId" in body
            && typeof body.requestId === "string" && body.requestId.length <= 200) operationId = body.requestId;
        }
      } catch { /* The route retains its normal malformed-body response. */ }
      recordWorkflowAction({ action: match.action, context, operationId: `${match.subject ?? "catalog"}:${operationId}`,
        before, automaticResumption, refs, startedAt, now: Date.now(), outcome: c.error || c.res.status >= 500 ? "failed" : c.res.ok ? "applied" : "refused" });
    }
  };
}
