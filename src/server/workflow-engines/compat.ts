import { WorkflowEngineRouter, type WorkflowRouterRegistry } from "./router.ts";
import { createV1WorkflowEngineAdapter } from "./v1-adapter.ts";

/** Wrap a concrete V1 manager in a `WorkflowEngineRouter`. */
export function wrapWorkflowManager(
  manager: Parameters<typeof createV1WorkflowEngineAdapter>[0],
  registry: WorkflowRouterRegistry,
): WorkflowEngineRouter {
  return new WorkflowEngineRouter(createV1WorkflowEngineAdapter(manager), null, registry);
}
