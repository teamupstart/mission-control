import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { workflowOwnerEngine } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { workflowEngineOfId } from "./router.ts";

/**
 * Whether a session starts with `submit_work`: every one while the preview is on, because any
 * session can be bound to a V2 workflow later, and always one whose task names such a workflow or
 * whose conversation (`noteKey`) already has one.
 */
export function sessionSubmitsWork(workflowId: string | null | undefined, noteKey?: string | null): boolean {
  return featureEnabled(WORKFLOWS_V2_FLAG_ID) || (Boolean(workflowId) && workflowEngineOfId(workflowId!) === "v2")
    || (Boolean(noteKey) && workflowOwnerEngine(noteKey!) === "v2");
}
