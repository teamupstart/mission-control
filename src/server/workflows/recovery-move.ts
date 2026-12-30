import type { Context, Hono, MiddlewareHandler } from "hono";
import { recoveryRoutes, type RecoveryAction } from "@shared/workflow-actions.ts";
import type { RecoveryMoveName } from "@shared/workflow-recovery-moves.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { WorkflowJson } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { Registry } from "../registry.ts";
import type { WorkflowStore } from "./store.ts";

export type RecoveryOrigin = {
  actor: "operator" | "foreman" | `session:${string}` | `resident:${string}`;
  surface: "runs" | "session-tab" | "inbox" | "headless" | "mcp" | "foreman";
};

/** Only the signed in-process proxy supplies a session identity. */
export function mcpRecoveryOrigin(registry: Registry, caller: string): RecoveryOrigin {
  const session = registry.getSession(caller);
  const taskId = session && registry.taskForSession(caller, session.cwd)?.id;
  const resident = taskId && registry.listResidentRuns().find(run => run.taskId === taskId);
  const name = resident && (registry.getResidentProfile(resident.profileId)?.name ?? session?.name);
  return { actor: name ? `resident:${name}` : `session:${caller}`, surface: "mcp" };
}

export function workflowAuthorization(c: Context): (() => boolean) | undefined {
  return c.env?.workflowAuthorized;
}

export function reattachmentOrigin(c: Context, dashboard: boolean): { surface: string; actor?: string } {
  return c.env?.workflowOrigin ?? { surface: dashboard ? "dashboard" : "API" };
}

function recoveryOrigin(c: Context): RecoveryOrigin {
  if (c.env?.workflowOrigin) return c.env.workflowOrigin;
  if (c.req.header("x-mission-operation-actor") === "foreman") return { actor: "foreman", surface: "foreman" };
  const surface = c.req.header("x-mission-operation-surface");
  return { actor: "operator", surface: surface === "board" || surface === "session-tab" ? "session-tab"
    : surface === "inbox" || surface === "headless" ? surface : "runs" };
}

export type RecoveryMoveRecorder =
  | Pick<WorkflowStore, "appendEvent">
  | { recordRecoveryMove(runId: string, move: WorkflowJson): void };

type RecoveryResponse = {
  store: RecoveryMoveRecorder;
  result: { ok: boolean; idempotent?: boolean };
  response: Response;
};

type RecoveryTarget<A extends RecoveryAction> =
  A extends "submit" | "resolve-delivery" | "inbox-message" ? { runId: string; move: RecoveryMoveName }
  : A extends "resubmit" ? { move: RecoveryMoveName }
  : A extends "retry-delivery" ? { runId: string }
  : object;

/** The action that selects the route also names its event. Only routes with a different
 * subject or a choice of moves need to return those facts with the mutation. */
export function postRecovery<A extends RecoveryAction>(
  app: Hono, action: A,
  handle: (c: Context) => Promise<Response | (RecoveryResponse & RecoveryTarget<A>)>,
  limit?: MiddlewareHandler,
): void {
  const route = recoveryRoutes[action];
  const handler = async (c: Context) => {
    if (route.preview && !featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) {
      return c.json({ code: "feature_disabled", error: "Workflow attention is disabled." }, 409);
    }
    const outcome = await handle(c);
    if (outcome instanceof Response) return outcome;
    const { store, result, response } = outcome;
    if (result.ok && !result.idempotent) {
      const runId = "runId" in outcome ? outcome.runId : c.req.param("id");
      const move = "move" in outcome ? outcome.move : action;
      if (runId) recordRecoveryMove(store, runId, { ...recoveryOrigin(c), move: move as RecoveryMoveName });
    }
    return response;
  };
  if (limit) app.post(route.path, limit, handler);
  else app.post(route.path, handler);
}

export function recordRecoveryMove(
  store: RecoveryMoveRecorder,
  runId: string,
  move: RecoveryOrigin & { move: RecoveryMoveName },
): void {
  if (!featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) return;
  if ("recordRecoveryMove" in store) {
    store.recordRecoveryMove(runId, move);
  } else {
    store.appendEvent(runId, "recovery_move", move);
  }
}
