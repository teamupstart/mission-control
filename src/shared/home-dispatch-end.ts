import { z } from "zod";
import {
  COMPLETE_NO_TASK_TEXT,
  COMPLETE_TASK_TAIL,
  KILL_TASK_WARNING_TAIL,
  RESIDENT_RETRO_STAYS_OPEN,
  RETRO_STAYS_OPEN,
  WHAT_RESIDENT_RETRO_DOES,
  WHAT_RETRO_DOES,
  SCOUT_WARNING_NOTE,
  SCOUT_WARNING_TITLE,
  completePullRequestText,
  completeSatisfyWhy,
  completeWorktreeText,
  killTerminatesText,
  killWorktreeText,
} from "./session-end-copy.ts";

/**
 * Wire contract of the two reads and the one action behind `mctl complete` and `mctl kill`:
 * `GET /dispatch/sessions/:id/end-plan?action=` and `POST /dispatch/sessions/:id/end`. The daemon
 * decides eligibility and gathers the facts the Kill and Complete dialogs state; `mctl` words them
 * with `describeSessionEnd`, the same text the dialogs use. Browser safe. A later change only adds
 * optional fields.
 */

export const SESSION_END_ACTIONS = ["kill", "complete"] as const;
export type SessionEndAction = (typeof SESSION_END_ACTIONS)[number];

const TaskRefSchema = z.object({ id: z.string().min(1), title: z.string() });

/** What the dialog for `action` would say about one session, and whether the dashboard offers it. */
export const SessionEndPlanSchema = z.object({
  action: z.enum(SESSION_END_ACTIONS),
  sessionId: z.string().min(1),
  /** The call sign or session name. */
  name: z.string().min(1),
  eligible: z.boolean(),
  /** Why the dashboard does not offer the action, in words that end the sentence "<name> ...". */
  refusal: z.string().optional(),
  /** The task this session works, when it has one. */
  task: TaskRefSchema.optional(),
  /** True for a resident's run. */
  resident: z.boolean(),
  /** True for a managed session the dashboard ends through its episode. */
  managedEpisode: z.boolean(),
  /** Tasks held up by a declared dependency on this one that no merge has closed, by title. */
  dependents: z.array(TaskRefSchema),
  /** Whether Kill would also close a verified sole-pane terminal home. */
  killsTerminalHome: z.boolean(),
  /** Whether the task owns worktrees. */
  hasWorktrees: z.boolean(),
  /** The session's pull request state, when known. */
  prState: z.string().nullable().optional(),
  /** What a managed session's delivery reads, such as `Pull request merged`. */
  delivery: z.string().optional(),
  /** What a managed session's end reads: `Completed` or `Ended without shipping`. */
  disposition: z.string().optional(),
  /** Checkouts a managed session holds for guarded recovery. */
  checkouts: z.array(z.string()).optional(),
  /** Whether the dialog offers a retro before completing. */
  retroOffered: z.boolean(),
  /** Whether Complete is also offered for this session, so Kill can suggest it. */
  completeOffered: z.boolean(),
  /** Whether the task is a scout, which archives a report on completion. */
  scout: z.boolean(),
});
export type SessionEndPlan = z.infer<typeof SessionEndPlanSchema>;

/** The choices of the Complete dialog. Every one defaults to what the dialog starts with. */
export const SessionEndRequestSchema = z.object({
  action: z.enum(SESSION_END_ACTIONS),
  /** A note recorded with the task. Absent reads as `completed`, as in the dialog. */
  outcome: z.string().optional(),
  /** Unblock the tasks waiting on this one. The dialog never pre-ticks it. */
  satisfyDependents: z.boolean().optional(),
  /** Close a scout without a verified report. */
  confirmIncompleteScout: z.boolean().optional(),
  /** Run the retro the dialog offers instead of completing, leaving the task open. */
  retro: z.boolean().optional(),
  /**
   * For a managed session: the end the person was shown and confirmed (`Completed` or `Ended without
   * shipping`). The daemon refuses with code `disposition-changed` when the session now ends otherwise.
   */
  expectedDisposition: z.string().optional(),
});
export type SessionEndRequest = z.infer<typeof SessionEndRequestSchema>;

export const SESSION_END_OUTCOMES = ["killed", "completed", "ended", "retro"] as const;

/** The answer to an accepted end request, or the refusal body (`error`, and a scout's `problems`). */
export const SessionEndResultSchema = z.object({
  ok: z.boolean(),
  action: z.enum(SESSION_END_ACTIONS),
  sessionId: z.string().min(1),
  name: z.string().min(1),
  /** What happened: `killed`, `completed`, `ended` (a managed episode) or `retro` (completion not run). */
  outcome: z.enum(SESSION_END_OUTCOMES).optional(),
  task: TaskRefSchema.optional(),
  /** One sentence naming the outcome. */
  message: z.string().optional(),
  error: z.string().optional(),
  /** A scout's archive problems, when completion needs `confirmIncompleteScout`. */
  problems: z.array(z.string()).optional(),
  confirmIncompleteScout: z.boolean().optional(),
  /** `disposition-changed` when a managed session's end differs from the one confirmed; `disposition` is the new one. */
  code: z.string().optional(),
  disposition: z.string().optional(),
});
export type SessionEndResult = z.infer<typeof SessionEndResultSchema>;

