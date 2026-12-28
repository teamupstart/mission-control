import { RUN_STATUS_OUTCOMES } from "./run-status-reading.ts";
import { z } from "zod";
import { MAX_LABELS, MAX_TASK_DEPENDENCIES, MAX_TASK_EXTRA_REPOS, TASK_PRIORITIES } from "./task.ts";
import { AGENT_TYPES, TASK_KINDS } from "./types.ts";

/**
 * Wire contract of `POST /dispatch/run` and `GET /dispatch/runs/:taskId`, the routes behind
 * `mctl run`. The request carries only what the operator set: every absent field is resolved by
 * the daemon the way the dashboard's Dispatch form resolves it, so a default has one owner. The
 * answer names each resolved setting and says whether it came from a default, which is what the
 * CLI's summary marks. Browser safe: no `node:` imports. A later change only adds optional fields.
 */

export const RunRequestSchema = z.strictObject({
  /** The task's brief, as typed. */
  prompt: z.string().min(1),
  /** The repository root the task runs in. The CLI resolves a name or a working directory to it. */
  repo: z.string().min(1),
  kind: z.enum(TASK_KINDS).optional(),
  /** A published workflow's id, or null for no After work. Absent follows the kind's default. */
  workflowId: z.string().min(1).nullable().optional(),
  /** An agent by id or label, in any letter case and ignoring spaces and hyphens; the daemon resolves it. */
  agent: z.string().min(1).optional(),
  /** A catalog model of the agent that will run the task, by id or label, resolved the same way. */
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  /** Resolve and validate, create nothing. */
  dryRun: z.boolean().optional(),
  /** Save to the backlog instead of starting. */
  shelve: z.boolean().optional(),
  /** Ids of the tasks this one waits on. The CLI resolves a call sign, title or id to each. */
  dependsOn: z.array(z.string().min(1)).max(MAX_TASK_DEPENDENCIES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  /** Labels as typed; the daemon normalizes them the way the dashboard does. */
  labels: z.array(z.string()).max(MAX_LABELS).optional(),
  /** Repository roots attached beyond `repo`, in the order given. */
  attach: z.array(z.string().min(1)).max(MAX_TASK_EXTRA_REPOS).optional(),
  /** A Library Persona's id. */
  personaId: z.string().min(1).optional(),
  /** The task's call sign, checked the way the dashboard checks one. */
  callSign: z.string().min(1).optional(),
  /** Optional work stream (`"default"`, `null`, an open stream id `ws_...`, or an open stream name). */
  workStream: z.string().min(1).nullable().optional(),
  /**
   * The Claude Code home session that is asking. When present it must name a registered, live home
   * session, and the task is attributed to it, so its banner, notices and finished cards return there.
   * Absent keeps the task's origin as `mctl` with no session.
   */
  sessionId: z.string().min(1).optional(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

/** One resolved setting: its value, the words a person reads, and whether nobody chose it. */
const setting = <T extends z.ZodTypeAny>(value: T) =>
  z.object({ value, label: z.string().min(1), default: z.boolean() });

export const RunPlanSchema = z.object({
  kind: setting(z.string().min(1)),
  repo: z.object({ path: z.string().min(1), name: z.string().min(1) }),
  /** Present when Work streams is enabled: the resolved open stream or Default (`value: null`). */
  workStream: z.object({
    value: z.string().nullable(),
    label: z.string().min(1),
    color: z.string().nullable().optional(),
    default: z.boolean(),
  }).optional(),
  /** The workflow id, or null for None. */
  afterWork: setting(z.string().nullable()),
  provider: setting(z.enum(AGENT_TYPES)),
  /** The catalog id, or null when the harness decides. */
  model: setting(z.string().nullable()),
  effort: setting(z.string().nullable()),
  /** Repositories attached beyond the primary, in order; absent when none. */
  attached: z.array(z.object({ path: z.string().min(1), name: z.string().min(1) })).optional(),
  priority: z.object({ value: z.enum(TASK_PRIORITIES), label: z.string().min(1) }).optional(),
  labels: z.array(z.string()).optional(),
  persona: z.object({ id: z.string().min(1), label: z.string().min(1) }).optional(),
  callSign: z.string().min(1).optional(),
  /** The tasks this one is set to wait on, by the name a person knows them by. */
  dependsOn: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })).optional(),
});
export type RunPlan = z.infer<typeof RunPlanSchema>;

export const RunTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  callSign: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
});
export type RunTask = z.infer<typeof RunTaskSchema>;

