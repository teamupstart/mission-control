import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { kindAfterWork } from "@shared/after-work.ts";
import { CONDUCTOR_UNAVAILABLE_DETAIL } from "@shared/conductor-integration.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { effortPickerLevels, harnessUnavailableWhy } from "@shared/harness-capabilities.ts";
import {
  RunRequestSchema,
  type RunAnswer,
  type RunPlan,
  type RunRefusal,
  type RunRequest,
  type RunStatus,
  type RunStep,
  type RunTask,
} from "@shared/home-dispatch-run.ts";
import { HOME_DISPATCH_KINDS, UNAVAILABLE_WORKFLOW_LABEL } from "@shared/dispatch-options.ts";
import { dispatchPhase } from "@shared/session.ts";
import { modelLabel } from "@shared/model.ts";
import { DispatchSchema, type Dispatch } from "@shared/protocol.ts";
import { RESIDENT_TASK_REFUSAL, TASK_KIND_INFO, hasReviewableDiff, type KindWorkflowDefaults } from "@shared/task.ts";
import { AGENT_TYPES, DEFAULT_TASK_KIND, type AgentType, type Task, type TaskKind } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveDispatchEffort, resolveDispatchModel, resolveTaskAgent } from "../harnesses.ts";
import { conductorIntegrationEnabled } from "../pipelines/availability.ts";
import { parseBody } from "../http-body.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { stampTaskOrigin } from "./drafts.ts";
import { liveModelChoices, type ModelChoice } from "./catalog.ts";
import { repoNameOf } from "./inbox.ts";
import { defaultPlanStorage, publishedWorkflows } from "./options.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `POST /dispatch/run` and `GET /dispatch/runs/:taskId`: what `mctl run` calls. The request names
// only what the operator set. This file resolves every other setting the way the dashboard's
// Dispatch form does (the kind's agent, model and effort, and its After work), refuses what the
// form would refuse before anything is created, and then files the task through the same checks
// and creation the form uses, so a default has one owner and a refusal has one wording.

/** What the planner reads from the daemon, so a test can answer from fixtures and still run the real rules. */
export interface RunFacts {
  conductorEnabled: boolean;
  workflows: ReadonlyArray<{ id: string; name: string }>;
  configured: KindWorkflowDefaults;
  planStorage: "repository" | "local";
  /** The models each provider offers a dispatch now: the dashboard's catalog, discovered rows included. */
  modelChoices: (agent: AgentType) => readonly ModelChoice[];
  /** The agent a task of this kind runs on when none is named. */
  defaultAgent: (kind: TaskKind) => AgentType;
  /** The model that agent launches on by default for the kind, or null when the harness decides. */
  defaultModel: (agent: AgentType, kind: TaskKind) => string | null;
  defaultEffort: (agent: AgentType, kind: TaskKind, model: string | null) => string | null;
  /** Why an agent cannot be used on this machine, or null. */
  agentUnavailable: (agent: AgentType) => string | null;
}

export interface PlannedRun {
  plan: RunPlan;
  kind: TaskKind;
  agent: AgentType;
}

const invalid = (error: string): { ok: false; refusal: RunRefusal } => ({ ok: false, refusal: { error, code: "invalid" } });

/**
 * Resolves a request into the settings it will run with, or refuses it. Pure: it asks `facts`
 * and nothing else. A setting the request did not name takes the daemon's default and is marked
 * as one.
 */