/** A session name as one shell argument: bare when it is plain, single-quoted otherwise. */
export function shellArg(text: string): string {
  return /^[\w.@%+=:,/-]+$/.test(text) ? text : "'" + text.replace(/'/g, "'\\''") + "'";
}

/** The dialog's confirm button for a managed session reads `Complete` or `End without shipping`. */
export function endsAsCompleted(plan: Pick<SessionEndPlan, "disposition">): boolean {
  return plan.disposition === undefined || plan.disposition === "Completed";
}

/** The question the terminal asks, worded as the dialog's confirm button is. */
export function endConfirmQuestion(plan: SessionEndPlan, choices: SessionEndChoices): string {
  if (plan.action === "kill") return "Kill " + plan.name + "?";
  if (choices.retro) return "Run a retro for " + plan.name + "?";
  if (plan.managedEpisode && !endsAsCompleted(plan)) return "End " + plan.name + " without shipping?";
  return "Complete & close " + plan.name + "?";
}

/** The choices that change what the Complete dialog says before it is confirmed. */
export interface SessionEndChoices {
  /** `--unblock-dependents`: the dialog's checkbox, ticked. */
  satisfyDependents?: boolean;
  /** `--retro`: the dialog's "Run a retro first" button, instead of completing. */
  retro?: boolean;
}

/** The lines the matching dialog shows for this plan, in order. Each is one paragraph. */
export function describeSessionEnd(plan: SessionEndPlan, choices: SessionEndChoices = {}): string[] {
  const lines: string[] = [];
  if (plan.action === "kill") {
    lines.push(`Kill session ${plan.name}`);
    lines.push(`${killTerminatesText(plan.killsTerminalHome)} ${killWorktreeText(plan.task !== undefined)}`);
    if (plan.task) lines.push(`${plan.task.title} ${KILL_TASK_WARNING_TAIL}`);
    if (plan.task && plan.dependents.length > 0) {
      lines.push(`Blocks ${plan.dependents.length} ${plan.dependents.length === 1 ? "task" : "tasks"} waiting on it:`);
      for (const d of plan.dependents) lines.push(`  ${d.title}`);
    }
    if (plan.task && plan.completeOffered) lines.push(`If the work is finished, run \`mctl complete ${shellArg(plan.name)}\` instead.`);
    return lines;
  }
  if (choices.retro) {
    // The retro button asks the session for a turn and completes nothing, so say only that.
    lines.push(`Run a retro for ${plan.name}`);
    lines.push(plan.resident ? `${WHAT_RESIDENT_RETRO_DOES} ${RESIDENT_RETRO_STAYS_OPEN}` : `${WHAT_RETRO_DOES} ${RETRO_STAYS_OPEN}`);
    return lines;
  }
  lines.push(
    plan.managedEpisode && !endsAsCompleted(plan)
      ? `End session ${plan.name} without shipping`
      : `Complete ${plan.task || plan.managedEpisode ? "task" : "session"} ${plan.name}`,
  );
  if (plan.managedEpisode) {
    lines.push(`${plan.task?.title ?? plan.name} · ${plan.delivery ?? "No observed pull request"}. ${plan.dependents.length} dependent tasks still waiting.${plan.checkouts && plan.checkouts.length > 0 ? ` Checkouts held for guarded recovery: ${plan.checkouts.join(", ")}` : ""}`);
    if (plan.disposition) lines.push(`It will end as: ${plan.disposition}.`);
  } else if (plan.task) {
    lines.push(`Marks ${plan.task.title} ${COMPLETE_TASK_TAIL} ${completeWorktreeText(plan.hasWorktrees)}`);
    lines.push(completePullRequestText(plan.prState));
    if (plan.dependents.length > 0) {
      const n = plan.dependents.length;
      if (choices.satisfyDependents) {
        lines.push(`Unblocks the ${n} ${n === 1 ? "task" : "tasks"} waiting on it:`);
        for (const d of plan.dependents) lines.push(`  ${d.title}`);
        lines.push(completeSatisfyWhy(true, plan.prState));
      } else {
        lines.push(`${n} ${n === 1 ? "task is" : "tasks are"} waiting on it:`);
        for (const d of plan.dependents) lines.push(`  ${d.title}`);
        lines.push(`${completeSatisfyWhy(false, plan.prState)} Add --unblock-dependents to unblock them.`);
      }
    }
  } else {
    lines.push(COMPLETE_NO_TASK_TEXT);
  }
  if (plan.retroOffered) {
    lines.push(plan.resident
      ? `Retro (optional): ${WHAT_RESIDENT_RETRO_DOES} ${RESIDENT_RETRO_STAYS_OPEN}`
      : `Retro (optional): ${WHAT_RETRO_DOES} ${RETRO_STAYS_OPEN}`);
    lines.push("Completing now skips it. Add --retro to run the retro first instead of completing.");
  }
  return lines;
}

/** The scout warning the Complete dialog raises, as lines, for the archive problems the daemon found. */
export function describeScoutWarning(problems: readonly string[]): string[] {
  return [SCOUT_WARNING_TITLE, problems.join("; "), SCOUT_WARNING_NOTE];
}
