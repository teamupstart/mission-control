import type { Hono } from "hono";
import type { WorkflowManager } from "../workflows/manager.ts";
import { compareEngines } from "./comparison.ts";
import { copyToV2 } from "./copy-to-v2.ts";

/** The Library's and Settings' routes that need both engines. Mount them before `/api/workflows/:id`. */
export function registerWorkflowEngineRoutes(app: Hono, workflowManager: () => WorkflowManager | null): void {
  app.get("/api/workflows/engines", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    return c.json(compareEngines((versionId) => manager.store.getWorkflowVersionById(versionId)));
  });
  app.post("/api/workflows/:id/copy-to-v2", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const copied = copyToV2(manager, c.req.param("id"));
    return copied.ok
      ? c.json(copied.value, copied.value.builtin ? 200 : 201)
      : c.json({ error: copied.error, code: copied.code }, copied.status);
  });
}
