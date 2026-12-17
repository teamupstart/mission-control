import { z } from "zod";
import { RunAnswerSchema, RunPlanSchema, RunRequestSchema } from "./home-dispatch-run.ts";

/**
 * Wire contract of `POST /dispatch/run-task`, behind the operator MCP tool `run_task`: free text
 * to a Mission Control task with a preview first. It rides `POST /dispatch/run`'s planner and
 * dashboard checks, so every default and refusal has one owner; this adds the caller's working
 * directory (the MCP server has no registered home session), the repository default, the trust
 * grant, and the preview a person approves. Browser safe. A later change only adds optional fields.
 */

export const RunTaskRequestSchema = RunRequestSchema.omit({ repo: true, sessionId: true }).extend({
  /** The calling session's working directory: the repository default, and where nearby repositories are listed. */
  cwd: z.string().min(1),
  /** The repository root or name. Absent means the repository containing `cwd`. */
  repo: z.string().min(1).optional(),
  /** `null` is the harness default, confirmed. A real call must say which. */
  model: z.string().min(1).nullable().optional(),
  effort: z.string().min(1).nullable().optional(),
  /** Trust the repository for workflows before starting. Required when the preview said it is not trusted. */
  trustRepo: z.boolean().optional(),
});
export type RunTaskRequest = z.infer<typeof RunTaskRequestSchema>;

/** The names of what Mission Control adds to a task at launch, in the order it adds them. */
export const RUN_TASK_ADDED_AT_LAUNCH = [
  "Standing instructions",
  "Repository task skill",
  "Mission Control contract",
  "Task context",
] as const;

const NearbyRepo = z.object({ name: z.string().min(1), path: z.string().min(1), trusted: z.boolean() });

export const RunTaskPreviewSchema = z.object({
  preview: z.literal(true),
  /** False while something blocks the real call, such as an unset Repo; `blockers` says what. */
  ready: z.boolean(),
  blockers: z.array(z.string()),
  /** The exact prompt text the task will carry. */
  prompt: z.string(),
  /** Repo is `path: null` when nothing names one and the working directory is in no repository. */
  repo: z.object({ path: z.string().nullable(), name: z.string().nullable(), default: z.boolean(), label: z.string() }),
  /** Kind, agent, model, effort and After work, each marked as set or default. */
  plan: RunPlanSchema.omit({ repo: true }),
  start: z.object({ value: z.enum(["now", "backlog"]), label: z.string(), default: z.boolean() }),
  trust: z.object({ state: z.enum(["trusted", "untrusted", "unset"]), label: z.string() }),
  adds: z.array(z.string()),
  /** Present only when Repo is unset: the repositories next to the working directory. */
  nearby: z.array(NearbyRepo).optional(),
  /** The values of the real call, every one explicit. The tool passes them back as they are. */
  confirm: z.record(z.string(), z.unknown()),
});
export type RunTaskPreview = z.infer<typeof RunTaskPreviewSchema>;

/** A real call's answer: the run's own, plus whether this call trusted the repository. */
export const RunTaskAnswerSchema = RunAnswerSchema.extend({ trustedRepo: z.boolean().optional() });
export type RunTaskAnswer = z.infer<typeof RunTaskAnswerSchema>;

const mark = (isDefault: boolean) => (isDefault ? "default" : "set by you");

/**
 * The preview as the operator reads it when Claude shows it. The prompt is last and verbatim, so
 * nothing the worker will read is summarized. No ids appear: names only.
 */
export function renderRunTaskPreview(preview: RunTaskPreview): string {
  const { plan } = preview;
  const lines = [
    "Mission Control task preview (nothing has been created)",
    "",
    `Repo: ${preview.repo.label}`,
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
