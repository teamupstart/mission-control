import type { Handler } from "hono";
import { buildDispatchQuestions, type DispatchHarnessFacts } from "@shared/dispatch-options.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { harnessAvailable } from "@shared/harness-capabilities.ts";
import { HOME_DISPATCH_AGENTS, HomeDispatchOptionsRequestSchema, type HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import { launchModelFor } from "@shared/kind-defaults.ts";
import { MODEL_CATALOG } from "@shared/model.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getHarnessesConfig, resolveTaskAgent } from "../harnesses.ts";
import { parseBody } from "../http-body.ts";
import { newPlanPolicy, PlanStoreError } from "../plans/store.ts";
import { listRepos, resolveRepoRoot } from "../repos.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { requireHomeSession } from "./sessions.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// Owner: P5. `POST /dispatch/dispatch-options` returns the dialog questions (spec 7.5). The
// pages come from `buildDispatchQuestions` in `src/shared/dispatch-options.ts`, a browser-safe
// module the mod can import later, so the daemon only gathers what the pages depend on.

/** Every active published Workflow, as the dashboard's After work picker lists them. */
export function publishedWorkflows(deps: HomeDispatchDeps): Array<{ id: string; name: string }> {
  return (deps.workflows?.list() ?? [])
    .filter((workflow) => workflow.archivedAt === null && workflow.currentVersionId !== null)
    .map((workflow) => ({ id: workflow.id, name: workflow.name }));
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

/**
 * The agents a home session may hand a `kind` task to: the kind's configured agent first, then
 * `HOME_DISPATCH_AGENTS`, keeping only those that can run now. The configured agent leads even when
 * it is neither, so the default the launcher shows is the one a task with no pin runs on. The
 * options pages and the draft routes both ask this, so what is offered is what is accepted.
 */
export function offeredAgents(kind: TaskKind): AgentType[] {
  const geminiEnabled = featureEnabled(GEMINI_INTEGRATION_FLAG_ID);
  const ordered = [resolveTaskAgent(kind), ...HOME_DISPATCH_AGENTS];
  return [...new Set(ordered)].filter((agent) => harnessAvailable(agent, geminiEnabled));
}

/** The refusal for an agent `offeredAgents` does not list, or null. */
export function agentRefusal(kind: TaskKind, agent: AgentType | undefined): string | null {
  if (agent === undefined) return null;
  const offered = offeredAgents(kind);
  if (offered.includes(agent)) return null;
  return `${agent} cannot run a ${kind} task from a session; choose one of ${offered.join(", ")}`;
}

/**
 * What the Agent and Model pages need. The models are the dashboard's catalog for that agent, or the
 * shipped list when the catalog service is not running; the default is named by the same ladder a
 * launch resolves (`launchModelFor`), so the page never guesses at it.
 */
async function harnessFacts(deps: HomeDispatchDeps, kind: TaskKind, requested: AgentType | undefined): Promise<DispatchHarnessFacts> {
  const defaultAgent = resolveTaskAgent(kind);
  const agent = requested ?? defaultAgent;
  // The listed agent's catalog alone: probing every harness made each chip wait on all of them.
  const live = deps.modelCatalogs ? await deps.modelCatalogs.getCatalog(agent).catch(() => null) : null;
  const choices = live?.choices ?? MODEL_CATALOG[agent];
  return {
    agents: offeredAgents(kind),
    defaultAgent,
    agent,
    models: choices.map((choice) => ({ id: choice.id, label: choice.label })),
    defaultModel: launchModelFor(getHarnessesConfig(), agent, kind, null, null),
  };
}

export const dispatchOptionsHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchOptionsRequestSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  const home = requireHomeSession(deps, body.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);

  if (body.kind !== undefined) {
    const refused = agentRefusal(body.kind, body.agent);
    if (refused) return c.json({ error: refused }, 400);
  }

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
      planStorage: defaultPlanStorage(),
      ...(body.kind === undefined ? {} : { harness: await harnessFacts(deps, body.kind, body.agent) }),
    }),
  };
  return c.json(response);
};