export function planRun(request: RunRequest, facts: RunFacts): ({ ok: true } & PlannedRun) | { ok: false; refusal: RunRefusal } {
  const kind: TaskKind = request.kind ?? DEFAULT_TASK_KIND;
  if (kind === "resident") return invalid(RESIDENT_TASK_REFUSAL);
  if (!HOME_DISPATCH_KINDS.some((offered) => offered === kind)) {
    // Pipeline is the one kind that is both known and not started from here: say why, as the dashboard does.
    return invalid(!facts.conductorEnabled ? CONDUCTOR_UNAVAILABLE_DETAIL : `${TASK_KIND_INFO[kind].label} tasks are started from Dispatch in Mission Control`);
  }

  const agent = request.agent ?? facts.defaultAgent(kind);
  const agentLabel = AGENT_IDENTITY[agent].label;
  if (request.agent !== undefined) {
    const why = facts.agentUnavailable(agent);
    if (why) return invalid(why);
  }

  const models = facts.modelChoices(agent);
  if (request.model !== undefined && !models.some((choice) => choice.id === request.model)) {
    const elsewhere = AGENT_TYPES.find(
      (other) => other !== agent && facts.modelChoices(other).some((choice) => choice.id === request.model),
    );
    const why = elsewhere ? `is not a ${agentLabel} model` : `is not a model ${agentLabel} offers`;
    return invalid(`"${request.model}" ${why}. The choices are: ${models.map((choice) => choice.label).join(", ")}`);
  }
  const defaultModel = facts.defaultModel(agent, kind);
  const model = request.model ?? defaultModel;

  const levels = effortPickerLevels(agent, model) as readonly string[];
  if (request.effort !== undefined && !levels.includes(request.effort)) {
    return invalid(
      levels.length === 0
        ? "reasoning effort is not supported by this harness"
        : `"${request.effort}" is not an effort ${agentLabel} offers. The choices are: ${levels.join(", ")}`,
    );
  }
  const effort = request.effort ?? facts.defaultEffort(agent, kind, model);

  const applies = hasReviewableDiff(kind);
  const named = (id: string | null | undefined) => (id ? facts.workflows.find((workflow) => workflow.id === id)?.name : undefined);
  let afterWork: RunPlan["afterWork"];
  if (request.workflowId === undefined) {
    const id = kindAfterWork(kind, facts.configured, facts.planStorage);
    afterWork = { value: id, label: id ? (named(id) ?? UNAVAILABLE_WORKFLOW_LABEL) : applies ? "None" : "None (no diff)", default: true };
  } else if (request.workflowId === null) {
    afterWork = { value: null, label: "None", default: false };
  } else {
    // The form asks After work only of a kind with a diff, and offers the published workflows.
    if (!applies) return invalid(`After work does not apply to ${TASK_KIND_INFO[kind].label} tasks: they produce no diff to review`);
    const name = named(request.workflowId);
    if (name === undefined) return invalid(`no published workflow has the id ${request.workflowId}`);
    afterWork = { value: request.workflowId, label: name, default: false };
  }

  const plan: RunPlan = {
    kind: { value: kind, label: TASK_KIND_INFO[kind].label, default: request.kind === undefined },
    repo: { path: request.repo, name: repoNameOf(request.repo) ?? request.repo },
    afterWork,
    provider: { value: agent, label: agentLabel, default: request.agent === undefined },
    model: { value: model, label: modelLabel(model) ?? "harness default", default: request.model === undefined },
    effort: { value: effort, label: effort ?? "harness default", default: request.effort === undefined },
  };
  return { ok: true, plan, kind, agent };
}

/** The facts as the daemon holds them right now. */
export async function liveRunFacts(deps: HomeDispatchDeps): Promise<RunFacts> {
  const choices = await liveModelChoices(deps);
  return {
    modelChoices: (agent) => choices[agent],
    conductorEnabled: conductorIntegrationEnabled(),
    workflows: publishedWorkflows(deps),
    configured: getWorkflowPolicy().kindWorkflowDefaults,
    planStorage: defaultPlanStorage(),
    defaultAgent: (kind) => resolveTaskAgent(kind),
    defaultModel: (agent, kind) => resolveDispatchModel(agent, null, null, kind),
    defaultEffort: (agent, kind, model) => resolveDispatchEffort(agent, null, kind, model),
    agentUnavailable: (agent) => harnessUnavailableWhy(agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID)),
  };
}

type Refused = { ok: false; status: number; body: Record<string, unknown> };

