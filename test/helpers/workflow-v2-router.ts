import type { WorkflowEngineRouter } from "../../src/server/workflow-engines/index.ts";
import type { V2Fixture } from "./workflow-v2.ts";

// Both real engines behind the real router, as the daemon has them.

export async function routed(f: Pick<V2Fixture, "registry" | "workflows" | "v2">): Promise<{ router: WorkflowEngineRouter; v1: InstanceType<typeof import("../../src/server/workflows/manager.ts").WorkflowManager> }> {
  const { WorkflowManager } = await import("../../src/server/workflows/manager.ts");
  const { V1WorkflowEngineAdapter, WorkflowEngineRouter } = await import("../../src/server/workflow-engines/index.ts");
  const v1 = new WorkflowManager(f.registry, f.workflows);
  return { v1, router: new WorkflowEngineRouter(new V1WorkflowEngineAdapter(v1), f.v2, f.registry) };
}
