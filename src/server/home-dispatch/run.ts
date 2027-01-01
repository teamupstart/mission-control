import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { kindAfterWork } from "@shared/after-work.ts";
import { CONDUCTOR_UNAVAILABLE_DETAIL } from "@shared/conductor-integration.ts";
import { GEMINI_INTEGRATION_FLAG_ID, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";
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
import { matchNaturalName } from "@shared/natural-names.ts";
import { dispatchPhase } from "@shared/session.ts";
import { normalizeSpokenName, soundsLikeReason } from "@shared/voice-names.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import { DispatchSchema, type Dispatch } from "@shared/protocol.ts";
import {
  PRIORITY_LABELS,
  RESIDENT_TASK_REFUSAL,
  TASK_KIND_INFO,
  hasReviewableDiff,
  normalizeLabels,
  type BuiltinWorkflowDefaults,
  type KindWorkflowDefaults,
} from "@shared/task.ts";
import { AGENT_TYPES, DEFAULT_TASK_KIND, type AgentType, type Task, type TaskKind } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveWorkStreamSelector } from "../work-streams/store.ts";
import { resolveDispatchEffort, resolveDispatchModel, resolveTaskAgent } from "../harnesses.ts";
import { conductorIntegrationEnabled } from "../pipelines/availability.ts";
import { parseBody } from "../http-body.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy } from "../workflows/config.ts";
import { stampTaskOrigin } from "./drafts.ts";
import { requireHomeSession, type HomeSessionRow } from "./sessions.ts";
import { catalogModelLabel, liveModelChoices, type ModelChoice } from "./catalog.ts";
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
  builtinDefaults: BuiltinWorkflowDefaults;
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
  /** Whether this workflow's current version delivers Live, so a run of it needs Live delivery and a trusted repository. */
  workflowNeedsLive: (id: string) => boolean;
  /** The live Library Persona with this id, by name, or null. */
  persona: (id: string) => { name: string } | null;
  /** The name a person knows a task by (call sign, else title), or null when there is no such task. */
  taskName: (id: string) => string | null;
  /** The call signs of unfinished tasks, which a new task may not take. */
  callSignsInUse: () => readonly string[];
  /** Whether the Work streams preview flag is enabled right now. */
  workStreamsEnabled?: boolean;
  /** Resolve an explicit work stream selector (id, name, or "default"/null) against durable open streams. */
  resolveWorkStream?: (
    selector: string | null,
  ) =>
    | { ok: true; id: string | null; name: string; color: string | null }
    | { ok: false; code: "invalid" | "refused"; error: string };
}

export interface PlannedRun {
  plan: RunPlan;
  kind: TaskKind;
  agent: AgentType;
}

const invalid = (error: string): { ok: false; refusal: RunRefusal } => ({ ok: false, refusal: { error, code: "invalid" } });

/**
 * Why a task of this kind cannot be started from here, or null. The one check `planRun` and the
 * step launcher's choices share, so a kind is refused with one sentence on both routes and neither
 * depends on the other's request validation.
 */
export function kindRefusal(kind: TaskKind, conductorEnabled: boolean): string | null {
  if (kind === "resident") return RESIDENT_TASK_REFUSAL;
  if (HOME_DISPATCH_KINDS.some((offered) => offered === kind)) return null;
  // Pipeline is the one kind that is both known and not started from here: say why, as the dashboard does.
  return !conductorEnabled ? CONDUCTOR_UNAVAILABLE_DETAIL : `${TASK_KIND_INFO[kind].label} tasks are started from Dispatch in Mission Control`;
}

