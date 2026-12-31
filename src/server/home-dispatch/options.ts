import type { Handler } from "hono";
import { buildDispatchQuestions } from "@shared/dispatch-options.ts";
import { HomeDispatchOptionsRequestSchema, type HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import { workflowEngineOf, type WorkflowEngine } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { newPlanPolicy, PlanStoreError } from "../plans/store.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy } from "../workflows/config.ts";
import { resolveTaskAgent } from "../harnesses.ts";
import { runnableLauncherAgents } from "./launch-choices.ts";
import { requireHomeSession } from "./sessions.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// Owner: P5. `POST /dispatch/dispatch-options` returns the dialog questions (spec 7.5). The
// pages come from `buildDispatchQuestions` in `src/shared/dispatch-options.ts`, a browser-safe
// module the mod can import later, so the daemon only gathers what the pages depend on.

/**
 * Every active published Workflow. A V2 one is offered while its preview is on, and says V2 in its
 * name. One that you made a kind's After work keeps its name with the preview off, because tasks
 * go on using it.
 */
export function publishedWorkflows(deps: HomeDispatchDeps): Array<{ id: string; name: string; engine: WorkflowEngine }> {
  const v2 = featureEnabled(WORKFLOWS_V2_FLAG_ID);
  const chosen = new Set(Object.values(getWorkflowPolicy().kindWorkflowDefaults));
  return (deps.workflows?.list() ?? [])
    .filter((workflow) => workflow.archivedAt === null && workflow.currentVersionId !== null
      && (v2 || workflowEngineOf(workflow) !== "v2" || chosen.has(workflow.id)))
    .map((workflow) => ({ id: workflow.id, name: workflowDisplayName(workflow), engine: workflowEngineOf(workflow) }));
}

/** The workspace repositories, or none when the scan cannot run: the Repo page is then simply absent. */
async function workspaceRepos(): Promise<string[]> {
  try {
    return await listRepos();
  } catch {
    return [];
  }
}

/** Where a new plan would be stored. A skills config the store refuses leaves the repository default. */
export function defaultPlanStorage(): "repository" | "local" {
  try {
    return newPlanPolicy(undefined).storage;
  } catch (error) {
    if (error instanceof PlanStoreError) return "repository";
    throw error;
  }
}

export const dispatchOptionsHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchOptionsRequestSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const home = requireHomeSession(deps, body.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);

  const inRepository = (await resolveRepoRoot(body.cwd)) !== null;
  const response: HomeDispatchOptionsResponse = {
    questions: buildDispatchQuestions({
      entry: body.entry,
      kind: body.kind,
      brief: body.brief,
      inRepository,
      workspaceRepos: inRepository ? [] : await workspaceRepos(),
      workflows: publishedWorkflows(deps),
      configured: getWorkflowPolicy().kindWorkflowDefaults,
      builtinDefaults: builtinWorkflowDefaults(),
      planStorage: defaultPlanStorage(),
    }),
    // The chip's Agent and Model slots need the kind, which a dialog's first page does not have yet.
    ...(body.kind === undefined ? {} : { agents: await runnableLauncherAgents(body.kind), kindAgent: resolveTaskAgent(body.kind) }),
  };
  return c.json(response);
};
