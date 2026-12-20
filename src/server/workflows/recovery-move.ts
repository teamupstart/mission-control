import type { Context } from "hono";
import type { RecoveryMoveName } from "@shared/workflow-recovery-moves.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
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

function recoveryOrigin(c: Context): RecoveryOrigin {
  if (c.env?.workflowOrigin) return c.env.workflowOrigin;
  if (c.req.header("x-mission-operation-actor") === "foreman") return { actor: "foreman", surface: "foreman" };
  const surface = c.req.header("x-mission-operation-surface");
  return { actor: "operator", surface: surface === "board" || surface === "session-tab" ? "session-tab"
    : surface === "inbox" || surface === "headless" ? surface : "runs" };
}

/** Attribute only a newly accepted mutation. Delivery and binding routes supply the affected run. */
export function recordRecoveryResult(
  c: Context, store: WorkflowStore, result: { ok: boolean; idempotent?: boolean },
  move: RecoveryMoveName, runId = c.req.param("id"),
): void {
  if (result.ok && !result.idempotent && runId) {
    recordRecoveryMove(store, runId, { ...recoveryOrigin(c), move });
  }
}

export function recordRecoveryMove(store: WorkflowStore, runId: string, move: RecoveryOrigin & { move: RecoveryMoveName }): void {
  if (featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) store.appendEvent(runId, "recovery_move", move);
}
