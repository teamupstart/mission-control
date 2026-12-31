import type { AttentionRequest } from "./workflow-recovery-moves.ts";

export type RecoveryAction = AttentionRequest["action"] | "cancel" | "restart-full";

/** Dashboard registration and in-process proxies share the action and its route. */
type RecoveryRoute = { path: string; receipt?: "handoff"; preview?: boolean };
export const recoveryRoutes: Record<RecoveryAction, RecoveryRoute> = {
  "grant-rounds": { path: "/api/workflow-runs/:id/grant-rounds" },
  "cancel-and-publish": { path: "/api/workflow-runs/:id/cancel-and-publish", receipt: "handoff", preview: true },
  cancel: { path: "/api/workflow-runs/:id/cancel" },
  retry: { path: "/api/workflow-runs/:id/retry" },
  resubmit: { path: "/api/workflow-runs/:id/resubmit" },
  "restart-full": { path: "/api/workflow-runs/:id/restart-full" },
  "prepare-pr": { path: "/api/workflow-runs/:id/prepare-pr" },
  "recheck-inspector": { path: "/api/workflow-runs/:id/recheck-inspector" },
  "skip-stage": { path: "/api/workflow-runs/:id/skip-stage" },
  "set-nodes-disabled": { path: "/api/workflow-runs/:id/set-nodes-disabled" },
  "recover-evidence": { path: "/api/workflow-runs/:id/submissions/:submissionId/evidence-recovery" },
  "retry-evidence-readiness": { path: "/api/workflow-runs/:id/submissions/:submissionId/evidence-readiness/retry" },
  "override-evidence-readiness": { path: "/api/workflow-runs/:id/submissions/:submissionId/evidence-readiness/override" },
  "retry-delivery": { path: "/api/workflow-deliveries/:id/retry" },
  "resolve-delivery": { path: "/api/workflow-deliveries/:id/resolve" },
  submit: { path: "/api/workflow-bindings/:id/submit" },
  "inbox-message": { path: "/api/sessions/:id/inbox-message" },
};

export function recoveryRoute(action: string): RecoveryRoute | undefined {
  return Object.hasOwn(recoveryRoutes, action) ? recoveryRoutes[action as RecoveryAction] : undefined;
}

/** The Phase 4 action manifest. Paths select owners; paths never enter telemetry. */
export const WORKFLOW_ACTION_ROUTES = [
  ["POST", "/api/personas", "persona.create"],
  ["POST", "/api/personas/import", "persona.import"],
  ["POST", "/api/personas/:id/reimport", "persona.reimport"],
  ["PATCH", "/api/personas/:id/repository-access", "persona.edit"],
  ["PATCH", "/api/personas/:id", "persona.edit"],
  ["DELETE", "/api/personas/:id", "persona.archive"],
  ["POST", "/api/workflows", "workflow.create"],
  ["PUT", "/api/workflows/config", "workflow.configure"],
  ["PATCH", "/api/workflows/config", "workflow.configure"],
  ["PUT", "/api/workflow-commands/:id", "workflow.command"],
  ["PATCH", "/api/workflows/:id", "workflow.edit"],
  ["DELETE", "/api/workflows/:id", "workflow.archive"],
  ["POST", "/api/workflows/:id/unarchive", "workflow.unarchive"],
  ["POST", "/api/workflows/:id/delete", "workflow.delete"],
  ["POST", "/api/workflows/:id/publish", "workflow.publish"],
  ["POST", "/api/workflows/:id/copy-to-v2", "workflow.create"],
  ["PUT", "/api/workflows/:id/round-limit", "workflow.round_limit"],
  ["POST", "/api/workflow-bindings", "workflow.bind"],
  ["PATCH", "/api/workflow-bindings/:id", "workflow.binding.edit"],
  ["DELETE", "/api/workflow-bindings/:id", "workflow.unbind"],
  ["POST", recoveryRoutes["submit"].path, "workflow.submit"],
  ["POST", "/api/workflow-bindings/:id/reattach", "workflow.reattach"],
  ["POST", recoveryRoutes["resubmit"].path, "workflow.resubmit"],
  ["POST", recoveryRoutes["retry"].path, "workflow.retry"],
  ["POST", recoveryRoutes["cancel-and-publish"].path, "workflow.cancel"],
  ["POST", recoveryRoutes["cancel"].path, "workflow.cancel"],
  ["POST", recoveryRoutes["grant-rounds"].path, "workflow.grant_rounds"],
  ["POST", recoveryRoutes["prepare-pr"].path, "workflow.prepare_pr"],
  ["POST", recoveryRoutes["recheck-inspector"].path, "workflow.recheck"],
  ["POST", recoveryRoutes["skip-stage"].path, "workflow.toggle_nodes"],
  ["POST", recoveryRoutes["set-nodes-disabled"].path, "workflow.toggle_nodes"],
  ["POST", "/api/workflow-runs/:id/set-persona-directive", "workflow.directive"],
  ["POST", "/api/workflow-runs/:id/remove-persona-directive", "workflow.remove_directive"],
  ["POST", recoveryRoutes["restart-full"].path, "workflow.restart"],
  ["POST", recoveryRoutes["recover-evidence"].path, "workflow.evidence_recovery"],
  ["POST", recoveryRoutes["retry-evidence-readiness"].path, "workflow.readiness_retry"],
  ["POST", recoveryRoutes["override-evidence-readiness"].path, "workflow.readiness_override"],
  ["POST", recoveryRoutes["retry-delivery"].path, "workflow.delivery_retry"],
  ["POST", recoveryRoutes["resolve-delivery"].path, "workflow.delivery_resolve"],
] as const;
export type WorkflowAction = typeof WORKFLOW_ACTION_ROUTES[number][2];
const matchers = WORKFLOW_ACTION_ROUTES.map(([method, path, action]) => ({ method, path, action,
  pattern: new RegExp(`^${path.replace(/:[A-Za-z]+/g, "([^/]+)")}$`) }));
export function matchWorkflowAction(method: string, path: string) {
  for (const entry of matchers) {
    if (method !== entry.method) continue;
    const match = entry.pattern.exec(path);
    if (match) return { action: entry.action, subject: match[1] ?? null,
      owner: entry.path.split("/")[2] ?? "" };
  }
  return null;
}
