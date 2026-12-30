import { z } from "zod";
import { RunAnswerSchema, RunPlanSchema, RunRequestSchema } from "./home-dispatch-run.ts";
import { MAX_LABELS, MAX_TASK_DEPENDENCIES, MAX_TASK_EXTRA_REPOS, TASK_PRIORITIES } from "./task.ts";
import { AGENT_TYPES, TASK_KINDS } from "./types.ts";

/**
 * Wire contract of `POST /dispatch/run-task`, behind the operator MCP tool `run_task`: free text
 * to a Mission Control task, started directly. It rides `POST /dispatch/run`'s planner and
 * dashboard checks, so every default and refusal has one owner; this adds the caller's working
 * directory (the MCP server has no registered home session), the repository default, the trust
 * grant, and an optional preview. Browser safe. A later change only adds optional fields.
 */

export const RunTaskRequestSchema = RunRequestSchema.omit({ repo: true, sessionId: true }).extend({
  /** The calling session's working directory: the repository default, and where nearby repositories are listed. */
  cwd: z.string().min(1),
  /** The repository root or name. Absent means the repository containing `cwd`. */
  repo: z.string().min(1).optional(),
  /** Absent or `null` is the harness default. */
  model: z.string().min(1).nullable().optional(),
  effort: z.string().min(1).nullable().optional(),
  /** Trust the repository for workflows before starting, only after the operator said yes. */
  trustRepo: z.boolean().optional(),
  /** The calling harness session's id and this call's tool-use id, which the MCP server adds to find what the operator typed. */
  sessionId: z.string().min(1).optional(),
  toolUseId: z.string().min(1).optional(),
});
export type RunTaskRequest = z.infer<typeof RunTaskRequestSchema>;

/** The names of what Mission Control adds to a task at launch, in the order it adds them. */
export const RUN_TASK_ADDED_AT_LAUNCH = [
  "Standing instructions",
  "Repository task skill",
  "Mission Control contract",
  "Task context",
] as const;

/**
 * The values of a real call, every one explicit. A ready preview's `confirm` must parse as this,
 * and the real call is checked against the same keys, so a field change cannot pass the preview and
 * break only after the operator approved.
 */
export const RunTaskConfirmSchema = z.strictObject({
  prompt: z.string().min(1),
  repo: z.string().min(1),
  kind: z.enum(TASK_KINDS),
  agent: z.enum(AGENT_TYPES),
  model: z.string().min(1).nullable(),
  effort: z.string().min(1).nullable(),
  workflowId: z.string().min(1).nullable(),
  shelve: z.boolean(),
  labels: z.array(z.string()).max(MAX_LABELS).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  callSign: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).max(MAX_TASK_DEPENDENCIES).optional(),
  attach: z.array(z.string().min(1)).max(MAX_TASK_EXTRA_REPOS).optional(),
  personaId: z.string().min(1).optional(),
  workStream: z.string().min(1).nullable().optional(),
  trustRepo: z.literal(true).optional(),
});
export type RunTaskConfirm = z.infer<typeof RunTaskConfirmSchema>;

/**
 * A task as a preview showed it. After the operator's go-ahead a real call has to be one of these, so
 * nothing they never saw can start. The daemon keys it on the resolved values, the mod on the arguments.
 */
export interface PreviewedTask {
  key: string;
  dependsOn: readonly string[];
  shelve: boolean;
}

/**
 * A real call may wait on more than its preview did: in a batch a preview cannot name a task not yet filed.
 * It may also save what was previewed as a start, but never start what was previewed as a save.
 */
export const matchesPreview = (previews: readonly PreviewedTask[], task: PreviewedTask): boolean =>
  previews.some((shown) => shown.key === task.key && (task.shelve || !shown.shelve) && shown.dependsOn.every((dep) => task.dependsOn.includes(dep)));

/** A `run_task` call's arguments as a previewed task. The trust grant has its own rules. */
export function previewedArguments(call: Record<string, unknown>): PreviewedTask {
  const named = ["prompt", "repo", "kind", "agent", "model", "effort", "workflowId", "priority", "labels", "attach", "personaId", "callSign", "workStream"];
  // An absent model or effort is the same request as a null one; a null After work is not.
  const values = named.map((name) => ((name === "model" || name === "effort") && call[name] == null ? undefined : call[name]));
  return { key: JSON.stringify(values), dependsOn: Array.isArray(call.dependsOn) ? call.dependsOn.map(String) : [], shelve: call.shelve === true };
}

const NearbyRepo = z.object({ name: z.string().min(1), path: z.string().min(1), trusted: z.boolean() });

