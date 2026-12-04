import type { Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { DEFERRED_CRITERION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { sessionControlActor, sessionControlCallerRefusal } from "../session-control.ts";

import type { Registry } from "../registry.ts";
import type { TaskManager } from "../tasks.ts";
import type { WorkflowManager } from "./manager.ts";
import {
  approveDeferredProof, approveProofSchema, createDeferredCriterion, DeferredCriterionConflict,
  deferredCriteriaForTask, deferredCriterionForRun, moveCriterionSchema,
} from "./deferred-criterion.ts";

const operatorJson: MiddlewareHandler = async (c, next) => {
  if (!trustedLoopbackJsonRequest(c) || sessionControlActor(c.req.raw) || sessionControlCallerRefusal(c)) {
    return c.json({ error: "Only the operator can move a criterion or approve proof" }, 403);
  }
  return next();
};

export function registerDeferredCriterionRoutes(app: Hono, registry: Registry, tasks: TaskManager,
  workflows: () => WorkflowManager | null): void {
  const path = "/api/workflow-runs/:id/deferred-criterion";
  app.get(path, (c) => {
    const decision = deferredCriterionForRun(c.req.param("id"));
    return decision ? c.json({ decision }) : c.json({ error: "No deferred criterion for this run" }, 404);
  });
  app.get("/api/tasks/:id/deferred-criteria", (c) => c.json({ decisions: deferredCriteriaForTask(c.req.param("id")) }));
  app.post(path, operatorJson, requireFeature(DEFERRED_CRITERION_FLAG_ID), bodyLimit({ maxSize: 16_384 }), async (c) => {
    const parsed = await parseBody(c, moveCriterionSchema);
    if (!parsed.ok) return parsed.res;
    const runId = c.req.param("id");
    const manager = workflows();
    if (!manager) return c.json({ error: "Workflow run not found" }, 404);
    const detail = manager.run(runId);
    if (detail.kind !== "found") return c.json({ error: "Workflow run not found" }, 404);
    const { run, binding } = detail.detail;
    if (binding.state !== "active" || !binding.sessionId
        || !["waiting_for_session", "blocked", "waiting_for_evidence_readiness"].includes(run.status)) {
      return c.json({ error: "The implementation workflow must be attached and waiting before its criterion can move" }, 409);
    }
    const move = parsed.data;
    if (manager.store.deferredCriterionRefinementExhausted(runId)) {
      return c.json({ error: "The held submission has no evidence readiness refinements remaining" }, 409);
    }
    const criterion = run.criteria?.canonicalCriteria.find((item) => item.id === move.criterionId);
    const followUp = registry.getTask(move.followUpTaskId);
    const downstream = registry.getTask(move.downstreamTaskId);
    if (!criterion || !followUp || !downstream) return c.json({ error: "Select a frozen criterion and two existing tasks" }, 404);
    const implementation = registry.taskForSession(binding.sessionId, binding.sessionCwd);
    if (implementation?.id === followUp.id || implementation?.id === downstream.id
        || !tasks.canAddDeferredProofGate(downstream.id)) {
      return c.json({ error: "Select a separate follow-up and an idle downstream backlog task" }, 409);
    }
    if (tasks.deferredProofWouldCreateCycle(downstream, followUp.id)) {
      return c.json({ error: "The deployment proof gate would create a task dependency cycle" }, 409);
    }
    try {
      const decision = createDeferredCriterion({ runId, move, criterion, followUp, downstream });
      registry.refreshDeploymentProofs();
      return c.json({ decision }, 201);
    } catch (error) {
      if (!(error instanceof DeferredCriterionConflict)) throw error;
      return c.json({ error: error.message }, 409);
    }
  });
  app.post(`${path}/proof`, operatorJson, bodyLimit({ maxSize: 80_000 }), async (c) => {
    const parsed = await parseBody(c, approveProofSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const decision = approveDeferredProof(c.req.param("id"), parsed.data);
      registry.refreshDeploymentProofs();
      return c.json({ decision });
    } catch (error) {
      if (!(error instanceof DeferredCriterionConflict)) throw error;
      return c.json({ error: error.message }, 409);
    }
  });
}
