import type { Context, Hono } from "hono";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  CompleteWorkStreamSchema,
  CreateWorkStreamSchema,
  UpdateWorkStreamSchema,
} from "@shared/protocol.ts";
import type { WorkStreamStatus } from "@shared/work-stream.ts";
import { closeTerminalBoundSession } from "../complete-and-close.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import type { TaskManager } from "../tasks.ts";
import type { WorkStreamManager } from "./manager.ts";

function requireOperatorCaller(c: Context): Response | null {
  const refusal = sessionControlCallerRefusal(c);
  if (refusal !== null) {
    return c.json({ error: "Only the operator can manage work streams." }, 403);
  }
  return null;
}

/**
 * Mount the operator Work streams API under `/api/work-streams`:
 * - `GET /api/work-streams?status=open|archived&cursor=...`
 * - `GET /api/work-streams/:id`
 * - `GET /api/work-streams/:id/tasks?cursor=...`
 * - `POST /api/work-streams`
 * - `POST /api/work-streams/:id/update`
 * - `POST /api/work-streams/:id/complete`
 * - `POST /api/work-streams/:id/reopen`
 * - `DELETE /api/work-streams/:id`
 *
 * All routes gate on `requireFeature(WORK_STREAMS_FLAG_ID)`. All mutating routes require an
 * operator dashboard caller (`sessionControlCallerRefusal`); MCP tokens and agent callers are
 * refused (D12).
 */
export function registerWorkStreamRoutes(
  app: Hono,
  workStreams: WorkStreamManager,
  tasks: Pick<TaskManager, "cancel">,
): void {
  const gate = requireFeature(WORK_STREAMS_FLAG_ID);

  app.get("/api/work-streams", gate, (c) => {
    const rawStatus = c.req.query("status") ?? "open";
    if (rawStatus !== "open" && rawStatus !== "archived") {
      return c.json({ error: `invalid status "${rawStatus}"; expected "open" or "archived"` }, 400);
    }
    const status: WorkStreamStatus = rawStatus;
    const cursor = c.req.query("cursor");
    const result = workStreams.listPage(status, cursor);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.page);
  });

  app.get("/api/work-streams/:id", gate, (c) => {
    const detail = workStreams.getDetail(c.req.param("id"));
    if (!detail) return c.json({ error: "no such work stream" }, 404);
    return c.json(detail);
  });

  app.get("/api/work-streams/:id/tasks", gate, (c) => {
    const cursor = c.req.query("cursor");
    const result = workStreams.listTaskHistory(c.req.param("id"), cursor);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.page);
  });

  app.post("/api/work-streams", gate, async (c) => {
    const denied = requireOperatorCaller(c);
    if (denied) return denied;
    const parsed = await parseBody(c, CreateWorkStreamSchema);
    if (!parsed.ok) return parsed.res;
    const result = workStreams.create(parsed.data);
    if (!result.ok) {
      return c.json(
        {
          ok: false,
          reason: result.reason,
          error: result.error,
          ...(result.existingId ? { existingId: result.existingId } : {}),
        },
        result.status,
      );
    }
    return c.json({ ok: true, stream: result.stream }, 201);
  });

  app.post("/api/work-streams/:id/update", gate, async (c) => {
    const denied = requireOperatorCaller(c);
    if (denied) return denied;
    const parsed = await parseBody(c, UpdateWorkStreamSchema);
    if (!parsed.ok) return parsed.res;
    const result = workStreams.update(c.req.param("id"), parsed.data);
    if (!result.ok) {
      return c.json(
        {
          ok: false,
          reason: result.reason,
          error: result.error,
          ...(result.existingId ? { existingId: result.existingId } : {}),
        },
        result.status,
      );
    }
    return c.json({ ok: true, stream: result.stream });
  });

  app.post("/api/work-streams/:id/complete", gate, async (c) => {
    const denied = requireOperatorCaller(c);
    if (denied) return denied;
    const parsed = await parseBody(c, CompleteWorkStreamSchema);
    if (!parsed.ok) return parsed.res;
    const result = await workStreams.complete(c.req.param("id"), parsed.data, {
      cancelTask: (taskId) => tasks.cancel(taskId),
      closeSession: (session, expectedTaskId) => closeTerminalBoundSession(c, app, session, expectedTaskId),
    });
    if (!result.ok) {
      const status = result.reason === "not_found" || result.reason === "disabled" ? 404 : 409;
      return c.json(result, status);
    }
    return c.json(result);
  });

  app.post("/api/work-streams/:id/reopen", gate, async (c) => {
    const denied = requireOperatorCaller(c);
    if (denied) return denied;
    const result = workStreams.reopen(c.req.param("id"));
    if (!result.ok) {
      return c.json({ ok: false, reason: result.reason, error: result.error }, result.status);
    }
    return c.json({ ok: true, stream: result.stream });
  });

  app.delete("/api/work-streams/:id", gate, async (c) => {
    const denied = requireOperatorCaller(c);
    if (denied) return denied;
    const result = workStreams.delete(c.req.param("id"));
    if (!result.ok) {
      const status = result.reason === "not_found" || result.reason === "disabled" ? 404 : 409;
      return c.json(result, status);
    }
    return c.json(result);
  });
}
