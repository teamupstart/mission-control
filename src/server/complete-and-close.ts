import type { Context, Handler, Hono } from "hono";
import { CompleteAndCloseSchema } from "@shared/protocol.ts";
import { sessionEndActions } from "@shared/session-end-actions.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { Session } from "@shared/types.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import { getSessionBoundTask } from "./work-streams/store.ts";

/** The note recorded with a task when the operator gives none. The one owner of the default. */
export const DEFAULT_COMPLETION_OUTCOME = "completed";

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** Calls one of the daemon's own routes in process, as a client on the same host would. */
export async function callApi(c: Context, app: Hono, path: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<Reply> {
  const headers: Record<string, string> = { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json", ...extraHeaders };
  const surface = c.req.header("x-harness-surface");
  if (surface) headers["x-harness-surface"] = surface;
  const reply = await app.request(path, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
  return { status: reply.status, body: (await reply.json().catch(() => ({}))) as Record<string, unknown> };
}

export const errorOf = (reply: Reply, fallback: string): string => (typeof reply.body.error === "string" ? reply.body.error : fallback);

/** What a refused completion carries beyond its error: a scout's archive problems and the flag that confirms closing without them. */
export function scoutRefusal(reply: Reply): { problems?: string[]; confirmIncompleteScout?: true } {
  const problems = Array.isArray(reply.body.problems)
    ? (reply.body.problems as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  return {
    ...(problems.length > 0 ? { problems } : {}),
    ...(reply.body.confirmIncompleteScout === true ? { confirmIncompleteScout: true as const } : {}),
  };
}

/**
 * Close an open session whose bound task is already terminal (`done`, `failed`, or `cancelled`).
 *
 * Unlike `completeAndCloseHandler`, this never re-completes the task, so a `failed` or
 * `cancelled` outcome, error text, and dependency state are preserved intact. Sessions still
 * leave strictly through `/api/sessions/:id/kill` -> `Registry.beginEviction`.
 */
export async function closeTerminalBoundSession(
  c: Context,
  app: Hono,
  session: Session,
  expectedTaskId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Prefer durable `tasks.session_id` because `Registry.activeTaskFor` omits `cancelled`
  // and pruned terminal tasks from `session.task`.
  const durable = getSessionBoundTask(session.id);
  const status = durable && durable.taskId === expectedTaskId
    ? durable.status
    : (() => {
        const { task } = sessionEndActions(session, featureEnabled("managed-session-completion"));
        const boundTask = task && task.id === expectedTaskId
          ? task
          : session.task?.boundToSession && session.task.id === expectedTaskId
            ? session.task
            : null;
        return boundTask?.status ?? null;
      })();
  if (!status) {
    return { ok: false, error: "session is no longer bound to the expected finished task" };
  }
  if (!isTerminalTask(status)) {
    return { ok: false, error: `bound task is ${status}, not finished` };
  }
  const killed = await callApi(c, app, "/api/sessions/" + encodeURIComponent(session.id) + "/kill", {});
  if (killed.status !== 200) {
    return { ok: false, error: errorOf(killed, "session could not be closed") };
  }
  return { ok: true };
}

/**
 * `POST /api/sessions/:id/complete-and-close`. Marks the session's task done, then closes the
 * session, in that order: a stop that fails must not leave the outcome unwritten, because the task
 * would then settle as failed through the session-went-away path and lose what was just recorded.
 * When the completion already requested the stop, no second stop is made.
 */
export function completeAndCloseHandler(app: Hono, getSession: (id: string) => Session | undefined): Handler {
  return async (c) => {
    const parsed = await parseBody(c, CompleteAndCloseSchema);
    if (!parsed.ok) return parsed.res;
    const session = getSession(c.req.param("id") ?? "");
    if (!session) return c.json({ ok: false, error: "no such session" }, 404);
    const { task } = sessionEndActions(session, featureEnabled("managed-session-completion"));
    if (!task) return c.json({ ok: false, error: "this session has no task to complete" }, 409);
    const completed = await callApi(c, app, "/api/tasks/" + encodeURIComponent(task.id) + "/complete", {
      outcome: parsed.data.outcome?.trim() || DEFAULT_COMPLETION_OUTCOME,
      ...(parsed.data.satisfyDependents ? { satisfyDependents: true } : {}),
      ...(parsed.data.confirmIncompleteScout ? { confirmIncompleteScout: true } : {}),
    });
    if (completed.status !== 200) {
      return c.json({
        ok: false,
        error: errorOf(completed, "could not complete the task"),
        ...scoutRefusal(completed),
      }, completed.status === 404 ? 404 : 409);
    }
    if (completed.body.sessionClosureRequested !== true) {
      const killed = await callApi(c, app, "/api/sessions/" + encodeURIComponent(session.id) + "/kill", {});
      if (killed.status !== 200) {
        return c.json({ ok: false, error: "task marked done, but the session could not be closed: " + errorOf(killed, "failed") }, 500);
      }
    }
    return c.json({ ok: true, task: { id: task.id, title: task.title } });
  };
}