export const RunTaskPreviewSchema = z.object({
  preview: z.literal(true),
  /** False while something blocks the real call, such as an unset Repo; `blockers` says what. */
  ready: z.boolean(),
  blockers: z.array(z.string()).max(16),
  /** The exact prompt text the task will carry. */
  prompt: z.string(),
  /** Repo is `path: null` when nothing names one and the working directory is in no repository. */
  repo: z.object({ path: z.string().nullable(), name: z.string().nullable(), default: z.boolean(), label: z.string() }),
  /** Kind, agent, model, effort and After work, each marked as set or default. */
  plan: RunPlanSchema.omit({ repo: true }),
  start: z.object({ value: z.enum(["now", "backlog", "waiting"]), label: z.string(), default: z.boolean() }),
  trust: z.object({ state: z.enum(["trusted", "untrusted", "unset"]), label: z.string() }),
  adds: z.array(z.string()).max(16),
  /** Present only when Repo is unset: the repositories next to the working directory. */
  nearby: z.array(NearbyRepo).max(64).optional(),
  /** The values of the real call, every one explicit. The tool passes them back as they are. */
  confirm: z.record(z.string(), z.unknown()),
}).superRefine((preview, ctx) => {
  if (!preview.ready) return;
  const confirm = RunTaskConfirmSchema.safeParse(preview.confirm);
  if (!confirm.success) ctx.addIssue({ code: "custom", path: ["confirm"], message: `a ready preview's confirm block is not a valid real call: ${confirm.error.issues.map((issue) => issue.message).join("; ")}` });
});
export type RunTaskPreview = z.infer<typeof RunTaskPreviewSchema>;

/** A real call's answer: the run's own, plus whether this call trusted the repository. */
export const RunTaskAnswerSchema = RunAnswerSchema.extend({
  trustedRepo: z.boolean().optional(),
  waiting: z.boolean().optional(),
  /** A retry: this exact task was filed moments ago, and no second one was made. */
  alreadyFiled: z.boolean().optional(),
});
export type RunTaskAnswer = z.infer<typeof RunTaskAnswerSchema>;

const mark = (isDefault: boolean) => (isDefault ? "default" : "set by you");

/**
 * The preview as the operator reads it when Claude shows it. The prompt is last and verbatim, so
 * nothing the worker will read is summarized. No ids appear: names only.
 */
const PREVIEW_HEADING = "Mission Control task preview (nothing has been created)";

/** Whether a tool result is a rendered preview of a launch that could start: one with blockers shows no launch yet. */
export function isReadyPreview(result: string): boolean {
  return result.startsWith(PREVIEW_HEADING) && !result.split("\nPrompt, verbatim:")[0]!.includes("\nCannot start yet: ");
}

export function renderRunTaskPreview(preview: RunTaskPreview): string {
  const { plan } = preview;
  const lines = [
    PREVIEW_HEADING,
    "",
    `Repo: ${preview.repo.label}`,
    ...(plan.workStream
      ? [`Work stream: ${plan.workStream.label}${plan.workStream.color ? ` (${plan.workStream.color})` : ""} (${mark(plan.workStream.default)})`]
      : []),
    `Kind: ${plan.kind.label} (${mark(plan.kind.default)})`,
    `Agent: ${plan.provider.label} (${mark(plan.provider.default)})`,
    `Model: ${plan.model.label} (${mark(plan.model.default)})`,
    `Effort: ${plan.effort.label} (${mark(plan.effort.default)})`,
    `After work: ${plan.afterWork.label} (${mark(plan.afterWork.default)})`,
    `Start: ${preview.start.label} (${mark(preview.start.default)})`,
    `Trust: ${preview.trust.label}`,
  ];
  if (plan.priority) lines.push(`Priority: ${plan.priority.label}`);
  if (plan.labels?.length) lines.push(`Labels: ${plan.labels.join(", ")}`);
  if (plan.callSign) lines.push(`Call sign: ${plan.callSign}`);
  if (plan.persona) lines.push(`Persona: ${plan.persona.label}`);
  if (plan.attached?.length) lines.push(`Also attached: ${plan.attached.map((repo) => repo.name).join(", ")}`);
  if (plan.dependsOn?.length) lines.push(`Waits on: ${plan.dependsOn.map((task) => task.name).join(", ")}`);
  lines.push(`Mission Control adds at launch: ${preview.adds.join(", ")}`);
  if (preview.nearby) {
    lines.push("", "Repositories near this session's directory:");
    for (const repo of preview.nearby) lines.push(`- ${repo.name} (${repo.path})${repo.trusted ? "" : ", not trusted"}`);
    if (preview.nearby.length === 0) lines.push("- none found");
  }
  if (preview.blockers.length > 0) lines.push("", ...preview.blockers.map((blocker) => `Cannot start yet: ${blocker}`));
  lines.push("", "Prompt, verbatim:", "-----", preview.prompt, "-----");
  return lines.join("\n");
}
