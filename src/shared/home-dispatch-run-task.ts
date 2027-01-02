import { z } from "zod";
import { EnvSchema } from "./protocol.ts";
import { RunAnswerSchema, RunPlanSchema, RunRequestSchema } from "./home-dispatch-run.ts";
import { MAX_LABELS, MAX_TASK_DEPENDENCIES, MAX_TASK_EXTRA_REPOS, TASK_PRIORITIES } from "./task.ts";
import { AGENT_TYPES, TASK_KINDS } from "./types.ts";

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
  /**
   * Trust the repository for workflows before starting. Required when a card preview said it is not
   * trusted. Only the inbox card lets a person agree to it: an untracked session that sends true is refused.
   */
  trustRepo: z.boolean().optional(),
  /** The attention-inbox approval of this exact start. The daemon files none itself: the tool asks, then sends the card's id. */
  approvalId: z.string().min(1).optional(),
  /** The calling agent's session id, when its harness gives the MCP server one. */
  sessionId: z.string().min(1).optional(),
  /**
   * The caller's terminal env, sent only by a session Mission Control did not launch. With it the
   * daemon can tell that the caller is untracked, and then starts without an inbox card. A request
   * that leaves it out (a managed session, an older MCP server) always needs the card.
   */
  env: EnvSchema.unwrap().optional(),
  /** How the preview said this start is approved. A real call whose approval would now differ is refused. */
  approval: z.enum(["card", "chat"]).optional(),
  /** Names one previewed start of an untracked session, so only its own retries are deduplicated. */
  startId: z.string().min(1).optional(),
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
  approval: z.enum(["card", "chat"]).optional(),
  startId: z.string().min(1).optional(),
});
export type RunTaskConfirm = z.infer<typeof RunTaskConfirmSchema>;

/** The two answers of the attention-inbox card that approves a start, in option order. */
export const RUN_TASK_APPROVE_LABEL = "Approve and start";
export const RUN_TASK_DECLINE_LABEL = "Decline";

/** What the daemon answers (202) to a real call that has no approval yet: the card the tool files. */
export const RunTaskApprovalAskSchema = z.object({
  approvalRequired: z.literal(true),
  question: z.string().min(1),
  context: z.string().min(1),
  /** The session the daemon verified from the caller's signed credential: the card is filed on it. */
  sessionId: z.string().min(1).optional(),
});
export type RunTaskApprovalAsk = z.infer<typeof RunTaskApprovalAskSchema>;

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
  /** How the real call is approved: an attention-inbox card, or only the operator's reply in chat (an untracked session). */
  approval: z.enum(["card", "chat"]).optional(),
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
  /** This call repeated one that already filed `task`, so nothing new was created. */
  repeated: z.boolean().optional(),
});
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
