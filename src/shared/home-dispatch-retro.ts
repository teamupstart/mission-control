import { z } from "zod";
import type { RetroResponse } from "./protocol.ts";
import { retroOutcome } from "./session-end-copy.ts";
import { RETRO_SKILL } from "./skills.ts";

/**
 * Wire contract of `POST /dispatch/tasks/:taskId/retro`: start the retro for a task from the
 * command line. The daemon finds the task's worker session and does exactly what
 * `POST /api/sessions/:id/retro` does, then words the answer for someone with no dashboard.
 * Browser safe. A later change only adds optional fields.
 */

/**
 * The refusals a headless caller can act on, named by what to do. The daemon's refusal text is
 * written for the dashboard's skills panel, so these two are worded again here.
 *  - `skill-off`: the retro skill is switched off.
 *  - `worker-predates-skill`: the worker started before the skill was on.
 */
export const RETRO_REFUSAL_CODES = ["skill-off", "worker-predates-skill"] as const;
export type RetroRefusalCode = (typeof RETRO_REFUSAL_CODES)[number];

export const HEADLESS_RETRO_REFUSALS: Readonly<Record<RetroRefusalCode, string>> = {
  "skill-off": "The retro skill is off, so a retro cannot run. Run `mctl setup` to turn it on, then run the retro again.",
  "worker-predates-skill":
    "This worker started before the retro skill was on, so it cannot run the retro now. "
    + "Once the worker has ended, run the retro again and it will be filed as a task. "
    + "If the worker has since reloaded its skills, running it again now also works.",
};

/**
 * The optional body of `POST /api/sessions/:id/retro` and `POST /dispatch/tasks/:taskId/retro`. There
 * is still exactly one retro: `startNow` only decides, where the worker cannot receive text, whether
 * its retro task is filed in the backlog (absent or false) or dispatched at once and answered `started`.
 * It lives here, not in `protocol.ts`, so the Claude Code mod can send it without bundling the dashboard's protocol.
 */
export const RetroRequestSchema = z.object({ startNow: z.boolean().optional() });
export type RetroRequest = z.infer<typeof RetroRequestSchema>;

const TaskRefSchema = z.object({ id: z.string().min(1), title: z.string() });

/** What starting a retro did: `sent` (typed into the live worker), `filed` (a backlog task), `started` (a task dispatched at once: the follow-up after a merge, or a retro `startNow` asked for) or `queued`. */
export const HEADLESS_RETRO_OUTCOMES = ["sent", "filed", "started", "queued"] as const;
export type HeadlessRetroOutcome = (typeof HEADLESS_RETRO_OUTCOMES)[number];

export const HomeDispatchRetroResultSchema = z.object({
  ok: z.boolean(),
  taskId: z.string().min(1),
  outcome: z.enum(HEADLESS_RETRO_OUTCOMES).optional(),
  /** One sentence naming what happened, or why nothing did. */
  message: z.string(),
  /** The retro task, for `filed`, `started` and `queued`. */
  task: TaskRefSchema.optional(),
  /** For `sent`: whether the submit was observed. False is "no news", never "it failed". */
  submitVerified: z.boolean().optional(),
  /**
   * On a refusal that tried to type the retro: whether the text reached the worker's prompt box.
   * True means a retry would type it twice. False means nothing was typed. Absent means unknown.
   */
  pasted: z.boolean().optional(),
  /** On a refusal, the stable name of the cause when it has one. */
  code: z.enum(RETRO_REFUSAL_CODES).optional(),
  /** On a `skill-off` refusal, the skill that is off. A post-merge retro needs the pull-request skill too. */
  skillId: z.string().optional(),
});
export type HomeDispatchRetroResult = z.infer<typeof HomeDispatchRetroResultSchema>;

const OUTCOME_OF: Readonly<Record<RetroResponse["kind"], HeadlessRetroOutcome>> = {
  delivered: "sent",
  dispatched: "filed",
  started: "started",
  queued: "queued",
};

/**
 * Whether a 200 body from the dashboard's retro route is one of the arms this reads. The body
 * crosses an in-process call, so a change to that envelope must refuse here, not format garbage.
 */
export function isRetroResponse(body: unknown): body is RetroResponse {
  if (typeof body !== "object" || body === null) return false;
  const { kind, task } = body as { kind?: unknown; task?: unknown };
  if (kind === "delivered") return typeof (body as { submitVerified?: unknown }).submitVerified === "boolean";
  if (kind !== "dispatched" && kind !== "started" && kind !== "queued") return false;
  const t = task as { id?: unknown; title?: unknown } | undefined;
  if (typeof t?.id !== "string" || typeof t.title !== "string") return false;
  return kind !== "queued" || typeof (body as { reason?: unknown }).reason === "string";
}

/** The accepted answer, in the words the dashboard uses for the same outcome. */
export function headlessRetroSuccess(taskId: string, response: RetroResponse): HomeDispatchRetroResult {
  const base = { ok: true, taskId, outcome: OUTCOME_OF[response.kind], message: retroOutcome(response) } as const;
  if (response.kind === "delivered") return { ...base, submitVerified: response.submitVerified };
  return { ...base, task: { id: response.task.id, title: response.task.title } };
}

/**
 * A refusal in words a headless caller can act on. A coded refusal gets its sentence; a delivery
 * failure (status 503) also says whether the text reached the worker's prompt box, because that is
 * what decides whether running the retro again would type it twice.
 */
export function headlessRetroRefusal(
  taskId: string,
  refusal: { status: number; error: string; pasted?: boolean; code?: RetroRefusalCode; skillId?: string },
): HomeDispatchRetroResult {
  const known = refusal.code === "skill-off" && refusal.skillId && refusal.skillId !== RETRO_SKILL
    ? `The ${refusal.skillId} skill is off, and a retro that follows a merged pull request needs it. Turn it on in Settings, then run the retro again.`
    : refusal.code ? HEADLESS_RETRO_REFUSALS[refusal.code] : undefined;
  const base = known ?? refusal.error;
  const delivery = refusal.status === 503 ? " " + deliveryNote(refusal.pasted) : "";
  return {
    ok: false,
    taskId,
    message: base + delivery,
    ...(refusal.pasted === undefined ? {} : { pasted: refusal.pasted }),
    ...(refusal.code ? { code: refusal.code } : {}),
    ...(refusal.skillId && refusal.code === "skill-off" ? { skillId: refusal.skillId } : {}),
  };
}

function deliveryNote(pasted: boolean | undefined): string {
  if (pasted === true) {
    return "The retro text reached the worker's prompt box but was not submitted. Do not run the retro again: it would type it a second time. Submit it from the worker's own terminal.";
  }
  if (pasted === false) return "Nothing reached the worker's prompt box, so it is safe to run the retro again.";
  return "It is not known whether the text reached the worker's prompt box, so look at the worker before running the retro again.";
}

export function isRetroRefusalCode(value: unknown): value is RetroRefusalCode {
  return (RETRO_REFUSAL_CODES as readonly unknown[]).includes(value);
}
