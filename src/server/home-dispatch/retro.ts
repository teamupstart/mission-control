import type { Handler, Hono } from "hono";
import {
  headlessRetroRefusal,
  isRetroResponse,
  headlessRetroSuccess,
  isRetroRefusalCode,
  RetroRequestSchema,
  type HomeDispatchRetroResult,
} from "@shared/home-dispatch-retro.ts";
import { callApi } from "../complete-and-close.ts";
import { parseBody } from "../http-body.ts";
import { isAgentCaller } from "../session-control.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// `POST /dispatch/tasks/:taskId/retro`: start the retro for a task. The route finds the task's
// worker session and calls the dashboard's own `POST /api/sessions/:id/retro` in process, so the
// daemon keeps every rule: the skill gates, the live delivery, the backlog task for a worker that
// cannot take text, the follow-up task after a merge, and the one-follow-up-per-episode reuse.
// What this adds is the lookup from task to worker, and the words a headless caller can act on.
//
// Like `POST /dispatch/sessions/:id/end` it takes no caller identity: a retro writes nothing to a
// repository on its own (the approval ceremony is the retro skill's), and the group is already
// behind the loopback, token and `headless-mode` gates.

/**
 * `POST /dispatch/tasks/:taskId/retro`. There is exactly one retro; the body's one optional field,
 * `startNow`, is handed to the dashboard's route unchanged (see `RetroRequestSchema`).
 */
export const retroHandler = (deps: HomeDispatchDeps, app: Hono): Handler => async (c) => {
  const taskId = c.req.param("taskId") ?? "";
  const parsed = await parseBody(c, RetroRequestSchema, { strict: true });
  if (!parsed.ok) return parsed.res;
  const fail = (status: 404 | 409, message: string) =>
    c.json({ ok: false, taskId, message } satisfies HomeDispatchRetroResult, status);
  const task = deps.registry.getTask(taskId);
  if (!task) return fail(404, `no such task ${taskId}`);
  // A task keeps its session id after the session ends, and an ended session stays in the registry
  // until it is removed, which is the retro's ordinary input for a worker that cannot take text.
  const session = task.sessionId ? deps.registry.getSession(task.sessionId) : undefined;
  if (!session) return fail(409, `${task.title} has no worker session to run a retro from`);

  // The forward drops the token, so the dashboard's route would take this for the operator and let `startNow`
  // lift Pause all. A caller that came in with the token or an agent marker is forwarded as an agent, which
  // that route never lets override the launch hold.
  const asAgent: Record<string, string> = isAgentCaller(c) ? { "x-mission-operation-actor": "agent" } : {};
  const reply = await callApi(c, app, "/api/sessions/" + encodeURIComponent(session.id) + "/retro", parsed.data, asAgent);
  if (reply.status === 200) {
    // The dashboard's route answered; read its answer as the arms this knows, never as a cast.
    if (!isRetroResponse(reply.body)) {
      return c.json({ ok: false, taskId, message: "The retro started, but its answer was not one this daemon reads. Check the task list." } satisfies HomeDispatchRetroResult, 500);
    }
    return c.json(headlessRetroSuccess(taskId, reply.body));
  }
  const status = reply.status === 404 || reply.status === 500 || reply.status === 503 ? reply.status : 409;
  const code = isRetroRefusalCode(reply.body.code) ? reply.body.code : undefined;
  const refusal = headlessRetroRefusal(taskId, {
    status: reply.status,
    error: typeof reply.body.error === "string" ? reply.body.error : "could not start a retro for this task",
    ...(typeof reply.body.pasted === "boolean" ? { pasted: reply.body.pasted } : {}),
    ...(code ? { code } : {}),
    ...(typeof reply.body.skillId === "string" ? { skillId: reply.body.skillId } : {}),
  });
  return c.json(refusal, status);
};