/** What a run answers: the resolved settings, and the task unless it was a preview. */
export const RunAnswerSchema = z.object({
  preview: z.boolean(),
  plan: RunPlanSchema,
  task: RunTaskSchema.optional(),
  /** True when the task was saved to the backlog and nothing was started. */
  shelved: z.boolean().optional(),
  /** The tasks the new task still waits on. Present only when there are some. */
  waitingOn: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })).optional(),
});
export type RunAnswer = z.infer<typeof RunAnswerSchema>;

/**
 * Why a run was refused before anything was created. `invalid` is a request the operator can fix
 * by changing a flag (a model of another provider, an After work the kind does not offer, a kind
 * that is unavailable); `refused` is the daemon's policy (an untrusted repository) and exits as a
 * refused dispatch. `fix` names the screen that grants what a trust refusal asked for.
 */
export const RunRefusalSchema = z.object({
  error: z.string().min(1),
  code: z.enum(["invalid", "refused"]),
  fix: z.string().min(1).optional(),
});
export type RunRefusal = z.infer<typeof RunRefusalSchema>;

/** The launch phases a task passes before its session exists, in order. */
export const RUN_STEPS = ["prepare", "launch", "discover", "handover"] as const;
export type RunStep = (typeof RUN_STEPS)[number];

/** Where a run stands: still starting, confirmed running, already finished, or refused with the daemon's reason. */
export const RunStatusSchema = z.object({
  outcome: z.enum(RUN_STATUS_OUTCOMES),
  /** The task's status as the daemon holds it. */
  taskStatus: z.string().min(1),
  /** The launch step in progress; absent once the session is running or the task settled. */
  step: z.enum(RUN_STEPS).optional(),
  /** The daemon's reason, as it gave it, when the outcome is `refused`; for `starting`, why the status reads kept failing. */
  reason: z.string().min(1).optional(),
  task: RunTaskSchema,
});
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** The words for each launch step, as the spinner names it. */
export const RUN_STEP_LABELS: Readonly<Record<RunStep, string>> = {
  prepare: "preparing the worktree",
  launch: "starting the agent",
  discover: "waiting for the session",
  handover: "handing over the task",
};

/**
 * What `mctl run --json` prints, as one object: the task's ids and name, the resolved settings
 * with their default markers, and the outcome. `preview` is a `--dry-run`, which creates nothing.
 * A later change only adds fields.
 */
export const RUN_OUTCOMES = ["preview", "running", "finished", "starting", "refused", "saved", "waiting"] as const;
export const RunResultSchema = z.object({
  outcome: z.enum(RUN_OUTCOMES),
  /** The call sign, else the task's title; absent for a preview. */
  name: z.string().optional(),
  task: RunTaskSchema.optional(),
  /** Absent when the request was refused before the daemon resolved any setting. */
  plan: RunPlanSchema.optional(),
  /** The daemon's reason, as it gave it, when the outcome is `refused`. */
  reason: z.string().optional(),
  /** The launch step in progress when the outcome is `starting`. */
  step: z.enum(RUN_STEPS).optional(),
  /** The settings screen that clears a trust refusal. */
  fix: z.string().optional(),
  /** The tasks a `waiting` or `saved` task still waits on. */
  waitingOn: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })).optional(),
});
export type RunResult = z.infer<typeof RunResultSchema>;