/** The dashboard's own checks and task filing, handed in by `routes.ts` where they live. */
export interface RunSeams {
  check: (data: Dispatch) => Promise<({ ok: true } & { agent: AgentType; repoRoot: string }) | Refused>;
  create: (data: Dispatch) => Promise<{ ok: true; task: Task } | Refused>;
}

export function taskSummary(task: Task): RunTask {
  return {
    id: task.id,
    title: task.title,
    ...(task.callSign ? { callSign: task.callSign } : {}),
    ...(task.branch ? { branch: task.branch } : {}),
  };
}

/**
 * A refusal from the dashboard's checks, as `mctl run` reads it. One that names a settings grant
 * (`fix`) is the daemon's policy and a dispatch refused; the rest are a request the operator
 * can correct.
 */
function refusalOf(refused: Refused): RunRefusal {
  const error = typeof refused.body.error === "string" ? refused.body.error : "the dispatch was refused";
  const fix = typeof refused.body.fix === "string" ? refused.body.fix : undefined;
  return fix ? { error, code: "refused", fix } : { error, code: refused.status === 409 || refused.status === 503 ? "refused" : "invalid" };
}

export const runHandler = (deps: HomeDispatchDeps, seams: RunSeams): Handler => async (c) => {
  const parsed = await parseBody(c, RunRequestSchema);
  if (!parsed.ok) return parsed.res;
  const request = parsed.data;

  const planned = planRun(request, await liveRunFacts(deps));
  if (!planned.ok) return c.json(planned.refusal, 400);

  const data = DispatchSchema.safeParse({
    repoRoot: request.repo,
    intent: request.prompt,
    kind: planned.kind,
    // Only what the operator set: an absent agent, model, effort or After work is resolved at launch.
    ...(request.agent === undefined ? {} : { agent: request.agent }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    ...(request.workflowId === undefined ? {} : { workflowId: request.workflowId }),
  });
  if (!data.success) {
    return c.json({ error: data.error.issues.map((issue) => issue.message).join("; "), code: "invalid" } satisfies RunRefusal, 400);
  }

  // A preview runs the dashboard's checks alone. A real run goes straight to creation, which runs
  // the same checks once, so the repository and workflow policy are not prepared twice.
  if (request.dryRun) {
    const checked = await seams.check(data.data);
    if (!checked.ok) {
      const refusal = refusalOf(checked);
      return c.json(refusal, refusal.code === "invalid" ? 400 : 409);
    }
    return c.json({ preview: true, plan: planned.plan } satisfies RunAnswer);
  }

  const created = await seams.create(data.data);
  if (!created.ok) {
    const refusal = refusalOf(created);
    return c.json(refusal, refusal.code === "invalid" ? 400 : 409);
  }
  stampTaskOrigin(created.task.id, "mctl", null, null);
  return c.json({ preview: false, plan: planned.plan, task: taskSummary(created.task) } satisfies RunAnswer);
};

/**
 * Where a started task stands. Running means the task is bound to its session. A task that
 * failed or was cancelled, or went back to the backlog with a reason, was refused and says why in
 * the daemon's words. Anything else is still starting, at the launch step the task has reached.
 */
export function runStatus(task: Task): RunStatus {
  const base = { taskStatus: task.status, task: taskSummary(task) };
  if (task.status === "running" && task.sessionId) return { outcome: "running", ...base };
  if (task.status === "failed" || task.status === "cancelled" || (task.status === "backlog" && task.error)) {
    return { outcome: "refused", reason: task.error ?? `the task is ${task.status}`, ...base };
  }
  // A task that finished was launched: it is not a refusal, and a script must not submit it again.
  if (task.status === "done") return { outcome: "finished", ...base };
  const step: RunStep | undefined = task.status === "dispatching" ? dispatchPhase(task) : undefined;
  return { outcome: "starting", ...(step ? { step } : {}), ...base };
}

export const runStatusHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  const task = deps.registry.getTask(c.req.param("taskId") ?? "");
  if (!task) return c.json({ error: "no such task" }, 404);
  return c.json(runStatus(task));
};
