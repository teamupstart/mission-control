// The workflow authoring rules that used to live only in `/api` route handlers, each as one
// standalone check (C6 in `docs/plans/mcp-workflow-authoring/phased-plan.md`). The manager write
// methods call them, so the Library routes and the library tool's direct writes reach the same
// rule, and an approval card, which never calls a manager write, calls the check itself. No
// other module restates one of these rules.
//
// Each check returns a refusal or null and writes nothing. A route maps a refusal back to the
// status and body it has always returned; the library tool maps it to its own error code.
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { kindsDefaultingToWorkflow, type HarnessLaunchedTaskKind } from "@shared/task.ts";
import type { PersonaRepositoryAccess } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getWorkflowPolicy } from "./config.ts";

/** Which task kinds' dispatch default names a workflow. */
export type KindDefaultsOf = (workflowId: string) => readonly HarnessLaunchedTaskKind[];

export interface KindDefaultRefusal {
  reason: "kind_default";
  /** The kinds whose dispatch default names the workflow, in task-kind order. */
  kinds: HarnessLaunchedTaskKind[];
}

export interface FlagDisabledRefusal {
  reason: "flag_disabled";
  flag: typeof PERSONA_REPOSITORY_ACCESS_FLAG_ID;
}

/** The dispatch defaults the daemon is configured with now, read on each call. */
export const configuredKindDefaults: KindDefaultsOf = (workflowId) =>
  kindsDefaultingToWorkflow(workflowId, getWorkflowPolicy().kindWorkflowDefaults);

/**
 * A workflow that is some task kind's dispatch default cannot be archived or deleted: new tasks
 * of that kind would launch against a workflow that is gone. The operator chooses another
 * default first.
 */
export function kindDefaultRule(workflowId: string, kindDefaults: KindDefaultsOf): KindDefaultRefusal | null {
  const kinds = [...kindDefaults(workflowId)];
  return kinds.length > 0 ? { reason: "kind_default", kinds } : null;
}

/**
 * Persona repository access is a preview. While its flag is off, a create may not ask for read
 * access, and the access setting may not be written at all. A create that leaves access out, or
 * asks for none, is not a repository-access write and passes.
 */
export function repositoryAccessRule(
  operation: "create" | "set",
  repositoryAccess: PersonaRepositoryAccess | undefined,
): FlagDisabledRefusal | null {
  if (operation === "create" && repositoryAccess !== "read") return null;
  return featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)
    ? null
    : { reason: "flag_disabled", flag: PERSONA_REPOSITORY_ACCESS_FLAG_ID };
}