/** The settings a request names beyond the form's core ones, or the refusal the dashboard would give for them. */
function planExtras(request: RunRequest, facts: RunFacts): { ok: true; plan: Partial<RunPlan> } | { ok: false; refusal: RunRefusal } {
  const plan: Partial<RunPlan> = {};
  if (request.attach?.length) {
    plan.attached = request.attach.map((path) => ({ path, name: repoNameOf(path) ?? path }));
  }
  if (request.priority !== undefined) plan.priority = { value: request.priority, label: PRIORITY_LABELS[request.priority] };
  if (request.labels !== undefined) {
    const labels = normalizeLabels(request.labels);
    if (labels.length > 0) plan.labels = labels;
  }
  if (request.personaId !== undefined) {
    const persona = facts.persona(request.personaId);
    if (!persona) return invalid(`no Persona has the id ${request.personaId}`);
    plan.persona = { id: request.personaId, label: persona.name };
  }
  if (request.callSign !== undefined) {
    const said = normalizeSpokenName(request.callSign);
    const holder = facts.callSignsInUse().find((held) => normalizeSpokenName(held) === said);
    if (holder !== undefined) {
      const shown = request.callSign.trim().replace(/\s+/g, " ");
      return invalid(`the call sign “${shown}” is already in use. ${soundsLikeReason([holder])}`);
    }
    plan.callSign = request.callSign.trim().replace(/\s+/g, " ");
  }
  if (request.dependsOn?.length) {
    const named: Array<{ id: string; name: string }> = [];
    for (const id of request.dependsOn) {
      const name = facts.taskName(id);
      if (name === null) return invalid(`no task has the id ${id}`);
      named.push({ id, name });
    }
    plan.dependsOn = named;
  }
  return { ok: true, plan };
}

/**
 * Resolves a request into the settings it will run with, or refuses it. Pure: it asks `facts`
 * and nothing else. A setting the request did not name takes the daemon's default and is marked
 * as one.
 */
export function planRun(request: RunRequest, facts: RunFacts): ({ ok: true } & PlannedRun) | { ok: false; refusal: RunRefusal } {
  const kind: TaskKind = request.kind ?? DEFAULT_TASK_KIND;
  const ineligible = kindRefusal(kind, facts.conductorEnabled);
  if (ineligible) return invalid(ineligible);

  let agent: AgentType;
  if (request.agent === undefined) {
    agent = facts.defaultAgent(kind);
  } else {
    const named = matchNaturalName(request.agent, AGENT_TYPES, (id) => [id, AGENT_IDENTITY[id].label]);
    const listed = (ids: readonly AgentType[]) => ids.map((id) => AGENT_IDENTITY[id].label).join(", ");
    if (named.kind === "none") return invalid(`"${request.agent}" is not an agent. The choices are: ${listed(AGENT_TYPES)}`);
    if (named.kind === "many") return invalid(`"${request.agent}" names more than one agent. The choices are: ${listed(named.items)}`);
    agent = named.item;
    const why = facts.agentUnavailable(agent);
    if (why) return invalid(why);
  }
  const agentLabel = AGENT_IDENTITY[agent].label;

  const models = facts.modelChoices(agent);
  let requestedModel: string | undefined;
  if (request.model !== undefined) {
    const named = matchNaturalName(request.model, models, (choice) => [choice.id, choice.label]);
    if (named.kind === "many") {
      return invalid(`"${request.model}" names more than one ${agentLabel} model. The choices are: ${named.items.map((choice) => choice.label).join(", ")}`);
    }
    if (named.kind === "none") {
      const elsewhere = AGENT_TYPES.find(
        (other) => other !== agent && matchNaturalName(request.model!, facts.modelChoices(other), (choice) => [choice.id, choice.label]).kind !== "none",
      );
      const why = elsewhere ? `is not a ${agentLabel} model` : `is not a model ${agentLabel} offers`;
      return invalid(`"${request.model}" ${why}. The choices are: ${models.map((choice) => choice.label).join(", ")}`);
    }
    requestedModel = named.item.id;
  }
  const defaultModel = facts.defaultModel(agent, kind);
  const model = requestedModel ?? defaultModel;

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
    const id = kindAfterWork(kind, facts.configured, facts.builtinDefaults, facts.planStorage);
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

  const extras = planExtras(request, facts);
  if (!extras.ok) return extras;

  let workStreamPlan: RunPlan["workStream"];
  if (request.workStream !== undefined) {
    if (!facts.workStreamsEnabled) {
      return invalid("Work streams is disabled.");
    }
    if (!facts.resolveWorkStream) {
      return invalid("Work stream resolver is unavailable.");
    }
    const resolved = facts.resolveWorkStream(request.workStream);
    if (!resolved.ok) return { ok: false, refusal: { error: resolved.error, code: resolved.code } };
    workStreamPlan = {
      value: resolved.id,
      label: resolved.name,
      color: resolved.color,
      default: false,
    };
  } else if (facts.workStreamsEnabled) {
    workStreamPlan = {
      value: null,
      label: WORK_STREAM_DEFAULT_NAME,
      color: null,
      default: true,
    };
  }

  const plan: RunPlan = {
    ...extras.plan,
    kind: { value: kind, label: TASK_KIND_INFO[kind].label, default: request.kind === undefined },
    repo: { path: request.repo, name: repoNameOf(request.repo) ?? request.repo },
    ...(workStreamPlan ? { workStream: workStreamPlan } : {}),
    afterWork,
    provider: { value: agent, label: agentLabel, default: request.agent === undefined },
    model: { value: model, label: catalogModelLabel(model, models) ?? "harness default", default: request.model === undefined },
    effort: { value: effort, label: effort ?? "harness default", default: request.effort === undefined },
  };
  return { ok: true, plan, kind, agent };
}

