import type { Hono } from "hono";
import { CloseHibernatedTaskSchema } from "@shared/hibernation.ts";
import { parseBody } from "../http-body.ts";
import { ScoutArchiveNotReadyError, TaskStatusConflictError, type TaskManager } from "../tasks.ts";
import { operatorRefusal } from "../operator-policy.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import type { HibernationManager, HibernationResult } from "./manager.ts";

/**
 * Hibernate, resume and close without resuming are operator actions, refused
 * to an agent's token, an attributed agent request or another origin, the way pause is: an
 * agent hibernating a peer, or waking itself, would defeat the point of either.
 *
 * Each answers the caller with the task as it now stands; every open dashboard converges over
 * SSE through the ordinary `task_upsert`.
 */
export function registerHibernationRoutes(app: Hono, hibernation: HibernationManager | undefined, tasks?: TaskManager): void {
  const reply = (result: HibernationResult) =>
    result.ok
      ? { body: { ok: true as const, task: result.task }, status: 200 as const }
      : { body: { ok: false as const, error: result.error }, status: result.status };

  app.post("/api/sessions/:id/hibernate", async (c) => {
    const refusal = sessionControlCallerRefusal(c);
    if (refusal) {
      return c.json({ ok: false, error: refusal === "forbidden" ? refusal : "Only the operator can hibernate a session" }, 403);
    }
    if (!hibernation) return c.json({ ok: false, error: "this daemon has no Agent SDK supervisor" }, 503);
    const { body, status } = reply(await hibernation.hibernate(c.req.param("id")));
    return c.json(body, status);
  });

  app.post("/api/tasks/:id/close-hibernated", async (c) => {
    if (sessionControlCallerRefusal(c) || operatorRefusal(c)) {
      return c.json({ ok: false, error: "Only the operator can close a hibernated task" }, 403);
    }
    const parsed = await parseBody(c, CloseHibernatedTaskSchema);
    if (!parsed.ok) return parsed.res;
    if (!hibernation || !tasks) return c.json({ ok: false, error: "Task closure unavailable" }, 503);
    try {
      const { body, status } = reply(await hibernation.close(c.req.param("id"), parsed.data, tasks));
      return c.json(body, status);
    } catch (error) {
      if (error instanceof ScoutArchiveNotReadyError) {
        return c.json({ ok: false, error: error.message, problems: error.problems, confirmIncompleteScout: true }, 409);
      }
      if (error instanceof TaskStatusConflictError) return c.json({ ok: false, error: error.message }, 409);
      throw error;
    }
  });

  app.post("/api/tasks/:id/resume", async (c) => {
    const refusal = sessionControlCallerRefusal(c);
    if (refusal) {
      return c.json({ ok: false, error: refusal === "forbidden" ? refusal : "Only the operator can resume a hibernated task" }, 403);
    }
    if (!hibernation) return c.json({ ok: false, error: "this daemon has no Agent SDK supervisor" }, 503);
    const { body, status } = reply(await hibernation.resume(c.req.param("id")));
    return c.json(body, status);
  });
}