/** The facts as the daemon holds them right now. */
export async function liveRunFacts(deps: HomeDispatchDeps): Promise<RunFacts> {
  const choices = await liveModelChoices(deps);
  const workStreamsEnabled = featureEnabled(WORK_STREAMS_FLAG_ID);
  if (workStreamsEnabled) deps.workStreams?.ensureReady();
  return {
    modelChoices: (agent) => choices[agent],
    conductorEnabled: conductorIntegrationEnabled(),
    workflows: publishedWorkflows(deps),
    configured: getWorkflowPolicy().kindWorkflowDefaults,
    builtinDefaults: builtinWorkflowDefaults(),
    planStorage: defaultPlanStorage(),
    defaultAgent: (kind) => resolveTaskAgent(kind),
    defaultModel: (agent, kind) => resolveDispatchModel(agent, null, null, kind),
    defaultEffort: (agent, kind, model) => resolveDispatchEffort(agent, null, kind, model),
    agentUnavailable: (agent) => harnessUnavailableWhy(agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID)),
    workflowNeedsLive: (id) => Boolean(deps.workflowRouter?.facts(id)?.needsLiveDelivery),
    persona: (id) => deps.personas?.list().find((persona) => persona.id === id) ?? null,
    taskName: (id) => {
      const task = deps.registry.getTask(id);
      return task ? (task.callSign ?? task.title) : null;
    },
    callSignsInUse: () =>
      deps.registry.listTasks().flatMap((task) => (task.callSign && !isTerminalTask(task.status) ? [task.callSign] : [])),
    workStreamsEnabled,
    resolveWorkStream: (selector) => {
      const resolved = resolveWorkStreamSelector(selector, { allowArchived: false });
      if (!resolved.ok) return resolved;
      return { ok: true, id: resolved.id, name: resolved.name, color: resolved.colorLabel };
    },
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

/** The one sentence for a session that cannot be the origin of a run. The CLI adds "Nothing was created". */
export const UNKNOWN_CALLING_SESSION = "the calling session is not a live Mission Control home session";

/**
 * The registered home session that is asking, else null: unregistered, or a worker.
 * Liveness is deliberately not checked. The registry does not bind every terminal session to its
 * Claude session id, so "known to the registry" cannot tell a live session from an undiscovered
 * one, and the launcher re-registers immediately before it files a run.
 */
function callingSession(deps: HomeDispatchDeps, sessionId: string): HomeSessionRow | null {
  const home = requireHomeSession(deps, sessionId);
  return home.ok ? home.session : null;
}

/**
 * The dashboard's dispatch for a planned run. Only what the operator set is passed on (an absent
 * agent, model, effort or After work is resolved at launch), using the planner's resolved names so
 * a natural name reaches the checks as the id it means. Shared by `POST /dispatch/run` and `run_task`.
 */
export function dispatchFromPlan(request: RunRequest, planned: PlannedRun) {
  return DispatchSchema.safeParse({
    repoRoot: request.repo,
    intent: request.prompt,
    kind: planned.kind,
    ...(request.agent === undefined ? {} : { agent: planned.agent }),
    ...(request.model === undefined || planned.plan.model.value === null ? {} : { model: planned.plan.model.value }),
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    ...(request.workflowId === undefined ? {} : { workflowId: request.workflowId }),
    ...(request.shelve ? { backlog: true } : {}),
    ...(request.dependsOn?.length ? { dependencies: request.dependsOn.map((taskId) => ({ type: "task" as const, taskId })) } : {}),
    ...(request.priority === undefined ? {} : { priority: request.priority }),
    ...(request.labels === undefined ? {} : { labels: request.labels }),
    ...(request.attach?.length ? { extraRepoRoots: [...request.attach] } : {}),
    ...(request.personaId === undefined ? {} : { personaId: request.personaId }),
    ...(request.callSign === undefined ? {} : { callSign: request.callSign }),
    ...(request.workStream === undefined || !planned.plan.workStream ? {} : { workStreamId: planned.plan.workStream.value }),
  });
}

/** What a new task still waits on, as the daemon holds it: an unmet dependency made it a waiting backlog task. */
export function waitingOnOf(deps: HomeDispatchDeps, task: Task): Array<{ id: string; name: string }> {
  return task.dependencies
    .filter((edge) => edge.satisfiedAt === null)
    .map((edge) => ({
      id: edge.type === "task" ? edge.taskId : edge.type === "session" ? edge.sessionId : edge.title,
      name: (edge.type === "task" ? deps.registry.getTask(edge.taskId)?.callSign : undefined) ?? edge.title,
    }));
}

export const runHandler = (deps: HomeDispatchDeps, seams: RunSeams): Handler => async (c) => {
  const parsed = await parseBody(c, RunRequestSchema);
  if (!parsed.ok) return parsed.res;
  const request = parsed.data;

  // Before anything is resolved or created: a run that names a session must name a registered home session.
  let caller: HomeSessionRow | null = null;
  if (request.sessionId !== undefined) {
    caller = callingSession(deps, request.sessionId);
    if (!caller) return c.json({ error: UNKNOWN_CALLING_SESSION, code: "invalid" } satisfies RunRefusal, 400);
  }

  const planned = planRun(request, await liveRunFacts(deps));
  if (!planned.ok) return c.json(planned.refusal, 400);

  const data = dispatchFromPlan(request, planned);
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
  if (caller) stampTaskOrigin(created.task.id, "home-session", caller.repoRoot, caller.sessionId);
  else stampTaskOrigin(created.task.id, "mctl", null, null);
  const live = deps.registry.getTask(created.task.id) ?? created.task;
  const waitingOn = waitingOnOf(deps, live);
  return c.json({
    preview: false,
    plan: planned.plan,
    task: taskSummary(live),
    ...(request.shelve ? { shelved: true } : {}),
    ...(waitingOn.length > 0 ? { waitingOn } : {}),
  } satisfies RunAnswer);
};

/**
 * Where a started task stands. Running means the task is bound to its session. A task that
 * failed or was cancelled, or went back to the backlog with a reason, was refused and says why in
 * the daemon's words. One that already finished after reaching a session counts as launched. Anything else is still starting, at the launch step the task has reached.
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
